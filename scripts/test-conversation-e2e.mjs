#!/usr/bin/env node
// End to end: a Turns conversation through a real Qalatra Server (job runner included) with a fake
// `claude` that behaves like the real CLI where it matters — `--session-id` creates a session and
// refuses one that exists, `--resume` needs one that exists, every turn is appended to
// $HOME/.claude/projects/<encoded cwd>/<session>.jsonl, and stream-json goes to stdout.
//
// Covers: first turn creates the reserved session, later turns resume it, the chat comes from the
// transcript, a turn never becomes a task, Close runs the wrap-up and closes on the marker, and an
// answered question from the conversation is delivered back into it as a turn.
//
// Run: node scripts/test-conversation-e2e.mjs

import { spawn, spawnSync } from 'child_process'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'
import { askQuestion, resolveQuestionAsker } from '../server/questions.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// The Node that runs the fake agents, as an absolute path. Never a bare `node`: the test gives the
// server a temporary HOME, and a version-manager shim (asdf, nodenv…) looks for its version file
// under HOME, so the shim refuses to run ("No version is set for command node") and every turn
// fails. Under Electron (ELECTRON_RUN_AS_NODE, how this repo's native modules run on a Mac)
// execPath is Electron, so ask the real `node` once, with the real HOME, where it is.
const NODE = process.versions.electron
  ? (spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout?.trim() || 'node')
  : process.execPath

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
    srv.on('error', reject)
  })
}

const FAKE_CLAUDE = `
const fs = require('fs'), path = require('path'), os = require('os')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify(args) + '\\n')
const val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null }
const sid = val('--resume') || val('--session-id') || require('crypto').randomUUID()
const prompt = val('-p') || ''
const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'))
const file = path.join(dir, sid + '.jsonl')
if (val('--session-id') && fs.existsSync(file)) { console.error('Session ID ' + sid + ' is already in use.'); process.exit(1) }
if (val('--resume') && !fs.existsSync(file)) { console.error('No conversation found with session ID: ' + sid); process.exit(1) }
fs.mkdirSync(dir, { recursive: true })
const wrap = prompt.includes('If nothing is left open')
const reply = wrap ? 'All committed and pushed.\\n[[ready-to-close]]' : 'echo: ' + prompt
const now = new Date().toISOString()
const lines = [
  { type: 'user', timestamp: now, sessionId: sid, message: { role: 'user', content: prompt } },
  { type: 'assistant', timestamp: now, sessionId: sid, message: { id: 'm' + Date.now(), content: [{ type: 'tool_use', id: 't' + Date.now(), name: 'Read', input: { file_path: '/x/notes.md' } }], stop_reason: 'tool_use' } },
  { type: 'assistant', timestamp: now, sessionId: sid, message: { id: 'r' + Date.now(), content: [{ type: 'text', text: reply }], stop_reason: 'end_turn' } },
]
fs.appendFileSync(file, lines.map(l => JSON.stringify(l)).join('\\n') + '\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: reply, session_id: sid }))
`

// A stand-in for the interactive Claude TUI: the trailing positional argument is the first prompt,
// then every line typed into the terminal is a turn.
const FAKE_TUI = `
const fs = require('fs'), path = require('path'), os = require('os'), readline = require('readline')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify(['tui', ...args]) + '\\n')
const val = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null }
// Started by hand with no session flag, like a plain \`claude\`: a fresh session of its own.
const sid = val('--resume') || val('--session-id') || require('crypto').randomUUID()
const flagged = new Set(['--resume', '--session-id', '--append-system-prompt', '--settings'])
const positional = args.filter((a, i) => !a.startsWith('--') && !flagged.has(args[i - 1]))
const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'))
const file = path.join(dir, sid + '.jsonl')
fs.mkdirSync(dir, { recursive: true })
// Like Claude Code: a record per interactive process, with its session and whether it is busy.
const sessions = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions')
fs.mkdirSync(sessions, { recursive: true })
const record = status => fs.writeFileSync(path.join(sessions, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: process.cwd(), status }))
record('idle')
// Like Claude Code: bypass mode stops on a one-time confirmation unless the setting skips it, and
// nothing is recorded until it is accepted.
const settings = (() => { try { return JSON.parse(val('--settings') || '{}') } catch { return {} } })()
let gated = args.includes('--dangerously-skip-permissions') && !settings.skipDangerousModePermissionPrompt
if (gated) console.log('WARNING: Claude Code running in Bypass Permissions mode. 1. No, exit  2. Yes, I accept')
const turn = (prompt, reply) => {
  const now = new Date().toISOString()
  fs.appendFileSync(file, [
    { type: 'user', timestamp: now, message: { role: 'user', content: prompt } },
    { type: 'assistant', timestamp: now, message: { id: 'a' + Date.now(), content: [{ type: 'text', text: reply }], stop_reason: 'end_turn' } },
  ].map(l => JSON.stringify(l)).join('\\n') + '\\n')
}
if (positional.length && !gated) turn(positional[positional.length - 1], 'echo: ' + positional[positional.length - 1])
readline.createInterface({ input: process.stdin }).on('line', line => {
  const text = line.replace(/\\x1b\\[20[01]~/g, '').trim()
  if (gated) { if (text === '2') gated = false; return }
  if (text) turn(text, 'live: ' + text)
})
setInterval(() => {}, 1 << 30)
`

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-conv-e2e-'))
  const home = path.join(tmp, 'home')
  const dataDir = path.join(tmp, 'data')
  const agentPath = path.join(tmp, 'agents', 'helper')
  const argsLog = path.join(tmp, 'args.log')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(agentPath, { recursive: true })
  const fake = path.join(tmp, 'fake-claude.cjs')
  fs.writeFileSync(fake, FAKE_CLAUDE)
  // runtime: claude so Qalatra drives it in prompt mode (it appends -p, --resume, --session-id).
  fs.writeFileSync(path.join(agentPath, 'agent.config'), JSON.stringify({ name: 'Helper', command: [NODE, fake], runtime: 'claude' }))
  fs.writeFileSync(argsLog, '')

  const tmuxDir = fs.mkdtempSync('/tmp/qalatra-e2e-tmux-') // short: tmux socket paths are length-limited
  // tmux obeys $TMUX ahead of TMUX_TMPDIR. Run from inside a tmux pane (a Qalatra terminal), every
  // tmux call here, `kill-server` included, would hit the user's own tmux server and kill their
  // terminals. Never pass it on.
  const baseEnv = { ...process.env }
  delete baseEnv.TMUX
  delete baseEnv.TMUX_PANE
  const apiPort = await freePort()
  const mcpPort = await freePort()
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...baseEnv,
      HOME: home,
      // A tmux server of its own: a terminal started on the user's running tmux server gets that
      // server's environment (real HOME, none of the FAKE_* settings), not this test server's.
      TMUX_TMPDIR: tmuxDir,
      CLAUDE_CONFIG_DIR: '',
      FAKE_ARGS_LOG: argsLog,
      NODE_ENV: 'test',
      QALATRA_DATA_DIR: dataDir,
      QALATRA_API_HOST: '127.0.0.1',
      QALATRA_API_PORT: String(apiPort),
      QALATRA_MCP_HOST: '127.0.0.1',
      QALATRA_MCP_PORT: String(mcpPort),
      QALATRA_START_MCP: '0',
      QALATRA_START_WORKERS: '1',
      QALATRA_BACKUP_ON_SHUTDOWN: '0',
      QALATRA_BOOTSTRAP_TOKEN_FILE: '1',
    },
  })
  let output = ''
  child.stdout.on('data', c => { output += c })
  child.stderr.on('data', c => { output += c })

  const base = `http://127.0.0.1:${apiPort}`
  let token = null
  let liveId = null
  const api = async (p, init = {}) => {
    const res = await fetch(`${base}/api/v1${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${p} → ${res.status} ${JSON.stringify(data)}`)
    return data
  }
  const waitFor = async (what, fn, ms = 30000) => {
    const until = Date.now() + ms
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
      await new Promise(r => setTimeout(r, 300))
    }
  }
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }

  try {
    await waitFor('server', async () => { try { return (await fetch(`${base}/health`)).ok } catch { return false } })
    token = fs.readFileSync(path.join(dataDir, 'admin-token.txt'), 'utf8').trim()

    // A folder that no longer exists is refused up front, not failed on the first turn.
    const gone = await fetch(`${base}/api/v1/conversations`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_path: path.join(tmp, 'agents', 'gone'), message: 'hi' }) })
    const goneBody = await gone.json()
    check(gone.status === 400 && /no longer exists/.test(goneBody.error ?? JSON.stringify(goneBody)), `missing folder refused: ${gone.status} ${JSON.stringify(goneBody)}`)

    // Start with a first message: one queued turn, no task.
    const { conversation: c } = await api('/conversations', { method: 'POST', body: JSON.stringify({ agent_path: agentPath, message: 'Plan my week' }) })
    check(c.title === 'Plan my week', `title from first message, got ${c.title}`)
    const turn1 = await waitFor('first turn', async () => {
      const { chat } = await api(`/conversations/${c.id}/transcript`)
      return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'echo: Plan my week') && chat.conversation.state === 'paused' ? chat : null
    })
    check(turn1.transcript.items.map(i => i.kind).join(',') === 'user,tools,assistant', `chat items: ${turn1.transcript.items.map(i => i.kind)}`)
    check(turn1.conversation.session_started, 'session marked started')
    const tasks = await api('/tasks?view=all').catch(() => null)
    if (tasks?.tasks) check(!tasks.tasks.length, 'a conversation turn must not create a task')

    // Second turn resumes the same session.
    await api(`/conversations/${c.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'And next week?' }) })
    await waitFor('second turn', async () => {
      const { chat } = await api(`/conversations/${c.id}/transcript`)
      return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'echo: And next week?') && chat.conversation.state === 'paused'
    })
    const calls = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    check(calls[0].includes('--session-id') && calls[0][calls[0].indexOf('--session-id') + 1] === c.session_id, `first turn creates the reserved session: ${calls[0]}`)
    check(calls[1].includes('--resume') && calls[1][calls[1].indexOf('--resume') + 1] === c.session_id, `second turn resumes it: ${calls[1]}`)
    check(calls[1][calls[1].indexOf('-p') + 1] === 'And next week?', 'resumed turn sends only the new message')

    // Paging: after= returns only the tail.
    const { chat: tail } = await api(`/conversations/${c.id}/transcript?after=4`)
    check(tail.transcript.items.every(i => i.index >= 4), 'after= pages from that index')

    // Close: the wrap-up turn replies with the marker, so the conversation closes itself.
    await api(`/conversations/${c.id}/close`, { method: 'POST', body: '{}' })
    await waitFor('wrap-up close', async () => (await api(`/conversations/${c.id}`)).conversation.state === 'closed')
    const lastCall = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).pop()
    check(lastCall[lastCall.indexOf('-p') + 1].includes('[[ready-to-close]]'), 'wrap-up prompt tells the agent how to say done')
    check((await api(`/conversations?agent_path=${encodeURIComponent(agentPath)}`)).conversations.length === 0, 'closed leaves the open list')

    // Sending again reopens it.
    await api(`/conversations/${c.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'One more thing' }) })
    await waitFor('reopened turn', async () => {
      const { chat } = await api(`/conversations/${c.id}/transcript`)
      return chat.conversation.status === 'open' && chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'echo: One more thing') && chat.conversation.state === 'paused'
    })

    // A question asked from this conversation's session (agents ask over MCP; write it the same way
    // the MCP tool does): it makes the conversation wait on you, and answering it sends the answer in.
    const db = new Database(path.join(dataDir, 'tasks.db'))
    let question
    try {
      question = askQuestion(db, {
        asker: resolveQuestionAsker(db, { agent: agentPath, session_id: c.session_id }),
        title: 'Which day for the review?', answer_type: 'free_text',
      })
    } finally { db.close() }
    await waitFor('needs you', async () => (await api(`/conversations/${c.id}`)).conversation.state === 'needs_you')
    const { question: answered } = await api(`/questions/${question.id}/answer`, { method: 'POST', body: JSON.stringify({ text: 'Thursday' }) })
    check(answered.delivered_at, 'delivered straight into the conversation')
    await waitFor('answer turn', async () => {
      const { chat } = await api(`/conversations/${c.id}/transcript`)
      return chat.transcript.items.some(i => i.kind === 'assistant' && i.text.includes('Answer to your question “Which day for the review?”') && i.text.includes('Thursday'))
    })

    // A task the agent creates over MCP with this conversation's id is listed under it; an unknown
    // id is ignored rather than failing the task.
    process.env.TASKOS_DB_DIR = dataDir
    const { handlers: taskTools } = await import('../mcp/tools/tasks.js')
    taskTools.create_task({ title: 'Book the review', conversation_id: c.id })
    taskTools.create_task({ title: 'Unlinked', conversation_id: 'not-a-conversation' })
    const { tasks: convTasks } = await api(`/conversations/${c.id}/tasks`)
    check(convTasks.length === 1 && convTasks[0].title === 'Book the review', `conversation tasks: ${JSON.stringify(convTasks)}`)
    check((await api(`/conversations/${c.id}`)).conversation.open_task_count === 1, 'open task count on the conversation')

    // A chat on another server (a laptop copy) whose agent's MCP points here: the task keeps the
    // chat's id and is listed under it here, though this server has no such conversation.
    const elsewhere = '0f0e0d0c-0b0a-4908-8706-050403020100'
    taskTools.create_task({ title: 'From the laptop chat', conversation_id: elsewhere })
    const { tasks: foreignTasks } = await api(`/conversations/${elsewhere}/tasks`)
    check(foreignTasks.length === 1 && foreignTasks[0].title === 'From the laptop chat', `foreign conversation tasks: ${JSON.stringify(foreignTasks)}`)
    const { questions: foreignQs } = await api(`/conversations/${elsewhere}/questions?session_id=11111111-2222-4333-8444-555555555555`)
    check(Array.isArray(foreignQs) && foreignQs.length === 0, 'foreign conversation questions list (empty)')
    const status = async (p, body) => (await fetch(`${base}/api/v1${p}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status
    check(await status(`/conversations/${c.id}/deliver-answer`, {}) === 400, 'deliver-answer needs an answered question')
    check(await status(`/conversations/${elsewhere}/deliver-answer`, { question: { id: 'q1', title: 'T', status: 'answered', answer: { labels: ['Yes'] } } }) === 404,
      'deliver-answer into a chat this server lacks is 404')

    check(await status('/questions/no-such-question/delivered', {}) === 404, 'delivered needs an existing question')

    // Folder check for pairing a server's agents with their copies on this machine.
    const { folders } = await api('/agent-directory/folders', { method: 'POST', body: JSON.stringify({ paths: [agentPath, path.join(agentPath, 'no-such'), 'relative/path'] }) })
    check(folders[0].exists && folders[0].resolved === path.resolve(agentPath) && !folders[1].exists && !folders[2].exists && folders[2].resolved === null,
      `folder check: ${JSON.stringify(folders)}`)
    const turnArgs = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(a => a[0] !== 'tui')
    check(turnArgs[turnArgs.indexOf('--append-system-prompt') + 1]?.includes(c.id), 'turns tell Claude which conversation it is in')

    // Attach: the raw upload lands in the agent's folder on this server, out of git.
    fs.mkdirSync(path.join(agentPath, '.git', 'info'), { recursive: true })
    const up = await fetch(`${base}/api/v1/conversations/${c.id}/files?name=${encodeURIComponent('../notes v2.txt')}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' }, body: 'hello file',
    })
    const upBody = await up.json()
    check(up.ok, `upload: ${up.status} ${JSON.stringify(upBody)}`)
    check(upBody.file.path === path.join(agentPath, '.qalatra', 'attachments', c.id, 'notes v2.txt'), `saved inside the folder, name sanitised: ${upBody.file.path}`)
    check(fs.readFileSync(upBody.file.path, 'utf8') === 'hello file', 'file content')
    check(fs.readFileSync(path.join(agentPath, '.git', 'info', 'exclude'), 'utf8').includes('.qalatra/attachments/'), 'kept out of git')
    const again = await (await fetch(`${base}/api/v1/conversations/${c.id}/files?name=notes%20v2.txt`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: 'second' })).json()
    check(again.file.path !== upBody.file.path, 'same name does not overwrite')
    const empty = await fetch(`${base}/api/v1/conversations/${c.id}/files?name=x`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '' })
    check(empty.status === 400, `empty upload refused: ${empty.status}`)

    // Folder sessions: the session shows up as already attached.
    const { sessions } = await api(`/conversations/sessions?agent_path=${encodeURIComponent(agentPath)}`)
    check(sessions.length === 1 && sessions[0].conversation_id === c.id, `folder sessions: ${JSON.stringify(sessions)}`)

    // Named profiles are server-local. Neither a client path nor an unrelated hidden folder
    // is a profile. Both chats use the same working folder, with separate transcript roots.
    const work = '.claude-work'
    const team = '.claude-Team Two'
    for (const profile of [work, team, '.claude-tools']) fs.mkdirSync(path.join(home, profile))
    for (const profile of [work, team]) fs.writeFileSync(path.join(home, profile, '.claude.json'), '{}')
    const profiles = (await api('/conversations/runtimes')).agents.find(a => a.id === 'claude').profiles
    check(profiles.includes(work) && profiles.includes(team) && !profiles.includes('.claude-tools'), 'only profile folders are offered')
    const launch = { agent_path: agentPath, claude_profile: work }
    check(await status('/conversations', { ...launch, claude_profile: '../other' }) === 400, 'no client paths')
    check(await status('/conversations', { ...launch, runtime: 'codex' }) === 400, 'no Claude profile on Codex')
    check(await status('/conversations', { ...launch, session_id: c.session_id }) === 409, 'reject mismatched session')
    const post = (p, data) => api(p, { method: 'POST', body: JSON.stringify(data) })
    const { conversation: named } = await post('/conversations', {
      ...launch, local_copy: true, local_command: `CLAUDE_CONFIG_DIR=~/.claude-other ${NODE} ${fake}`, message: 'Named account',
    })
    check(named.claude_profile === work, 'conversation retains chosen profile')
    const transcriptIn = (profile, folder, session) => path.join(home, profile, 'projects', fs.realpathSync(folder).replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl')
    const namedFile = transcriptIn(work, agentPath, named.session_id)
    await waitFor('named profile first message', () => fs.existsSync(namedFile))
    await post(`/conversations/${named.id}/messages`, { text: 'Still here' })
    await waitFor('named profile follow-up', async () => {
      const { chat } = await api(`/conversations/${named.id}/transcript`)
      return chat.transcript.items.some(i => i.text === 'echo: Still here') && chat.conversation.state === 'paused'
    })
    const scoped = await api(`/conversations/sessions?agent_path=${encodeURIComponent(agentPath)}&claude_profile=${work}`)
    check(scoped.sessions.length === 1 && scoped.sessions[0].session_id === named.session_id, 'continue list is profile-specific')
    check(!fs.existsSync(transcriptIn('.claude', agentPath, named.session_id)), 'no copy in default profile')

    // Switch a real task between two accounts. The second account starts its own session,
    // switching back finds the first session, and a missing account cannot fall back.
    const { task } = await post('/tasks', { title: 'Review', context: 'personal', ...launch })
    const taskPath = `/tasks/${task.id}`
    const pick = profile => api(taskPath, { method: 'PATCH', body: JSON.stringify({ claude_profile: profile }) })
    const runTask = async profile => {
      const { job } = await post(`${taskPath}/agent-jobs`, { userMessage: 'Review' })
      // The conversation wakes the worker immediately, without waiting for the periodic pass.
      await post(`/conversations/${named.id}/messages`, { text: 'Next' })
      const row = await waitFor('profile task job', async () => {
        const j = (await api(`${taskPath}/agent-jobs`)).jobs.find(j => j.id === job.id)
        return !['queued', 'running'].includes(j?.status) ? j : null
      }, 45_000)
      check(row.status === 'done' && row.claude_profile === profile, `task failed: ${row.result}`)
      check(fs.existsSync(transcriptIn(profile, agentPath, row.session_id)), 'task launched under correct profile')
      return row.session_id
    }
    const first = await runTask(work)
    await pick(team)
    check((await runTask(team)) !== first, 'profile switch starts a separate session')
    await pick(work)
    check((await runTask(work)) === first, 'switching back resumes the original session')
    fs.renameSync(path.join(home, work), path.join(home, 'removed'))
    check(await status(`${taskPath}/agent-jobs`, {}) === 409, 'missing task profile refused')
    check(await status('/conversations', launch) === 409, 'missing chat profile refused')
    fs.renameSync(path.join(home, 'removed'), path.join(home, work))

    // ── Live mode: a Claude TUI in tmux ──
    const hasTmux = (await import('child_process')).spawnSync('tmux', ['-V']).status === 0
    if (!hasTmux) {
      console.log('(tmux not installed: Live mode skipped)')
    } else {
      // Terminals only start inside allowed roots; ~/workspaces is one.
      const livePath = path.join(home, 'workspaces', 'live-helper')
      fs.mkdirSync(livePath, { recursive: true })
      const tui = path.join(tmp, 'fake-tui.cjs')
      fs.writeFileSync(tui, FAKE_TUI)
      fs.writeFileSync(path.join(livePath, 'agent.config'), JSON.stringify({ name: 'Live', command: [NODE, tui], runtime: 'claude' }))
      const { conversation: live } = await api('/conversations', { method: 'POST', body: JSON.stringify({ agent_path: livePath, mode: 'live', claude_profile: team, message: 'hello live' }) })
      liveId = live.id
      check(live.live_running, 'a Live conversation starts its terminal with the first message')
      await waitFor('live first prompt', async () => {
        const { chat } = await api(`/conversations/${live.id}/transcript`)
        return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'echo: hello live')
      })
      check(fs.existsSync(transcriptIn(team, livePath, live.session_id)), 'live session in selected profile')
      check((await api(`/conversations/${live.id}`)).conversation.state === 'live', 'idle Live conversation shows as live')
      await api(`/conversations/${live.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'second message' }) })
      await waitFor('typed message', async () => {
        const { chat } = await api(`/conversations/${live.id}/transcript`)
        return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'live: second message')
      })
      const paused = (await api(`/conversations/${live.id}/pause`, { method: 'POST', body: '{}' })).conversation
      check(!paused.live_running && paused.state === 'paused', `pause stops the terminal: ${paused.state}`)
      // The next message starts it again, resuming the session.
      await api(`/conversations/${live.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'back again' }) })
      await waitFor('restarted live', async () => {
        const { chat } = await api(`/conversations/${live.id}/transcript`)
        return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'echo: back again')
      })
      const tuiCalls = fs.readFileSync(argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(a => a[0] === 'tui')
      check(tuiCalls[0].includes('--session-id') && tuiCalls[1].includes('--resume'), `live starts then resumes: ${JSON.stringify(tuiCalls)}`)
      await api(`/conversations/${live.id}/pause`, { method: 'POST', body: '{}' })
      liveId = null

      // Bypass mode: the TUI's one-time confirmation is skipped, so the first message gets through.
      const bypassPath = path.join(home, 'workspaces', 'live-bypass')
      fs.mkdirSync(bypassPath, { recursive: true })
      fs.writeFileSync(path.join(bypassPath, 'agent.config'), JSON.stringify({ name: 'Bypass', command: [NODE, tui, '--dangerously-skip-permissions'], runtime: 'claude' }))
      const { conversation: bypass } = await api('/conversations', { method: 'POST', body: JSON.stringify({ agent_path: bypassPath, mode: 'live', message: 'past the gate' }) })
      liveId = bypass.id
      await waitFor('bypass first prompt', async () => {
        const { chat } = await api(`/conversations/${bypass.id}/transcript`)
        return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'echo: past the gate')
      })
      await api(`/conversations/${bypass.id}/pause`, { method: 'POST', body: '{}' })

      // A terminal stuck at a prompt (here: the command brings its own --settings, so the gate
      // shows): the chat shows the message as sent and the terminal's screen, not "no messages".
      const gatePath = path.join(home, 'workspaces', 'live-gate')
      fs.mkdirSync(gatePath, { recursive: true })
      fs.writeFileSync(path.join(gatePath, 'agent.config'), JSON.stringify({ name: 'Gate', command: [NODE, tui, '--dangerously-skip-permissions', '--settings', '{}'], runtime: 'claude' }))
      const { conversation: gate } = await api('/conversations', { method: 'POST', body: JSON.stringify({ agent_path: gatePath, mode: 'live', message: 'stuck behind a prompt' }) })
      liveId = gate.id
      const early = (await api(`/conversations/${gate.id}/transcript`)).chat
      check(early.pending.some(p => p.status === 'sent' && p.text === 'stuck behind a prompt'), `sent message shows at once: ${JSON.stringify(early.pending)}`)
      check(!early.live_screen, 'no screen while Claude is still starting')
      const stuck = await waitFor('terminal screen', async () => {
        const { chat } = await api(`/conversations/${gate.id}/transcript`)
        return chat.live_screen ? chat : null
      }, 15_000)
      check(stuck.live_screen.reason === 'not_started' && stuck.live_screen.text.includes('Bypass Permissions mode'), `screen shown: ${JSON.stringify(stuck.live_screen)}`)

      // Claude quit and started again by hand in the same terminal, on a session of its own: the
      // chat follows the session that is really running.
      const reserved = gate.session_id
      const term = (await api(`/conversations/${gate.id}`)).conversation.live_terminal_id
      const tmuxName = `qalatra_${term.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 48)}`
      const tmux = (cmd, args) => spawnSync(cmd, args, { env: { ...baseEnv, TMUX_TMPDIR: tmuxDir } })
      tmux('tmux', ['send-keys', '-t', tmuxName, 'C-c'])
      await new Promise(r => setTimeout(r, 500))
      tmux('tmux', ['send-keys', '-t', tmuxName, `${NODE} ${tui}`, 'C-m'])
      const followed = await waitFor('followed relaunch', async () => {
        const { conversation } = await api(`/conversations/${gate.id}/transcript`).then(r => r.chat)
        return conversation.session_id !== reserved ? conversation : null
      }, 15_000)
      await api(`/conversations/${gate.id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'after relaunch' }) })
      const after = await waitFor('relaunched chat', async () => {
        const { chat } = await api(`/conversations/${gate.id}/transcript`)
        return chat.transcript.items.some(i => i.kind === 'assistant' && i.text === 'live: after relaunch') ? chat : null
      })
      check(after.transcript.session_id === followed.session_id && !after.live_screen, `chat reads the relaunched session: ${after.transcript.session_id}`)
      check(!after.pending.some(p => p.status === 'sent'), 'sent message clears once recorded')
      await api(`/conversations/${gate.id}/pause`, { method: 'POST', body: '{}' })
      liveId = null
    }

    console.log('test-conversation-e2e: ok')
  } catch (err) {
    console.error(output.split('\n').slice(-40).join('\n'))
    throw err
  } finally {
    if (liveId) await api(`/conversations/${liveId}/pause`, { method: 'POST', body: '{}' }).catch(() => {})
    child.kill('SIGTERM')
    await new Promise(r => setTimeout(r, 300))
    fs.rmSync(tmp, { recursive: true, force: true })
    spawnSync('tmux', ['kill-server'], { env: { ...baseEnv, TMUX_TMPDIR: tmuxDir }, stdio: 'ignore' })
    fs.rmSync(tmuxDir, { recursive: true, force: true })
  }
}

main().catch(err => { console.error(err); process.exit(1) })
