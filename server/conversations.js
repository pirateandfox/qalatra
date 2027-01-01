// Conversations with agents (plan/AGENT_WORKSPACE_DESIGN_BRIEF.md §3–4). A conversation is one
// long-running session in an agent's folder. It has no due date, priority or task status.
// The chat comes from the session transcript (server/transcripts.js). This table only holds
// what Qalatra needs to drive the session.
//
// Two modes:
// - turns: each message is one agent_jobs row with conversation_id set and task_id NULL. The job
//   runner resumes the session for one turn and exits, so nothing is held open between messages.
// - live: a Claude TUI runs in a tmux session (server/terminal-sessions.js); messages are typed into
//   it. Auto-pauses (tmux killed) after a quiet spell; the next message starts it again on --resume.
//
// Every conversation owns its Claude session id from birth: a new one is pre-assigned and passed as
// `--session-id` on the first turn, so the transcript can be found while that turn is still running.

import crypto from 'crypto'
import { profileDir, profileDirs } from './claude-profiles.js'
import { transcriptExists } from './transcripts.js'

import { inferRuntime } from './agent-runtimes.js'
import { delegateBy, relayedBy, forPersonSql } from './questions.js'

export const CONVERSATION_MODES = ['turns', 'live']
/** Which CLI a chat runs. Chosen when the chat starts and never changes (its session belongs to it). */
export const CONVERSATION_RUNTIMES = ['claude', 'codex', 'opencode']
export const READY_TO_CLOSE = '[[ready-to-close]]'
export const DEFAULT_WRAP_UP = 'Is anything left hanging we haven\'t discussed? If not, commit all your work and make sure everything is synced.'
const TITLE_MAX = 120
const MESSAGE_MAX = 100_000
// Claude and Codex ids are UUIDs; OpenCode's are `ses_…`.
const SESSION_RE = /^[a-zA-Z0-9_-]{8,80}$/
const LOCAL_COMMAND_MAX = 2000
export const DEFAULT_AGENT_COMMAND = 'claude --dangerously-skip-permissions'
// Codex's equivalent of Claude's bypass flag: the chat cannot show Codex's approval prompts.
export const DEFAULT_CODEX_COMMAND = 'codex --dangerously-bypass-approvals-and-sandbox'
// OpenCode's equivalent: `--auto` approves what its config does not deny.
export const DEFAULT_OPENCODE_COMMAND = 'opencode run --auto'
// provider/model as `opencode models` prints it. Shell-safe characters only: it is added to the
// command unquoted, because a command string is split into arguments without a shell.
export const MODEL_RE = /^[\w.@:/-]{1,120}$/

function fail(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

function nowIso() {
  return new Date().toISOString()
}

function tryAlter(db, sql) {
  try { db.exec(sql) } catch {}
}

export function ensureConversationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id               TEXT PRIMARY KEY,
      agent_path       TEXT NOT NULL,
      title            TEXT,
      title_chosen     INTEGER NOT NULL DEFAULT 0,
      session_id       TEXT NOT NULL,
      session_started  INTEGER NOT NULL DEFAULT 0,
      mode             TEXT NOT NULL DEFAULT 'turns',
      status           TEXT NOT NULL DEFAULT 'open',
      closing          INTEGER NOT NULL DEFAULT 0,
      live_terminal_id TEXT,
      linked_task_id   TEXT,
      created_at       TEXT NOT NULL,
      last_activity_at TEXT NOT NULL,
      closed_at        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_agent ON conversations(agent_path, status, last_activity_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_session ON conversations(session_id) WHERE status = 'open';
  `)
  // A chat a desktop app started in this computer's copy of a remote server's agent folder
  // (Settings → Instances → Local copies). Its command comes from agent.config `local.command`, then
  // the command the app sent for that server (`local_command`), before the folder's usual commands:
  // the folder's agent.config travels with it from the server and names the server's account.
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN local_copy INTEGER NOT NULL DEFAULT 0')
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN local_command TEXT')
  // When a Live chat's terminal was found gone without Qalatra pausing or closing it (it exited,
  // crashed, or Claude was quit in it). The chat shows "Terminal ended" until it is resumed, paused
  // or closed, so it doesn't look like a deliberate pause. The session is kept either way.
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN live_ended_at TEXT')
  // 'claude' or 'codex'. A Codex chat's session_id is a placeholder until Codex reports the id it
  // picked (Codex can't be handed one), then it is the Codex session id.
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN claude_profile TEXT')
  tryAlter(db, 'ALTER TABLE agent_jobs ADD COLUMN claude_profile TEXT')
  tryAlter(db, "ALTER TABLE conversations ADD COLUMN runtime TEXT NOT NULL DEFAULT 'claude'")
  // The model an OpenCode chat runs (provider/model); NULL leaves it to the CLI's own default.
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN model TEXT')
  // When the CLI was last started in the chat's Live terminal. A Codex session started since then
  // may be the one running there; kept on the row so a server restart doesn't move that window.
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN live_launched_at TEXT')
  // Every session id the chat held before its current one, oldest first ([{ session_id, at }],
  // newest 20), so a wrong switch can be undone and traced.
  tryAlter(db, 'ALTER TABLE conversations ADD COLUMN previous_session_ids TEXT')
  tryAlter(db, 'ALTER TABLE agent_jobs ADD COLUMN conversation_id TEXT')
  tryAlter(db, "ALTER TABLE agent_jobs ADD COLUMN conversation_kind TEXT")
  // The conversation a task was created in (MCP create_task conversation_id). Not a foreign key:
  // clearing closed conversations leaves the tasks, and their link just stops resolving.
  tryAlter(db, 'ALTER TABLE tasks ADD COLUMN conversation_id TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_conversation ON tasks(conversation_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_agent_jobs_conversation ON agent_jobs(conversation_id, status)')
}

function cleanTitle(title) {
  if (title === undefined || title === null) return null
  const t = String(title).replace(/\s+/g, ' ').trim()
  return t ? t.slice(0, TITLE_MAX) : null
}

/** Title from a first message: its first line, trimmed to something a list row can hold. */
export function titleFromMessage(text) {
  const line = String(text ?? '').split('\n').map(l => l.trim()).find(Boolean) ?? ''
  if (!line) return null
  return line.length > 70 ? `${line.slice(0, 69)}…` : line
}

const SELECT = `
  SELECT c.*,
    (SELECT COUNT(*) FROM agent_jobs j WHERE j.conversation_id = c.id AND j.status = 'running') AS running_turns,
    (SELECT COUNT(*) FROM agent_jobs j WHERE j.conversation_id = c.id AND j.status = 'queued') AS queued_turns,
    (SELECT COUNT(*) FROM questions q WHERE q.status = 'open' AND ${forPersonSql('q')} AND (q.conversation_id = c.id OR q.discussion_conversation_id = c.id OR (q.session_id IS NOT NULL AND q.session_id = c.session_id))) AS open_questions,
    (SELECT t.title FROM tasks t WHERE t.id = c.linked_task_id) AS linked_task_title,
    (SELECT COUNT(*) FROM tasks t WHERE t.conversation_id = c.id AND t.status != 'deleted') AS task_count,
    (SELECT COUNT(*) FROM tasks t WHERE t.conversation_id = c.id AND t.status = 'active') AS open_task_count
  FROM conversations c`

function shape(row) {
  if (!row) return null
  return {
    ...row,
    title_chosen: Boolean(row.title_chosen),
    session_started: Boolean(row.session_started),
    closing: Boolean(row.closing),
    local_copy: Boolean(row.local_copy),
    running_turns: row.running_turns ?? 0,
    queued_turns: row.queued_turns ?? 0,
    open_questions: row.open_questions ?? 0,
    task_count: row.task_count ?? 0,
    open_task_count: row.open_task_count ?? 0,
  }
}

export function getConversation(db, id) {
  const row = db.prepare(`${SELECT} WHERE c.id = ?`).get(String(id))
  if (!row) throw fail(404, `Conversation ${id} not found`)
  return shape(row)
}

export function listConversations(db, { agent_path = null, status = 'open', limit = 200 } = {}) {
  const where = []
  const args = []
  if (agent_path) { where.push('c.agent_path = ?'); args.push(agent_path) }
  if (status && status !== 'all') { where.push('c.status = ?'); args.push(status) }
  const sql = `${SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY c.last_activity_at DESC LIMIT ?`
  return db.prepare(sql).all(...args, Math.max(1, Math.min(1000, Number(limit) || 200))).map(shape)
}

/**
 * Start a conversation. `session_id` continues an existing Claude session (one started in a
 * terminal); without it a fresh id is reserved for the first turn.
 */
function cleanLocalCommand(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw fail(400, 'local_command must be a string')
  const v = value.trim()
  if (!v) return null
  if (v.length > LOCAL_COMMAND_MAX || /[\r\n\0]/.test(v)) throw fail(400, `local_command must be one line of at most ${LOCAL_COMMAND_MAX} characters`)
  return v
}

/**
 * The command a conversation runs: Live's TUI and every Turns turn go through this, so the two
 * never disagree. `hasPlaceholder` is workers.js's commandHasPlaceholder (passed in to keep this
 * module free of the job runner). For a local copy, agent.config `local.command` (one agent's
 * exception) beats the app's per-server command, and both beat the folder's own commands, which
 * belong to the server the folder came from. Anything else is unchanged: conversation_command,
 * then a plain `command`, then the box's default.
 */
export function conversationCommand(cfg, conv, settings = {}, hasPlaceholder = () => false) {
  if (conv?.runtime === 'codex') return codexConversationCommand(cfg, settings, hasPlaceholder)
  if (conv?.runtime === 'opencode') return opencodeConversationCommand(cfg, conv, settings)
  // A Claude chat in a folder whose own commands run another CLI uses the default Claude command.
  const isCodex = c => ['codex', 'opencode'].includes(inferRuntime(c, { onWarn: () => {} }))
  if (conv?.local_copy) {
    const own = cfg?.local?.command
    if ((typeof own === 'string' && own.trim()) || (Array.isArray(own) && own.length)) return { command: own, source: 'agent.config local.command' }
    if (conv.local_command) return { command: conv.local_command, source: 'the local command for this server' }
  }
  if (cfg?.conversation_command && !isCodex(cfg.conversation_command)) return { command: cfg.conversation_command, source: 'conversation_command' }
  if (cfg?.command && !hasPlaceholder(cfg.command) && !isCodex(cfg.command) && cfg.runtime !== 'codex') return { command: cfg.command, source: 'command', declaredRuntime: cfg.runtime }
  const fallback = settings.defaultAgentCommand && !isCodex(settings.defaultAgentCommand) ? settings.defaultAgentCommand : DEFAULT_AGENT_COMMAND
  return { command: fallback, source: 'the default agent command' }
}

/**
 * A Codex chat's command: agent.config `codex_command`, else the folder's own conversation_command
 * or command when it already runs Codex, else the box's `defaultCodexCommand`, else Codex with
 * approvals bypassed. Local copies' commands name a Claude account and don't apply.
 */
export function codexConversationCommand(cfg, settings = {}, hasPlaceholder = () => false) {
  const isCodex = c => inferRuntime(c, { onWarn: () => {} }) === 'codex'
  const own = cfg?.codex_command
  if ((typeof own === 'string' && own.trim()) || (Array.isArray(own) && own.length)) return { command: own, source: 'codex_command', declaredRuntime: 'codex' }
  if (cfg?.conversation_command && isCodex(cfg.conversation_command)) return { command: cfg.conversation_command, source: 'conversation_command', declaredRuntime: 'codex' }
  if (cfg?.command && !hasPlaceholder(cfg.command) && isCodex(cfg.command)) return { command: cfg.command, source: 'command', declaredRuntime: 'codex' }
  return { command: settings.defaultCodexCommand || DEFAULT_CODEX_COMMAND, source: settings.defaultCodexCommand ? 'the default Codex command' : 'the built-in Codex command', declaredRuntime: 'codex' }
}

/**
 * An OpenCode chat's command: agent.config `opencode_command`, else the box's
 * `defaultOpencodeCommand`, else `opencode run --auto`; the chat's model is added as `--model`
 * unless the command names one itself.
 */
export function opencodeConversationCommand(cfg, conv, settings = {}) {
  const own = cfg?.opencode_command
  const picked = (typeof own === 'string' && own.trim()) || (Array.isArray(own) && own.length)
    ? { command: own, source: 'opencode_command' }
    : { command: settings.defaultOpencodeCommand || DEFAULT_OPENCODE_COMMAND, source: settings.defaultOpencodeCommand ? 'the default OpenCode command' : 'the built-in OpenCode command' }
  const model = conv?.model && MODEL_RE.test(conv.model) ? conv.model : null
  let command = picked.command
  if (model) {
    const names = Array.isArray(command) ? command.some(a => a === '-m' || a === '--model') : /(^|\s)(-m|--model)(\s|=)/.test(command)
    if (!names) command = Array.isArray(command) ? [...command, '--model', model] : `${String(command).trim()} --model ${model}`
  }
  return { command, source: picked.source, declaredRuntime: 'opencode' }
}

export function createConversation(db, { agent_path, title = null, mode = 'turns', session_id = null, linked_task_id = null, local_copy = false, local_command = null, runtime = 'claude', model = null, claude_profile = null } = {}) {
  const agentPath = typeof agent_path === 'string' ? agent_path.trim() : ''
  if (!agentPath) throw fail(400, 'agent_path required')
  if (!CONVERSATION_MODES.includes(mode)) throw fail(400, `mode must be one of ${CONVERSATION_MODES.join(', ')}`)
  const rt = runtime ?? 'claude'
  if (!CONVERSATION_RUNTIMES.includes(rt)) throw fail(400, `runtime must be one of ${CONVERSATION_RUNTIMES.join(', ')}`)
  profileDir(claude_profile, rt)
  if (session_id != null && !SESSION_RE.test(String(session_id))) throw fail(400, 'session_id is not a Claude session id')
  // OpenCode has no terminal chat here yet: its chats run one turn per message.
  if (rt === 'opencode' && mode === 'live') throw fail(400, 'OpenCode chats run in Turns mode')
  const chatModel = rt === 'opencode' && model != null && String(model).trim() ? String(model).trim() : null
  if (chatModel && !MODEL_RE.test(chatModel)) throw fail(400, 'model must look like provider/model')
  if (session_id) {
    const taken = db.prepare(`SELECT id FROM conversations WHERE session_id = ? AND status = 'open'`).get(String(session_id))
    if (taken) {
      const existing = getConversation(db, taken.id)
      if (claude_profile && existing.claude_profile !== claude_profile) throw fail(409, 'This session already belongs to an open chat with another profile setting.')
      return existing
    }
    if (claude_profile && !transcriptExists(session_id, { cwd: agentPath, configDirs: profileDirs(claude_profile) })) {
      throw fail(409, 'That session is unavailable under the selected Claude profile.')
    }
  }
  if (linked_task_id && !db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(String(linked_task_id))) throw fail(400, 'linked task not found')
  const localCopy = local_copy === true || local_copy === 1
  const localCommand = localCopy ? cleanLocalCommand(local_command) : null
  const id = crypto.randomUUID()
  const at = nowIso()
  const t = cleanTitle(title)
  db.prepare(`INSERT INTO conversations (id, agent_path, title, title_chosen, session_id, session_started, mode, linked_task_id, local_copy, local_command, runtime, model, claude_profile, created_at, last_activity_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, agentPath, t, t ? 1 : 0, session_id ? String(session_id) : crypto.randomUUID(), session_id ? 1 : 0, mode, linked_task_id ?? null, localCopy ? 1 : 0, localCommand, rt, chatModel, claude_profile, at, at)
  return getConversation(db, id)
}

export function updateConversation(db, id, patch = {}) {
  const current = getConversation(db, id)
  const sets = []
  const args = []
  if (patch.title !== undefined) {
    const t = cleanTitle(patch.title)
    sets.push('title = ?', 'title_chosen = ?'); args.push(t, t ? 1 : 0)
  }
  if (patch.mode !== undefined) {
    if (!CONVERSATION_MODES.includes(patch.mode)) throw fail(400, `mode must be one of ${CONVERSATION_MODES.join(', ')}`)
    if (patch.mode === 'live' && current.runtime === 'opencode') throw fail(400, 'OpenCode chats run in Turns mode')
    sets.push('mode = ?'); args.push(patch.mode)
  }
  if (patch.linked_task_id !== undefined) {
    const tid = patch.linked_task_id || null
    if (tid && !db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(String(tid))) throw fail(400, 'linked task not found')
    sets.push('linked_task_id = ?'); args.push(tid)
  }
  if (patch.live_terminal_id !== undefined) {
    sets.push('live_terminal_id = ?'); args.push(patch.live_terminal_id || null)
    // A new terminal is a resume: whatever ended before is over.
    if (patch.live_terminal_id) sets.push('live_ended_at = NULL')
  }
  if (patch.live_ended_at !== undefined && !patch.live_terminal_id) { sets.push('live_ended_at = ?'); args.push(patch.live_ended_at || null) }
  // Only ever cleared from outside ("Don't close"); Close sets it by queueing the wrap-up.
  if (patch.closing === false) sets.push('closing = 0')
  // A Live terminal found running a different Claude session than the reserved one (the first
  // launch was quit and Claude restarted by hand): follow it, unless another conversation owns it.
  if (patch.session_id !== undefined && patch.session_id !== current.session_id) {
    const sid = String(patch.session_id || '')
    if (!/^[a-zA-Z0-9-]{8,80}$/.test(sid)) throw fail(400, 'invalid session id')
    const owner = db.prepare('SELECT id FROM conversations WHERE session_id = ? AND id != ?').get(sid, current.id)
    if (owner) throw fail(409, 'That session belongs to another conversation')
    sets.push('session_id = ?'); args.push(sid)
    let history = []
    try { history = JSON.parse(current.previous_session_ids || '[]') } catch {}
    if (!Array.isArray(history)) history = []
    history.push({ session_id: current.session_id, at: nowIso() })
    sets.push('previous_session_ids = ?'); args.push(JSON.stringify(history.slice(-20)))
  }
  if (patch.live_launched_at !== undefined) { sets.push('live_launched_at = ?'); args.push(patch.live_launched_at || null) }
  if (patch.session_started !== undefined) { sets.push('session_started = ?'); args.push(patch.session_started ? 1 : 0) }
  if (patch.auto_title !== undefined && !current.title_chosen) {
    const t = cleanTitle(patch.auto_title)
    if (t && t !== current.title) { sets.push('title = ?'); args.push(t) }
  }
  if (patch.touch) { sets.push('last_activity_at = ?'); args.push(nowIso()) }
  if (!sets.length) return current
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...args, current.id)
  return getConversation(db, current.id)
}

/**
 * A message for a Turns conversation: one queued job, no task. Sending to a closed conversation
 * reopens it. `kind` is 'message' or 'wrap_up' (the Close routine's turn).
 */
// Once Close has run the wrap-up, `closing` stays set until the conversation closes or the human
// says not to (updateConversation closing: false): every later reply is checked for the marker, and
// every later message carries this reminder, hidden from the chat (stripQalatraNotes).
export function withClosingReminder(text) {
  return `${text}\n\n<qalatra-note>The human asked to close this conversation. When nothing is left open, end your reply with the exact line ${READY_TO_CLOSE}.</qalatra-note>`
}

export function queueConversationTurn(db, id, { text, kind = 'message' } = {}) {
  const conv = getConversation(db, id)
  const body = typeof text === 'string' ? text.trim() : ''
  if (!body) throw fail(400, 'message text required')
  if (body.length > MESSAGE_MAX) throw fail(400, `message is ${body.length} characters; the limit is ${MESSAGE_MAX}`)
  profileDir(conv.claude_profile, conv.runtime)
  const jobId = crypto.randomUUID()
  const at = nowIso()
  db.transaction(() => {
    db.prepare(`INSERT INTO agent_jobs (id, task_id, agent_path, prompt, user_message, conversation_id, conversation_kind, claude_profile) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)`)
      .run(jobId, conv.agent_path, body, body, conv.id, kind, conv.claude_profile)
    db.prepare(`UPDATE conversations SET status = 'open', closed_at = NULL, closing = CASE WHEN ? THEN 1 ELSE closing END, last_activity_at = ?,
                  title = CASE WHEN title_chosen = 0 AND title IS NULL THEN ? ELSE title END WHERE id = ?`)
      .run(kind === 'wrap_up' ? 1 : 0, at, titleFromMessage(body), conv.id)
  })()
  return { job_id: jobId, conversation: getConversation(db, conv.id) }
}

/** For Live mode: record activity and the first-message title without queueing a job. */
export function noteLiveMessage(db, id, { text, kind = 'message' } = {}) {
  const conv = getConversation(db, id)
  db.prepare(`UPDATE conversations SET status = 'open', closed_at = NULL, closing = CASE WHEN ? THEN 1 ELSE closing END, last_activity_at = ?, session_started = 1,
                title = CASE WHEN title_chosen = 0 AND title IS NULL THEN ? ELSE title END WHERE id = ?`)
    .run(kind === 'wrap_up' ? 1 : 0, nowIso(), titleFromMessage(text), conv.id)
  return getConversation(db, conv.id)
}

/** Queued (not yet started) turns are dropped; the running one is stopped by the server layer. */
export function cancelQueuedTurns(db, id) {
  const conv = getConversation(db, id)
  const info = db.prepare(`UPDATE agent_jobs SET status = 'cancelled', result = 'Cancelled before it started.', terminated_by = 'user', completed_at = datetime('now')
                           WHERE conversation_id = ? AND status = 'queued'`).run(conv.id)
  return { cancelled: info.changes }
}

export function runningTurnIds(db, id) {
  return db.prepare(`SELECT id FROM agent_jobs WHERE conversation_id = ? AND status = 'running'`).all(String(id)).map(r => r.id)
}

export function closeConversation(db, id) {
  const conv = getConversation(db, id)
  db.prepare(`UPDATE conversations SET status = 'closed', closing = 0, closed_at = ?, live_terminal_id = NULL, live_ended_at = NULL WHERE id = ?`).run(nowIso(), conv.id)
  return getConversation(db, conv.id)
}

export function reopenConversation(db, id) {
  const conv = getConversation(db, id)
  const clash = db.prepare(`SELECT id FROM conversations WHERE session_id = ? AND status = 'open' AND id != ?`).get(conv.session_id, conv.id)
  if (clash) throw fail(409, 'Another open conversation already continues this session')
  db.prepare(`UPDATE conversations SET status = 'open', closed_at = NULL, closing = 0, last_activity_at = ? WHERE id = ?`).run(nowIso(), conv.id)
  return getConversation(db, conv.id)
}

/** "Clear" under Closed: forget closed conversations. Claude's transcripts on disk are untouched. */
export function clearClosedConversations(db, { agent_path }) {
  if (!agent_path) throw fail(400, 'agent_path required')
  const info = db.prepare(`DELETE FROM conversations WHERE agent_path = ? AND status = 'closed'`).run(agent_path)
  return { cleared: info.changes }
}

/**
 * How a queued conversation turn runs: resume the conversation's session once it exists, otherwise
 * create it under the reserved id. `transcriptExists` lets the caller treat a session Claude already
 * wrote (a first turn that died after starting) as started.
 */
export function conversationTurnSession(db, job, { transcriptExists = () => false } = {}) {
  if (!job?.conversation_id) return null
  const conv = db.prepare('SELECT session_id, session_started, agent_path, runtime, claude_profile FROM conversations WHERE id = ?').get(job.conversation_id)
  if (!conv) return { prevSessionId: null, newSessionId: null }
  const prior = db.prepare(`SELECT 1 FROM agent_jobs WHERE conversation_id = ? AND id != ? AND session_id IS NOT NULL LIMIT 1`).get(job.conversation_id, job.id)
  // Not `session_started` alone: a Live terminal sets it on launch, and if Claude never started there
  // (or exited before the first message) no session exists, so --resume would fail with "No
  // conversation found". A turn that ran (codex keeps no Claude transcript) or a transcript counts.
  const started = prior || transcriptExists(conv.session_id, conv.agent_path, conv.runtime ?? 'claude', conv.claude_profile)
  return started ? { prevSessionId: conv.session_id, newSessionId: null } : { prevSessionId: null, newSessionId: conv.session_id }
}

/**
 * A conversation turn finished. Marks the session started, keeps the id the runtime reported (codex
 * picks its own), and closes the conversation when a wrap-up reply says nothing is left open.
 */
export function noteConversationTurnFinished(db, jobId, { status, result, sessionId }) {
  const job = db.prepare('SELECT conversation_id FROM agent_jobs WHERE id = ?').get(jobId)
  if (!job?.conversation_id) return null
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(job.conversation_id)
  if (!conv) return null
  const at = nowIso()
  const sets = ['last_activity_at = ?']
  const args = [at]
  if (sessionId) {
    sets.push('session_started = 1')
    if (sessionId !== conv.session_id && SESSION_RE.test(sessionId)) { sets.push('session_id = ?'); args.push(sessionId) }
  }
  let closed = false
  // While closing, any reply that says nothing is left open closes it, not only the wrap-up's own.
  if (conv.closing && status === 'done' && typeof result === 'string' && result.includes(READY_TO_CLOSE)) {
    sets.push("status = 'closed'", 'closing = 0', 'live_ended_at = NULL', 'closed_at = ?'); args.push(at)
    closed = true
  }
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...args, conv.id)
  return { conversation_id: conv.id, closed }
}

/** The Close routine's message: the agent's own wrap-up prompt plus how to say "done". */
/**
 * Appended to Claude's system prompt on every conversation turn (Turns and Live), so tasks it
 * creates through Qalatra are tied to this conversation and show up under it.
 */
export function conversationSystemNote(conversationId) {
  return `You are in a Qalatra conversation (id ${conversationId}) with the person you are talking to. ` +
    `When you create a task with the Qalatra create_task tool, pass conversation_id: "${conversationId}" ` +
    `so it is listed under this conversation, where the person can open it. ` +
    `For an ordinary question, just ask it in your reply. Use the Qalatra ask_question tool, with the same ` +
    `conversation_id, when you need a decision before you can go on, especially one with clear options: ` +
    `it shows in the chat with answer buttons and in the person's Questions inbox, so they can answer later ` +
    `or from another screen. After asking, end your turn; the answer is sent back into this conversation as ` +
    `a message, so there is no need to wait or poll for it. ` +
    `If the Qalatra tools are not available to you, ask in your reply instead.`
}

/** Tasks created in a conversation, newest first. */
export function listConversationTasks(db, conversationId, { limit = 200 } = {}) {
  return db.prepare(`
    SELECT id, title, status, due_date, context, project, created_at, updated_at
      FROM tasks WHERE conversation_id = ? AND status != 'deleted'
     ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'snoozed' THEN 1 ELSE 2 END, created_at DESC
     LIMIT ?`).all(conversationId, limit)
}

export function wrapUpMessage(prompt) {
  const base = String(prompt || '').trim() || DEFAULT_WRAP_UP
  return `${base}\n\nIf nothing is left open, end your reply with the exact line ${READY_TO_CLOSE} so this conversation can be closed. If something is still open, say what it is and leave that line out.`
}

/**
 * Prefix for an answered question delivered straight into its conversation (the agent asked it
 * with ask_question; this saves it a get_answers round trip).
 */
export function answerDeliveryMessage(question) {
  const a = question.answer ?? {}
  if (question.answer_type === 'message_approval') {
    // Typed into the agent's chat, so it says in words what get_answers' `next` says.
    const head = `Answer to your question “${question.title}” (question ${question.id}): ${a.labels?.[0] ?? '(no answer)'}`
    switch (a.choices?.[0]) {
      case 'send':
      case 'send_edited':
        return `${head}. Send exactly the text between the message_text tags${a.choices[0] === 'send_edited' ? ' (my edit, not your draft)' : ''}, then confirm it went out.\n\n<message_text>\n${a.message_text ?? ''}\n</message_text>`
      case 'revise':
        return `${head}. Send nothing yet. Rewrite the draft as asked, then call ask_question again with replaces="${question.id}" and the new draft.\n\nWhat to change: ${a.text ?? ''}`
      case 'dont_send':
        return `${head}. Do not send it.`
      default:
        return head
    }
  }
  const parts = []
  if (a.labels?.length) parts.push(a.labels.join(', '))
  if (a.text) parts.push(a.text)
  const head = `Answer to your question “${question.title}” (question ${question.id}): ${parts.join(' — ') || '(no text)'}`
  const delegate = delegateBy(question)
  if (delegate) return `${head}\n\nAnswered by ${delegate} (answered_by: ${question.answered_by}). ${a.delegate_reason ?? ''}`
  if (a.revised_by === 'human' && question.answered_by === 'human') {
    return `${head}\n\nThis replaces the earlier delegate decision (answered_by: human, revised_by: human).`
  }
  const by = relayedBy(question)
  return by && a.relayed_from ? `${head}\n\nRelayed by ${by} for the human, who said: “${a.relayed_from}”` : head
}
