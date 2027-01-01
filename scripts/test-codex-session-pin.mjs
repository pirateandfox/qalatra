// A Live Codex chat keeps its own Codex session (server/codex-transcripts.js codexSessionForConversation,
// server/conversation-service.js ensureCodexSession). Codex can't be handed a session id, so the chat
// finds its session among the folder's rollouts. Subagent rollouts (same folder, inherited note) and
// other chats' rollouts must never be taken for it, a pinned session must not drift to a newer one,
// and a chat whose stored id went wrong is resumed on its real session after the terminal dies.
// Fake rollouts under a temp CODEX_HOME, real conversation rows (in-memory SQLite), a fake terminal
// manager.
//
// Run: node scripts/test-codex-session-pin.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pin-'))
process.env.CODEX_HOME = path.join(tmp, 'codex-home')
const agent = path.join(tmp, 'agent'); fs.mkdirSync(agent)

const conversations = await import('../server/conversations.js')
const codex = await import('../server/codex-transcripts.js')
const { createConversationService } = await import('../server/conversation-service.js')

const db = new Database(':memory:')
db.exec(`
  CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT DEFAULT 'active', due_date TEXT, context TEXT, project TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT, conversation_id TEXT);
  CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, task_id TEXT, agent_path TEXT NOT NULL, prompt TEXT NOT NULL, user_message TEXT,
    status TEXT NOT NULL DEFAULT 'queued', result TEXT, session_id TEXT, terminated_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, completed_at TEXT);
  CREATE TABLE questions (id TEXT PRIMARY KEY, status TEXT, conversation_id TEXT, session_id TEXT, discussion_conversation_id TEXT,
    addressed_to TEXT, returned_at TEXT, requires_human INTEGER, answer_type TEXT);
`)
conversations.ensureConversationSchema(db)

const chatA = conversations.createConversation(db, { agent_path: agent, mode: 'live', runtime: 'codex' })
const chatB = conversations.createConversation(db, { agent_path: agent, mode: 'live', runtime: 'codex' })
const chatC = conversations.createConversation(db, { agent_path: agent, mode: 'live', runtime: 'codex' })

// ── Fake rollouts, written in order (each later one newer) ──
const now = new Date()
const dayDir = path.join(process.env.CODEX_HOME, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'))
fs.mkdirSync(dayDir, { recursive: true })
let clock = Date.now() - 60 * 60 * 1000
const note = convId => `<qalatra-note>You are in a Qalatra conversation (id ${convId}) with the person you are talking to.</qalatra-note>`
function rollout(id, { convId = null, parent = null, cwd = agent, text = 'hello' } = {}) {
  clock += 60_000
  const at = new Date(clock).toISOString()
  const meta = {
    session_id: parent ?? id, id, timestamp: at, cwd, originator: 'codex-tui', source: 'cli', thread_source: 'user',
    ...(parent ? {
      forked_from_id: parent, parent_thread_id: parent, thread_source: 'subagent',
      source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: '/root/helper' } } },
    } : {}),
  }
  const lines = [
    { timestamp: at, type: 'session_meta', payload: meta },
    // Codex injects instructions before the first message; the note comes after them.
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'x'.repeat(300_000) }] } },
    { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: convId ? `${text}\n\n${note(convId)}` : text } },
    { timestamp: at, type: 'event_msg', payload: { type: 'agent_message', message: `re: ${text}` } },
  ]
  const file = path.join(dayDir, `rollout-x-${id}.jsonl`)
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  fs.utimesSync(file, new Date(clock), new Date(clock))
  return file
}
const MAIN_A = '0199eee1-0000-7000-8000-000000000001'
const MAIN_B = '0199eee2-0000-7000-8000-000000000002'
const SUB_B = '0199eee3-0000-7000-8000-000000000003'
const SUB_A1 = '0199eee4-0000-7000-8000-000000000004'
const SUB_A2 = '0199eee5-0000-7000-8000-000000000005'
const PLAIN = '01a2730a-0000-7000-8000-000000000001'
const LONE = '01a2730b-0000-7000-8000-000000000002'
const LONE_SUB = '01a2730c-0000-7000-8000-000000000003'

const launchedA = clock
rollout(MAIN_A, { convId: chatA.id, text: 'first message of A' })
rollout(MAIN_B, { convId: chatB.id, text: 'first message of B' })
rollout(SUB_B, { convId: chatB.id, parent: MAIN_B })
rollout(SUB_A1, { convId: chatA.id, parent: MAIN_A })
rollout(SUB_A2, { convId: chatA.id, parent: MAIN_A })
rollout(LONE, { text: 'someone’s plain codex' })
rollout(LONE_SUB, { parent: LONE })
const beforePlain = clock
rollout(PLAIN, { text: 'typed straight into the TUI' })

const find = (conv, current, since) => codex.codexSessionForConversation({ conversationId: conv.id, cwd: agent, current, since })

// ── 1. Subagents are never the chat's session ──
assert.equal(find(chatA, chatA.session_id, launchedA), MAIN_A, 'the newer subagent sessions carrying A’s note are not A’s session')
assert.equal(codex.isTopLevelCodexSession({ id: SUB_A1, session_id: MAIN_A, source: { subagent: {} } }), false)
assert.equal(codex.rolloutConversationId(path.join(dayDir, `rollout-x-${MAIN_A}.jsonl`)), chatA.id, 'the note is found past the injected instructions')

// ── 2. Two chats in one folder each get their own, whichever asks first ──
assert.equal(find(chatB, chatB.session_id, launchedA), MAIN_B)
assert.equal(find(chatA, chatA.session_id, launchedA), MAIN_A)

// ── 3. A pinned session stays put; a newer session without the note doesn't replace it ──
assert.equal(find(chatA, MAIN_A, beforePlain), MAIN_A)
// A chat with no note anywhere (its terminal was opened before any message) follows the newest
// plain top-level session, never another chat's or a subagent's.
assert.equal(find(chatC, chatC.session_id, beforePlain), PLAIN)
assert.equal(find(chatC, chatC.session_id, launchedA), PLAIN)

// ── 4. The resume picker leaves subagents out and says whose each session is ──
const listed = codex.listCodexFolderSessions(agent, { limit: 50 })
assert.deepEqual(listed.map(s => s.session_id).sort(), [MAIN_A, MAIN_B, LONE, PLAIN].sort())
assert.equal(listed.find(s => s.session_id === MAIN_A).note_conversation_id, chatA.id)
assert.equal(listed.find(s => s.session_id === PLAIN).note_conversation_id, null)

// ── 5–6. After a crash, a chat holding a subagent's id resumes its real session ──
const DB = {
  getConversationDb: id => conversations.getConversation(db, id),
  updateConversationDb: (id, body) => conversations.updateConversation(db, id, body ?? {}),
  noteLiveMessageDb: (id, body) => conversations.noteLiveMessage(db, id, body ?? {}),
  closeConversationDb: id => conversations.closeConversation(db, id),
  listConversationsDb: opts => conversations.listConversations(db, opts ?? {}),
  listAgentJobsForConversationDb: () => [],
  pauseConversationDb: id => ({ cancelled: conversations.cancelQueuedTurns(db, id).cancelled, running: conversations.runningTurnIds(db, id) }),
}
const dbCall = async (name, ...args) => {
  if (!DB[name]) throw new Error(`unexpected dbCall ${name}`)
  return DB[name](...args)
}
const running = new Set()
const started = []
let nextTerm = 0
const terminalManager = {
  status: () => ({ ok: true }),
  isRunning: id => running.has(id),
  createSession: ({ command }) => { const id = `term-${++nextTerm}`; running.add(id); started.push(command); return { id } },
  killSession: id => { running.delete(id) },
  sendText: () => {},
}
const svc = createConversationService({ dbCall, loadSettings: () => ({}), terminalManager })

// The bug: the stored id drifted to the newest subagent.
db.prepare('UPDATE conversations SET session_id = ?, session_started = 1 WHERE id = ?').run(SUB_A2, chatA.id)
await svc.openTerminal(chatA.id)
assert.match(started.at(-1), new RegExp(` resume '${MAIN_A}'`), 'Resume runs codex resume <the chat’s main session>')
assert.ok(!started.at(-1).includes(SUB_A2))
const rowA = conversations.getConversation(db, chatA.id)
assert.equal(rowA.session_id, MAIN_A, 'the stored id is repaired')
assert.deepEqual(JSON.parse(rowA.previous_session_ids).map(h => h.session_id), [SUB_A2], 'and the wrong one is kept in the history')
assert.ok(rowA.live_launched_at, 'the launch time is stored')

// The terminal dies without a pause (kill -9, reboot): the ended chat offers the picker, A's marked.
running.delete(rowA.live_terminal_id)
await svc.sweep()
const t = await svc.transcript(chatA.id)
assert.equal(t.conversation.state, 'ended')
assert.ok(t.live_resume?.length, 'the ended chat offers sessions to resume')
assert.deepEqual(t.live_resume.filter(s => s.this_chat).map(s => s.session_id), [MAIN_A])
assert.ok(!t.live_resume.some(s => [SUB_A1, SUB_A2, SUB_B].includes(s.session_id)), 'no subagents in the picker')

// Sending a message resumes the same session (no new one).
await svc.send(chatA.id, 'what was my first message?')
assert.match(started.at(-1), new RegExp(` resume '${MAIN_A}' `))
assert.ok(!started.at(-1).includes('<qalatra-note>'), 'a resumed session already has its note')

// A subagent id with no note-carrying session falls back to the subagent's parent.
const chatD = conversations.createConversation(db, { agent_path: agent, mode: 'live', runtime: 'codex' })
db.prepare('UPDATE conversations SET session_id = ?, session_started = 1 WHERE id = ?').run(LONE_SUB, chatD.id)
await svc.openTerminal(chatD.id)
assert.match(started.at(-1), new RegExp(` resume '${LONE}'`))

// Another chat's session with nothing of its own: refused, so the picker is used instead of a blank start.
const chatE = conversations.createConversation(db, { agent_path: agent, mode: 'live', runtime: 'codex' })
db.prepare('UPDATE conversations SET session_id = ?, session_started = 1 WHERE id = ?').run(SUB_B, chatE.id)
await assert.rejects(svc.openTerminal(chatE.id), e => e.status === 409)

// A brand-new chat (placeholder id, no file) starts Codex fresh with its note on the first message.
const chatF = conversations.createConversation(db, { agent_path: agent, mode: 'live', runtime: 'codex' })
await svc.send(chatF.id, 'hello')
assert.ok(!started.at(-1).includes(' resume '), 'nothing to resume')
assert.ok(started.at(-1).includes(`Qalatra conversation (id ${chatF.id})`))

codex._resetCodexCache()
fs.rmSync(tmp, { recursive: true, force: true })
console.log('test-codex-session-pin: ok')
