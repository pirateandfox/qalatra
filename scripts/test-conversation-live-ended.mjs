// A Live chat whose terminal goes away without a pause or close (server/conversation-service.js):
// it shows as "ended", not "paused", keeps its session, and Resume / a message / Pause / Close each
// clear it. Real conversation rows (in-memory SQLite) behind the service, with a fake terminal
// manager and a fake Claude transcript.
//
// Run: node scripts/test-conversation-live-ended.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-ended-'))
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'cfg')
const agent = path.join(tmp, 'agent'); fs.mkdirSync(agent)

const conversations = await import('../server/conversations.js')
const { encodeProjectDir } = await import('../server/transcripts.js')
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

// The db-worker wrappers the service calls, over the real row logic.
const DB = {
  getConversationDb: id => conversations.getConversation(db, id),
  updateConversationDb: (id, body) => conversations.updateConversation(db, id, body ?? {}),
  noteLiveMessageDb: (id, body) => conversations.noteLiveMessage(db, id, body ?? {}),
  closeConversationDb: id => conversations.closeConversation(db, id),
  listConversationsDb: opts => conversations.listConversations(db, opts ?? {}),
  pauseConversationDb: id => ({ cancelled: conversations.cancelQueuedTurns(db, id).cancelled, running: conversations.runningTurnIds(db, id) }),
}
const dbCall = async (name, ...args) => {
  if (!DB[name]) throw new Error(`unexpected dbCall ${name}`)
  return DB[name](...args)
}

const running = new Set()
const started = [] // commands the fake terminal manager was asked to start
let nextTerm = 0
const terminalManager = {
  status: () => ({ ok: true }),
  isRunning: id => running.has(id),
  createSession: ({ command }) => { const id = `term-${++nextTerm}`; running.add(id); started.push(command); return { id } },
  killSession: id => { running.delete(id) },
  sendText: () => {},
}
const svc = createConversationService({ dbCall, loadSettings: () => ({}), terminalManager })

const c = conversations.createConversation(db, { agent_path: agent, mode: 'live' })
// The session has a transcript, so a new terminal resumes it.
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeProjectDir(agent)); fs.mkdirSync(dir, { recursive: true })
fs.writeFileSync(path.join(dir, `${c.session_id}.jsonl`), [
  { type: 'user', message: { role: 'user', content: 'hi' }, timestamp: new Date().toISOString() },
  { type: 'assistant', message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] }, timestamp: new Date().toISOString() },
].map(o => JSON.stringify(o)).join('\n') + '\n')

const die = () => running.delete(conversations.getConversation(db, c.id).live_terminal_id)
const state = async () => (await svc.get(c.id)).state

// Up and running.
const { terminal_id: t1 } = await svc.openTerminal(c.id)
assert.equal(await state(), 'live')

// The terminal dies: "ended" at once, before any sweep, and the chat stays open.
die()
assert.equal(await state(), 'ended', 'a dead terminal is not shown as paused')
assert.equal((await svc.list({ agent_path: agent }))[0]?.state, 'ended', 'and the chat list says so')

// The sweep clears the link and records when; still "ended", still open, session kept.
await svc.sweep()
let row = conversations.getConversation(db, c.id)
assert.equal(row.live_terminal_id, null)
assert.ok(row.live_ended_at, 'the sweep records when it ended')
assert.equal(row.status, 'open')
assert.equal(await state(), 'ended')

// Resume (Open terminal) resumes the same session and clears it.
const { terminal_id: t2 } = await svc.openTerminal(c.id)
assert.notEqual(t2, t1)
assert.ok(started.at(-1).includes(`--resume '${c.session_id}'`) || started.at(-1).includes(`--resume ${c.session_id}`), 'Resume picks up the same session')
assert.equal(conversations.getConversation(db, c.id).live_ended_at, null)
assert.equal(await state(), 'live')

// Ended again, then Pause: acknowledged, shown as paused.
die(); await svc.sweep()
assert.equal(await state(), 'ended')
await svc.pause(c.id)
assert.equal(conversations.getConversation(db, c.id).live_ended_at, null)
assert.equal(await state(), 'paused')

// Ended again, then a message: resumes with the message and clears it.
await svc.openTerminal(c.id); die(); await svc.sweep()
await svc.send(c.id, 'are you there?')
assert.ok(started.at(-1).includes('--resume') && started.at(-1).includes('are you there?'), 'a message resumes the session with it')
assert.equal(conversations.getConversation(db, c.id).live_ended_at, null)
assert.equal(await state(), 'live')

// A deliberate pause never shows as ended.
await svc.pause(c.id)
await svc.sweep()
assert.equal(await state(), 'paused', 'a paused chat stays paused through the sweep')

fs.rmSync(tmp, { recursive: true, force: true })
console.log('live-ended: ok')
process.exit(0)
