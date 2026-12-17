// Drives conversations (server/conversations.js holds the rows). Lives in the server process because
// Live mode needs the terminal manager (tmux) and the chat needs the transcript reader, neither of
// which belongs in the DB worker.
//
// Where a message goes:
// - a Live terminal for the conversation is running → typed into it (also true for a Turns
//   conversation opened with "Open terminal", so each session has only one process)
// - mode 'live', nothing running → start Claude in tmux on the session with the message as its
//   first prompt
// - mode 'turns' → one queued job (the job runner resumes the session for a single turn)

import fs from 'fs'
import path from 'path'
import { readTranscript, transcriptExists, listFolderSessions, sessionConfigDir, stripQalatraNotes } from './transcripts.js'
import { stopAgentJob, isArgvCommand, commandHasPlaceholder, wakeAgentJobs } from './workers.js'
import { inferRuntime } from './agent-runtimes.js'
import { profileDir, profileDirs, withoutConfigDir } from './claude-profiles.js'
import { claudeSessionInPane } from './live-session.js'
import { readOpencodeTranscript, opencodeSessionExists } from './opencode-transcripts.js'
import { cliPath, terminalCommandFor } from './cli-runtimes.js'
import { readCodexTranscript, codexTranscriptExists, listCodexFolderSessions, codexSessionInPane, codexSessionInfo, codexSessionResumable, findCodexConversationSession } from './codex-transcripts.js'
import { READY_TO_CLOSE, answerDeliveryMessage, conversationSystemNote, conversationCommand, withClosingReminder } from './conversations.js'

const isCodex = conv => conv?.runtime === 'codex'
const isOpencode = conv => conv?.runtime === 'opencode'
/** The CLI's name for messages: "Claude", "Codex" or "OpenCode". */
const agentName = conv => (isCodex(conv) ? 'Codex' : isOpencode(conv) ? 'OpenCode' : 'Claude')

/** Whether the chat's session exists yet (its CLI has written it). */
export function sessionExists(conv) {
  if (isOpencode(conv)) return opencodeSessionExists(conv.session_id)
  return isCodex(conv) ? codexTranscriptExists(conv.session_id) : transcriptExists(conv.session_id, { cwd: conv.agent_path, configDirs: profileDirs(conv.claude_profile) })
}

/**
 * Codex has no --append-system-prompt, so the note Claude gets on every turn rides on a Codex
 * chat's first message instead, in <qalatra-note> tags the chat hides. The session keeps it.
 */
function withCodexNote(conv, text) {
  if ((!isCodex(conv) && !isOpencode(conv)) || sessionExists(conv)) return text
  return `${text}\n\n<qalatra-note>${conversationSystemNote(conv.id)}</qalatra-note>`
}

// A transcript whose turn is still "open" but untouched this long is a Claude that died mid-turn.
const STALE_TURN_MS = 15 * 60 * 1000

function fail(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function readConfig(agentPath) {
  try { return JSON.parse(fs.readFileSync(path.join(agentPath, 'agent.config'), 'utf8')) } catch { return null }
}

/**
 * The interactive command for a Live conversation, or an error saying why there isn't one. `conv`
 * decides whether a local copy's command applies (conversationCommand in conversations.js).
 */
export function liveCommandFor(agentPath, settings = {}, conv = null) {
  const cfg = readConfig(agentPath)
  const { command: chosen, source, declaredRuntime } = conversationCommand(cfg, conv, settings, commandHasPlaceholder)
  if (commandHasPlaceholder(chosen)) throw fail(400, `${source} must be a plain CLI command (no {placeholders}) to chat`)
  const runtime = declaredRuntime || inferRuntime(chosen, { onWarn: () => {} })
  if (isOpencode(conv)) throw fail(400, 'OpenCode chats run in Turns mode: each message runs one turn.')
  if (isCodex(conv)) {
    if (runtime !== 'codex') throw fail(400, `${source} doesn't run Codex`)
    const base = isArgvCommand(chosen) ? chosen.map(shellQuote).join(' ') : String(chosen).trim()
    // The TUI, not `codex exec`: drop exec and its JSON output flag.
    const tui = base.replace(/(^|\s)exec(?=\s|$)/, '$1').replace(/\s--json(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim()
    // Codex's "update available" screen waits for a key the chat can't send, so the first message
    // never arrived. Skipped for this process only; a command that sets it itself is left alone.
    return /check_for_update_on_startup/.test(tui) ? tui : `${tui} -c check_for_update_on_startup=false`
  }
  if (runtime !== 'claude') throw fail(400, `Live mode runs Claude Code; this agent's conversation command (${source}) runs ${runtime}. Use Turns mode, or set conversation_command in agent.config.`)
  const dir = profileDir(conv?.claude_profile)
  const command = dir ? withoutConfigDir(chosen) : chosen
  const base = isArgvCommand(command) ? command.map(shellQuote).join(' ') : String(command).trim()
  // Prompt-mode flags make no sense in a TUI.
  const tui = base.replace(/\s(-p|--print)(?=\s|$)/g, ' ').replace(/\s--output-format\s+\S+/g, ' ').trim()
  const interactive = withBypassPromptSkipped(tui)
  return dir ? `CLAUDE_CONFIG_DIR=${shellQuote(dir)} ${interactive}` : interactive
}

/**
 * What a new terminal's "start with" runs: Claude or Codex as a Live chat in that folder would,
 * OpenCode's own terminal app, or a command a person added in settings (`custom:<n>`).
 */
export function terminalStartCommand(start, agentPath, settings = {}, claudeProfile = null) {
  if (claudeProfile != null && start !== 'claude') throw fail(400, 'Only Claude accepts a Claude profile.')
  if (start === 'claude' || start === 'codex') return liveCommandFor(agentPath, settings, { runtime: start, claude_profile: claudeProfile })
  if (start === 'opencode') return shellQuote(cliPath('opencode'))
  const custom = terminalCommandFor(settings, start)
  if (custom) return custom
  throw fail(400, `"${start}" is not something this server can start a terminal with`)
}

// The command already asks for bypass mode, but the TUI still stops on a one-time "are you sure"
// screen the chat cannot show, so a first Live message went nowhere. Claude's own setting skips it;
// pass it for this process only rather than writing the user's settings file. A command that brings
// its own --settings is left alone (two would not merge).
const BYPASS_RE = /(^|[\s'"])(--dangerously-skip-permissions|--permission-mode[\s=]+['"]?bypassPermissions)(?=$|[\s'"])/
export function withBypassPromptSkipped(command) {
  if (!BYPASS_RE.test(command) || /(^|[\s'"])--settings(?=$|[\s='"])/.test(command)) return command
  return `${command} --settings ${shellQuote(JSON.stringify({ skipDangerousModePermissionPrompt: true }))}`
}

// Refuse up front rather than queue a turn the launcher will fail with "Agent path does not exist".
export function assertFolder(agentPath) {
  if (!agentPath || !fs.existsSync(agentPath)) {
    const err = new Error(`This agent's folder no longer exists: ${agentPath}. Move it back, or point Settings → Agents root at where your agents live now.`)
    err.status = 400
    throw err
  }
}

export const MAX_CONVERSATION_FILE_BYTES = 50 * 1024 * 1024

// A file attached in the composer. It is uploaded to whichever server runs the conversation (the
// laptop or a cloud box), so it lands where the agent can read it. Saved inside the agent's folder
// under .qalatra/attachments/<conversation>/ — inside the folder so a permission-checked Claude
// can Read it without leaving its working directory — and kept out of git via .git/info/exclude.
export function saveConversationFile(conv, filename, buffer) {
  if (!buffer?.length) throw fail(400, 'Empty file')
  if (buffer.length > MAX_CONVERSATION_FILE_BYTES) throw fail(413, `Files are limited to ${MAX_CONVERSATION_FILE_BYTES / 1024 / 1024} MB`)
  assertFolder(conv.agent_path)
  const base = path.basename(String(filename || 'file')).replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file'
  const dir = path.join(conv.agent_path, '.qalatra', 'attachments', conv.id)
  fs.mkdirSync(dir, { recursive: true })
  let target = path.join(dir, base)
  if (fs.existsSync(target)) {
    const ext = path.extname(base)
    target = path.join(dir, `${path.basename(base, ext)}-${Date.now().toString(36)}${ext}`)
  }
  fs.writeFileSync(target, buffer)
  excludeFromGit(conv.agent_path)
  return { path: target, name: path.basename(target), size: buffer.length }
}

function excludeFromGit(folder) {
  try {
    let dir = folder
    for (let i = 0; i < 20; i++) {
      const gitDir = path.join(dir, '.git')
      if (fs.existsSync(gitDir) && fs.statSync(gitDir).isDirectory()) {
        const exclude = path.join(gitDir, 'info', 'exclude')
        const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : ''
        if (!/^\/?\**\/?\.qalatra\/attachments\/?$/m.test(current) && !current.split('\n').includes('.qalatra/attachments/')) {
          fs.mkdirSync(path.dirname(exclude), { recursive: true })
          fs.appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}.qalatra/attachments/\n`)
        }
        return
      }
      const parent = path.dirname(dir)
      if (parent === dir) return
      dir = parent
    }
  } catch { /* best effort: an unwritable .git must not fail the upload */ }
}

export function createConversationService(ctx) {
  const { dbCall, loadSettings, notify = () => {}, terminalManager } = ctx

  const changed = id => { try { notify({ type: 'conversation:changed', conversationId: id }) } catch {} }

  function liveRunning(conv) {
    return Boolean(conv.live_terminal_id && terminalManager?.isRunning(conv.live_terminal_id))
  }

  // What the chat sent into a Live terminal and when, until the transcript shows Claude got it.
  // In memory only: after a server restart the transcript is the record again.
  const liveSent = new Map() // conversation id -> { text, kind, at }
  // When the chat last started its CLI in the Live terminal; a Codex session created since then in
  // the folder may be the one running there (codexSessionForConversation). Also stored on the row
  // (live_launched_at) so a server restart doesn't change the answer.
  const liveLaunched = new Map() // conversation id -> ms

  /**
   * The Claude or Codex process in the conversation's Live terminal: { sessionId, status } or null.
   * Codex's sessionId is null until its first turn has written the session file.
   */
  function liveClaude(conv) {
    if (!terminalManager?.panePids) return null
    try {
      const pids = terminalManager.panePids(conv.live_terminal_id)
      if (!isCodex(conv)) return claudeSessionInPane(pids, { configDirs: profileDirs(conv.claude_profile) })
      const since = liveLaunched.get(conv.id) ?? (Date.parse(conv.live_launched_at ?? '') || Date.parse(conv.last_activity_at) || Date.now())
      return codexSessionInPane(pids, { conversationId: conv.id, cwd: conv.agent_path, since, current: conv.session_id })
    } catch { return null }
  }

  /**
   * Follow the session that is really running in the Live terminal. The reserved id is lost when
   * the first launch is quit and Claude is started again by hand; without this the chat watched a
   * session that never existed and said it had no messages.
   */
  async function followLiveSession(conv) {
    if (!liveRunning(conv)) return { conv, claude: null }
    const claude = liveClaude(conv)
    if (claude?.sessionId && claude.sessionId !== conv.session_id) {
      try {
        conv = await dbCall('updateConversationDb', conv.id, { session_id: claude.sessionId, session_started: true })
        changed(conv.id)
      } catch { /* another conversation owns it: keep ours */ }
    }
    return { conv, claude }
  }

  function transcriptFor(conv, opts = {}) {
    if (isCodex(conv)) return readCodexTranscript(conv.session_id, opts)
    if (isOpencode(conv)) return readOpencodeTranscript(conv.session_id, opts)
    return readTranscript(conv.session_id, { cwd: conv.agent_path, configDirs: profileDirs(conv.claude_profile), ...opts })
  }

  /**
   * A closing Live chat whose agent has finished replying: close it when the reply carries the
   * marker. Returns true when it closed. Shared by the close watcher and the minute sweep.
   */
  async function finishLiveClose(conv, t) {
    if (!conv.closing || !t || t.turn_open) return false
    const reply = [...t.items].reverse().find(i => i.kind === 'assistant')
    if (!reply?.text?.includes(READY_TO_CLOSE)) return false
    try { terminalManager.killSession(conv.live_terminal_id, { remove: true }) } catch {}
    await dbCall('closeConversationDb', conv.id)
    liveSent.delete(conv.id)
    changed(conv.id)
    return true
  }

  // Close watchers: a message sent into a closing Live chat (Close's wrap-up, or a later reply to
  // the agent) is followed every few seconds until the agent answers it, so a "ready to close"
  // reply closes the chat within seconds instead of at the next minute sweep. One reply ends the
  // watch either way: if it doesn't say ready, nothing is polled until the human sends again, which
  // re-arms it. A watch also gives up after STALE_TURN_MS; the minute sweep is the backstop.
  const CLOSE_WATCH_MS = 3000
  const closeWatchers = new Map() // conversation id -> interval

  function stopCloseWatch(id) {
    const timer = closeWatchers.get(id)
    if (timer) clearInterval(timer)
    closeWatchers.delete(id)
  }

  function watchClose(id, sentAt) {
    stopCloseWatch(id)
    const startedAt = Date.now()
    let busy = false
    const timer = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        const conv = await dbCall('getConversationDb', id)
        if (conv.status !== 'open' || !conv.closing || !liveRunning(conv) || Date.now() - startedAt > STALE_TURN_MS) {
          stopCloseWatch(id)
          return
        }
        const t = transcriptFor(conv, { limit: 3 })
        if (!t || t.turn_open) return
        // Wait for the reply to the message just sent, not the one before it.
        const reply = [...t.items].reverse().find(i => i.kind === 'assistant')
        if (!reply?.at || Date.parse(reply.at) < sentAt) return
        stopCloseWatch(id)
        await finishLiveClose(conv, t)
      } catch {
        stopCloseWatch(id)
      } finally {
        busy = false
      }
    }, CLOSE_WATCH_MS)
    timer.unref?.()
    closeWatchers.set(id, timer)
  }

  /** Adds live_running, turn_open and the derived state the UI shows. */
  function enrich(conv, { withTranscript = false } = {}) {
    const live = liveRunning(conv)
    let turnOpen = false
    let lastActivity = conv.last_activity_at
    if (live || withTranscript) {
      const t = transcriptFor(conv, { limit: 1 })
      if (t) {
        turnOpen = t.turn_open && Date.now() - Date.parse(t.modified_at) < STALE_TURN_MS
        if (t.last_activity_at && t.last_activity_at > lastActivity) lastActivity = t.last_activity_at
      }
    }
    const claudeStatus = live ? liveClaude(conv)?.status ?? null : null
    const busy = claudeStatus === 'busy'
    // Claude Code marks a session 'waiting' while its TUI sits at a prompt (a question, a permission
    // or plan approval). The turn is still open, but nothing happens until someone answers it.
    const waitingPrompt = claudeStatus === 'waiting'
    const working = conv.running_turns > 0 || conv.queued_turns > 0 || (live && (turnOpen || busy))
    // The terminal went away without a pause or close: right away when it's gone, and after the
    // minute sweep has cleared the link (live_ended_at). Not a pause, so it isn't shown as one.
    const ended = !live && conv.mode === 'live' && Boolean(conv.live_ended_at || conv.live_terminal_id)
    const state = conv.status === 'closed' ? 'closed'
      : conv.open_questions > 0 || waitingPrompt ? 'needs_you'
      : working ? 'working'
      : live ? 'live'
      : ended ? 'ended'
      : 'paused'
    return { ...conv, live_running: live, turn_open: turnOpen, waiting_prompt: waitingPrompt, state, last_activity_at: lastActivity }
  }

  async function get(id, opts) {
    return enrich(await dbCall('getConversationDb', id), opts)
  }

  async function list({ agent_path = null, status = 'open' } = {}) {
    const rows = await dbCall('listConversationsDb', { agent_path, status })
    return rows.map(c => enrich(c))
  }

  /**
   * Before a Codex chat's terminal starts: make sure the stored session is one it can resume. An id
   * that is a subagent's (stored before subagents were told apart) or another chat's would open
   * the wrong thread, so it is replaced by the chat's own session: the one carrying its note, else
   * the subagent's parent. No stored file at all is a chat that never got going; Codex starts fresh.
   * A stored session that can't be resumed and has no replacement is refused, so the chat offers
   * the picker instead of silently starting a blank session.
   */
  async function ensureCodexSession(conv) {
    if (!isCodex(conv)) return conv
    const opts = { conversationId: conv.id, cwd: conv.agent_path }
    if (codexSessionResumable(conv.session_id, opts)) return conv
    const info = codexSessionInfo(conv.session_id)
    const own = findCodexConversationSession(conv.id, conv.agent_path)
      ?? (info?.parentId && codexSessionResumable(info.parentId, opts) ? info.parentId : null)
    if (own) {
      conv = await dbCall('updateConversationDb', conv.id, { session_id: own, session_started: true })
      changed(conv.id)
      return conv
    }
    if (info) throw fail(409, 'This chat’s Codex session could not be found. Pick the session to resume from the list.')
    return conv
  }

  /**
   * The shell line that runs Claude on the conversation's session. Resumes only a session Claude
   * wrote (see conversationTurnSession); otherwise creates it. The first message rides in as the
   * TUI's initial prompt, so nothing is typed before it is ready. The env lets the agent tag
   * ask_question with this conversation, so answers come straight back. A session held by another
   * Claude account is resumed under that account (see sessionConfigDir), overriding any account
   * the command itself names.
   */
  function liveCommandLine(conv, { message = null } = {}) {
    const base = liveCommandFor(conv.agent_path, loadSettings(), conv)
    if (isCodex(conv)) {
      // Codex picks its own session id; a new chat starts fresh and the id is read from the
      // terminal once Codex writes it (followLiveSession). Options go before `resume`.
      const env = `QALATRA_CONVERSATION_ID=${shellQuote(conv.id)}`
      const resume = sessionExists(conv) ? ` resume ${shellQuote(conv.session_id)}` : ''
      return `${env} ${base}${resume}${message ? ` ${shellQuote(message)}` : ''}`
    }
    const started = transcriptExists(conv.session_id, { cwd: conv.agent_path, configDirs: profileDirs(conv.claude_profile) })
    const sessionFlag = started ? `--resume ${shellQuote(conv.session_id)}` : `--session-id ${shellQuote(conv.session_id)}`
    const found = started && !conv.claude_profile ? sessionConfigDir(conv.session_id, { cwd: conv.agent_path, currentDir: '/nonexistent' }) : null
    const named = /(?:^|\s)CLAUDE_CONFIG_DIR=('[^']*'|"[^"]*"|\S+)/.exec(base)?.[1]?.replace(/^['"]|['"]$/g, '')
    const expand = d => d && d.startsWith('~') ? path.join(process.env.HOME ?? '', d.slice(1)) : d
    const current = expand(named) || process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME ?? '', '.claude')
    const profile = found && path.resolve(found) !== path.resolve(current) ? found : null
    const env = `QALATRA_CONVERSATION_ID=${shellQuote(conv.id)} QALATRA_SESSION_ID=${shellQuote(conv.session_id)}`
      + (profile ? ` CLAUDE_CONFIG_DIR=${shellQuote(profile)}` : '')
    const note = `--append-system-prompt ${shellQuote(conversationSystemNote(conv.id))}`
    return `${env} ${profile ? withoutConfigDir(base) : base} ${note} ${sessionFlag}${message ? ` ${shellQuote(message)}` : ''}`
  }

  /** Start the CLI in a new terminal; returns { terminalId, launchedAt } for the caller to store. */
  function startLive(conv, { message = null } = {}) {
    if (!terminalManager) throw fail(501, 'Live conversations need the terminal manager')
    const tmux = terminalManager.status()
    if (!tmux.ok) throw fail(400, `Live mode needs tmux on this server: ${tmux.error}`)
    const command = liveCommandLine(conv, { message })
    const launchedAt = Date.now()
    liveLaunched.set(conv.id, launchedAt)
    const session = terminalManager.createSession({
      cwd: conv.agent_path,
      title: `💬 ${conv.title || 'Conversation'}`,
      agentPath: conv.agent_path,
      command,
    })
    return { terminalId: session.id, launchedAt: new Date(launchedAt).toISOString() }
  }

  async function send(id, text, { kind = 'message', receipt = null } = {}) {
    const body = typeof text === 'string' ? text.trim() : ''
    if (!body) throw fail(400, 'message text required')
    let conv = await dbCall('getConversationDb', id)
    assertFolder(conv.agent_path)
    // While closing, every message reminds the agent how to say it's done (hidden in the chat).
    const outgoing = withCodexNote(conv, conv.closing && kind !== 'wrap_up' ? withClosingReminder(body) : body)
    const running = liveRunning(conv)
    const live = running || conv.mode === 'live'
    if (running) {
      // Claude exited back to the shell: typing the message there runs it as a shell command.
      if (terminalManager.panePids && !liveClaude(conv)) {
        throw fail(409, `${agentName(conv)} isn't running in this chat's terminal. Resume a session first.`)
      }
      terminalManager.sendText(conv.live_terminal_id, outgoing)
      liveSent.set(conv.id, { text: body, kind, at: Date.now() })
      conv = await dbCall('noteLiveMessageDb', conv.id, { text: body, kind })
    } else if (conv.mode === 'live') {
      const ready = await ensureCodexSession(conv)
      // A Codex chat whose session was just recovered already carries its note.
      const message = ready === conv ? outgoing : withCodexNote(ready, conv.closing && kind !== 'wrap_up' ? withClosingReminder(body) : body)
      conv = ready
      const { terminalId, launchedAt } = startLive(conv, { message })
      await dbCall('updateConversationDb', conv.id, { live_terminal_id: terminalId, live_launched_at: launchedAt })
      liveSent.set(conv.id, { text: body, kind, at: Date.now() })
      conv = await dbCall('noteLiveMessageDb', conv.id, { text: body, kind })
    } else {
      conv = (await dbCall('queueConversationTurnDb', conv.id, { text: outgoing, kind }, receipt)).conversation
      // Someone is watching the chat: start the turn now rather than at the next admission tick.
      void wakeAgentJobs()
    }
    // Turns record their receipt atomically with the queued job. Live chats have no job.
    if (receipt && live) await dbCall('markQuestionDeliveredDb', receipt.id, receipt.revision)
    // A Turns chat closes when its turn finishes (conversations.js); a Live one is watched.
    if (conv.closing && liveRunning(conv)) watchClose(conv.id, liveSent.get(conv.id)?.at ?? Date.now())
    changed(conv.id)
    return enrich(conv)
  }

  /** Pause: stop whatever runs — queued and running turns, and the Live terminal. The session stays. */
  async function pause(id) {
    const conv = await dbCall('getConversationDb', id)
    const { running } = await dbCall('pauseConversationDb', conv.id)
    for (const jobId of running) stopAgentJob(jobId)
    if (conv.live_terminal_id) {
      try { terminalManager?.killSession(conv.live_terminal_id, { remove: true }) } catch {}
    }
    // Pausing a chat whose terminal had already ended acknowledges it: it is paused now.
    if (conv.live_terminal_id || conv.live_ended_at) {
      await dbCall('updateConversationDb', conv.id, { live_terminal_id: null, live_ended_at: null })
    }
    changed(conv.id)
    return get(conv.id)
  }

  /**
   * Close. Default runs the agent's wrap-up routine as a turn; the conversation closes itself when
   * the reply says nothing is left open (READY_TO_CLOSE). `force` closes at once.
   */
  async function close(id, { force = false } = {}) {
    const conv = await dbCall('getConversationDb', id)
    if (force || !conv.session_started && !sessionExists(conv)) {
      await pause(conv.id)
      await dbCall('closeConversationDb', conv.id)
      changed(conv.id)
      return get(conv.id)
    }
    const prompt = await dbCall('conversationWrapUpPromptDb', conv.agent_path)
    return send(conv.id, prompt, { kind: 'wrap_up' })
  }

  async function update(id, patch = {}) {
    const before = await dbCall('getConversationDb', id)
    const allowed = {}
    for (const k of ['title', 'mode', 'linked_task_id']) if (patch[k] !== undefined) allowed[k] = patch[k]
    if (patch.closing === false) allowed.closing = false
    const after = await dbCall('updateConversationDb', before.id, allowed)
    changed(after.id)
    return enrich(after)
  }

  /** "Open terminal": the raw Claude TUI on this session. Reuses the Live terminal if one runs. */
  async function openTerminal(id) {
    const conv = await dbCall('getConversationDb', id)
    if (liveRunning(conv)) return { terminal_id: conv.live_terminal_id }
    if (conv.running_turns > 0) throw fail(409, 'A turn is running on this session. Pause it first, or wait for it to finish.')
    const ready = await ensureCodexSession(conv)
    const { terminalId, launchedAt } = startLive(ready)
    await dbCall('updateConversationDb', conv.id, { live_terminal_id: terminalId, live_launched_at: launchedAt, session_started: true })
    changed(conv.id)
    return { terminal_id: terminalId }
  }

  async function transcript(id, opts = {}) {
    const followed = await followLiveSession(await dbCall('getConversationDb', id))
    const conv = followed.conv
    const t = transcriptFor(conv, opts)
    const live = liveView(conv, t, followed.claude)
    if (t?.title && !conv.title_chosen && t.title !== conv.title) {
      try { await dbCall('updateConversationDb', conv.id, { auto_title: t.title }) } catch {}
    }
    const jobs = await dbCall('listAgentJobsForConversationDb', conv.id)
    return {
      conversation: enrich(conv),
      transcript: t ?? { session_id: conv.session_id, total: 0, start: 0, items: [], title: null, last_activity_at: null, turn_open: false },
      // Turns waiting to run, and the newest turn if it failed — neither is in the transcript.
      pending: [
        ...jobs.filter(j => j.status === 'queued' || (j.status === 'running' && !turnRecorded(t, j))).map(j => ({ job_id: j.id, text: stripQalatraNotes(j.user_message), status: j.status, kind: j.conversation_kind })),
        ...(live.pending ? [live.pending] : []),
      ],
      last_problem: problemOf(jobs[0]),
      live_screen: live.screen,
      live_question: live.question,
      // Claude exited to the shell: the folder's recent sessions (any account) to resume.
      live_resume: live.resume ?? null,
    }
  }

  /**
   * Whether a running turn's message is in the transcript yet. Claude writes it only once it has
   * started (MCP servers connected and so on), which can take a while; until then the chat keeps
   * showing the message as pending instead of "working" under the previous turn's last item.
   * started_at is SQLite's UTC `YYYY-MM-DD HH:MM:SS`.
   */
  function turnRecorded(t, job) {
    if (!t) return false
    if (!job.user_message) return true
    const started = Date.parse(`${String(job.started_at ?? job.created_at ?? '').replace(' ', 'T')}Z`)
    if (!Number.isFinite(started)) return true
    return (Date.parse(t.last_user_at ?? '') || 0) >= started - 5_000
  }

  /**
   * For a running Live terminal: the message the chat sent that Claude has not recorded yet, and
   * the terminal's screen when the chat can't explain what is happening — no Claude running in it,
   * no transcript yet, or a sent message still unrecorded while Claude sits idle. That screen is
   * usually a prompt waiting for a keypress (trust this folder, a login, a permission question).
   */
  // The chat polls every few seconds while Claude is gone; the folder scan reads file tails.
  const resumeCache = new Map() // folder -> { at, list }
  function resumeChoices(conv) {
    const folder = conv.agent_path
    const key = `${conv.id}:${conv.session_id}:${folder}`
    const hit = resumeCache.get(key)
    if (hit && Date.now() - hit.at < 10_000) return hit.list
    const found = isOpencode(conv) ? [] : isCodex(conv) ? listCodexFolderSessions(folder, { limit: 8, preview: true }) : listFolderSessions(folder, { limit: 5, preview: true, configDirs: profileDirs(conv.claude_profile) })
    const list = markThisChat(conv, found)
    resumeCache.set(key, { at: Date.now(), list })
    while (resumeCache.size > 50) resumeCache.delete(resumeCache.keys().next().value)
    return list
  }

  /**
   * Flag the session that is this chat's own (`this_chat`): for Codex the one carrying the chat's
   * note (or the stored id), for Claude the stored id. Codex's is kept in the list even when the
   * folder is busy enough to push it past the first few.
   */
  function markThisChat(conv, list) {
    const own = isCodex(conv)
      ? (codexSessionResumable(conv.session_id, { conversationId: conv.id, cwd: conv.agent_path }) ? conv.session_id : findCodexConversationSession(conv.id, conv.agent_path))
      : conv.session_id
    let out = list.map(s => ({ ...s, this_chat: Boolean(own) && s.session_id === own }))
    if (own && !out.some(s => s.this_chat) && isCodex(conv)) {
      const extra = listCodexFolderSessions(conv.agent_path, { limit: 50, preview: true }).find(s => s.session_id === own)
      if (extra) out = [{ ...extra, this_chat: true }, ...out]
    }
    return out.slice(0, 5)
  }

  function liveView(conv, t, claude) {
    if (!liveRunning(conv)) {
      liveSent.delete(conv.id)
      // The terminal went away unpaused (a crash, a kill): offer the folder's sessions, this chat's
      // marked, in case Resume can't find the right one on its own.
      const resume = conv.live_ended_at && !isOpencode(conv) ? resumeChoices(conv) : null
      return { pending: null, screen: null, question: null, resume }
    }
    const sent = liveSent.get(conv.id) ?? null
    const lastUserAt = Date.parse(t?.last_user_at ?? '') || 0
    const delivered = sent && lastUserAt >= sent.at - 5_000
    if (delivered) liveSent.delete(conv.id)
    const waiting = sent && !delivered ? sent : null
    const pending = waiting ? { job_id: `live-${waiting.at}`, text: waiting.text, status: 'sent', kind: waiting.kind } : null
    // Claude takes a few seconds to start and write its records; don't flash the screen meanwhile.
    const settled = !sent || Date.now() - sent.at > 6_000
    // Waiting at a prompt. An AskUserQuestion is in the transcript, so the chat can show it and
    // answer it; anything else (a permission or plan prompt) is only on the screen.
    const atPrompt = claude?.status === 'waiting'
    const question = atPrompt && t?.asking && answerable(t.asking) ? t.asking : null
    if (question) return { pending, screen: null, question }
    const stuck = atPrompt ? 'prompt'
      : !settled ? null
      : !claude ? 'no_claude'
      : !t ? 'not_started'
      : waiting && Date.now() - waiting.at > 8_000 && claude.status !== 'busy' ? 'not_received'
      : null
    if (!stuck) return { pending, screen: null, question: null }
    const text = terminalManager?.captureScreen?.(conv.live_terminal_id) ?? ''
    const resume = stuck === 'no_claude' ? resumeChoices(conv) : null
    return { pending, screen: text ? { reason: stuck, text } : null, question: null, resume }
  }

  // The keys below are what Claude Code's question picker takes (checked against the TUI): an
  // option's number picks it, the number after the last option is "Type something", and a
  // several-question form ends on a review screen whose option 1 submits. Multi-select questions
  // toggle instead of picking, so those are left to the terminal.
  function answerable(asking) {
    return asking.questions.every(q => !q.multi_select && q.options.length + 1 <= 9)
  }

  /**
   * Answer the AskUserQuestion a Live terminal is waiting on. `answers` has one entry per question:
   * { option: <index> } or { text: '<own answer>' }. Refused unless that exact question is still
   * the one waiting, so a stale click can't type digits into whatever is on screen now.
   */
  async function answerPrompt(id, { tool_use_id: toolUseId, answers } = {}) {
    const conv = await dbCall('getConversationDb', id)
    if (!liveRunning(conv)) throw fail(409, 'The terminal is not running.')
    const claude = liveClaude(conv)
    const t = transcriptFor(conv, { limit: 1 })
    const asking = t?.asking
    if (claude?.status !== 'waiting' || !asking || asking.id !== toolUseId) throw fail(409, 'That question is no longer waiting for an answer.')
    if (!answerable(asking)) throw fail(400, 'Answer this one in the terminal.')
    if (!Array.isArray(answers) || answers.length !== asking.questions.length) throw fail(400, 'One answer per question required.')
    const keys = []
    asking.questions.forEach((q, i) => {
      const a = answers[i] ?? {}
      if (Number.isInteger(a.option) && a.option >= 0 && a.option < q.options.length) {
        keys.push({ key: String(a.option + 1) })
      } else if (typeof a.text === 'string' && a.text.trim()) {
        keys.push({ key: String(q.options.length + 1) }, { text: a.text.trim().replace(/\s*\n\s*/g, ' ') }, { key: 'Enter' })
      } else {
        throw fail(400, `Question ${i + 1} needs an option or your own answer.`)
      }
    })
    if (asking.questions.length > 1) keys.push({ key: '1' })
    terminalManager.sendKeys(conv.live_terminal_id, keys)
    changed(conv.id)
    return get(conv.id)
  }

  /**
   * Claude exited in the Live terminal (or the terminal is gone): run it again on a session the
   * person picked from the folder's recent ones, under the account that holds that session. The
   * chat's stored id is only what ran last, which can be a session resumed by mistake.
   */
  async function resumeLive(id, { session_id: sessionId } = {}) {
    let conv = await dbCall('getConversationDb', id)
    assertFolder(conv.agent_path)
    const known = (isCodex(conv) ? listCodexFolderSessions(conv.agent_path, { limit: 50 }) : listFolderSessions(conv.agent_path, { limit: 50, configDirs: profileDirs(conv.claude_profile) })).find(s => s.session_id === sessionId)
    if (!known) throw fail(404, 'That session was not found for this folder.')
    if (liveRunning(conv) && liveClaude(conv)) throw fail(409, `${agentName(conv)} is already running in this chat's terminal.`)
    if (conv.running_turns > 0) throw fail(409, 'A turn is running on this chat. Pause it first.')
    conv = await dbCall('updateConversationDb', conv.id, { session_id: sessionId, session_started: true, live_ended_at: null })
    if (liveRunning(conv)) {
      const launchedAt = Date.now()
      liveLaunched.set(conv.id, launchedAt)
      terminalManager.sendText(conv.live_terminal_id, liveCommandLine(conv))
      conv = await dbCall('updateConversationDb', conv.id, { live_launched_at: new Date(launchedAt).toISOString() })
    } else {
      const { terminalId, launchedAt } = startLive(conv)
      conv = await dbCall('updateConversationDb', conv.id, { live_terminal_id: terminalId, live_launched_at: launchedAt })
    }
    liveSent.delete(conv.id)
    changed(conv.id)
    return enrich(conv)
  }

  async function sessionsForFolder(agentPath, runtime = 'claude', claudeProfile = null) {
    profileDir(claudeProfile, runtime)
    if (!agentPath) throw fail(400, 'agent_path required')
    const attached = new Map((await dbCall('listConversationsDb', { agent_path: agentPath, status: 'all', limit: 1000 })).map(c => [c.session_id, c.id]))
    const found = runtime === 'opencode' ? [] : runtime === 'codex' ? listCodexFolderSessions(agentPath, { limit: 20 }) : listFolderSessions(agentPath, { limit: 20, configDirs: profileDirs(claudeProfile) })
    return found.map(s => ({ ...s, conversation_id: attached.get(s.session_id) ?? null }))
  }

  /** An answered question goes straight into the conversation that asked it, if it's still open. */
  async function deliverAnswer(question) {
    if (!question || question.status !== 'answered') return null
    const conv = await dbCall('conversationForQuestionDb', question.id, question.revision)
    if (!conv) return null
    await send(conv.id, answerDeliveryMessage(question), { receipt: { id: question.id, revision: question.revision } })
    return conv.id
  }

  /**
   * An answer to a question that lives on another server: the chat runs here, but its agent's MCP
   * points elsewhere, so that server stored the question and could not type the answer in. The app
   * forwards the answered question; only its id, title and answer are used.
   */
  async function deliverForeignAnswer(conversationId, question) {
    if (!question || typeof question !== 'object' || question.status !== 'answered'
      || typeof question.id !== 'string' || typeof question.title !== 'string') {
      const err = new Error('An answered question is required'); err.status = 400; throw err
    }
    const conv = await dbCall('getConversationDb', conversationId)
    if (conv.status !== 'open') {
      const err = new Error('This conversation is closed'); err.status = 409; throw err
    }
    const answer = question.answer && typeof question.answer === 'object' ? question.answer : {}
    return send(conv.id, answerDeliveryMessage({
      id: question.id.slice(0, 200),
      title: question.title.slice(0, 500),
      answer: {
        labels: Array.isArray(answer.labels) ? answer.labels.map(String).slice(0, 50) : [],
        text: typeof answer.text === 'string' ? answer.text : null,
        relayed_from: typeof answer.relayed_from === 'string' ? answer.relayed_from.slice(0, 8000) : null,
        delegate_reason: typeof answer.delegate_reason === 'string' ? answer.delegate_reason.slice(0, 600) : null,
        revised_by: answer.revised_by === 'human' ? 'human' : null,
      },
      answered_by: typeof question.answered_by === 'string' ? question.answered_by.slice(0, 100) : null,
    }))
  }

  /**
   * Every minute: auto-pause Live terminals quiet past the idle window (only when one is set), and finish a
   * Live Close whose reply said nothing is left open.
   */
  async function sweep() {
    const settings = loadSettings() ?? {}
    // Off unless set: a Live chat is a terminal, and stays up until it is paused or closed.
    // `conversationIdleMinutes` > 0 opts in to pausing a quiet one.
    const idleMinutes = Number.isFinite(Number(settings.conversationIdleMinutes)) && Number(settings.conversationIdleMinutes) > 0
      ? Number(settings.conversationIdleMinutes) : null
    const open = await dbCall('listConversationsDb', { status: 'open', limit: 1000 })
    for (const conv of open) {
      if (!conv.live_terminal_id) continue
      if (!liveRunning(conv)) {
        // Gone without a pause or close: keep the session, and remember it ended so the chat says so.
        await dbCall('updateConversationDb', conv.id, { live_terminal_id: null, live_ended_at: new Date().toISOString() })
        changed(conv.id)
        continue
      }
      const t = transcriptFor(conv, { limit: 3 })
      if (!t) continue
      const quietMs = Date.now() - Date.parse(t.modified_at)
      if (await finishLiveClose(conv, t)) continue
      if (idleMinutes && !t.turn_open && quietMs > idleMinutes * 60 * 1000) {
        try { terminalManager.killSession(conv.live_terminal_id, { remove: true }) } catch {}
        await dbCall('updateConversationDb', conv.id, { live_terminal_id: null })
        changed(conv.id)
      }
    }
  }

  return { list, get, send, pause, close, update, openTerminal, transcript, answerPrompt, resumeLive, sessionsForFolder, deliverAnswer, deliverForeignAnswer, sweep, enrich }
}

function problemOf(job) {
  if (!job || !['failed', 'timed_out', 'orphaned'].includes(job.status)) return null
  const text = String(job.result ?? '')
  return { job_id: job.id, status: job.status, message: text.length > 1500 ? `${text.slice(0, 1500)}…` : text, at: job.completed_at }
}
