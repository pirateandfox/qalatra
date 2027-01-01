// A Live chat whose Claude stops at a prompt (server/conversation-service.js + transcripts.js): the
// chat shows "needs you" instead of a spinner, an AskUserQuestion comes back as `live_question`,
// answering it types the right keys, and a prompt that isn't in the transcript (a permission
// question) shows the terminal's screen. Real conversation rows, a fake terminal manager, a fake
// Claude session record (<config>/sessions/<pid>.json) and a fake transcript.
//
// Run: node scripts/test-conversation-live-question.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-question-'))
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'cfg')
const agent = path.join(tmp, 'agent'); fs.mkdirSync(agent)

const conversations = await import('../server/conversations.js')
const { encodeProjectDir, _resetTranscriptCache } = await import('../server/transcripts.js')
const { createConversationService } = await import('../server/conversation-service.js')

const db = new Database(':memory:')
db.exec(`
  CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT DEFAULT 'active', due_date TEXT, context TEXT, project TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT, conversation_id TEXT);
  CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, task_id TEXT, agent_path TEXT NOT NULL, prompt TEXT NOT NULL, user_message TEXT,
    status TEXT NOT NULL DEFAULT 'queued', result TEXT, session_id TEXT, terminated_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, completed_at TEXT, conversation_id TEXT, conversation_kind TEXT);
  CREATE TABLE questions (id TEXT PRIMARY KEY, status TEXT, conversation_id TEXT, session_id TEXT, discussion_conversation_id TEXT,
    addressed_to TEXT, returned_at TEXT, requires_human INTEGER, answer_type TEXT);
`)
conversations.ensureConversationSchema(db)

const DB = {
  getConversationDb: id => conversations.getConversation(db, id),
  updateConversationDb: (id, body) => conversations.updateConversation(db, id, body ?? {}),
  noteLiveMessageDb: (id, body) => conversations.noteLiveMessage(db, id, body ?? {}),
  listAgentJobsForConversationDb: () => [],
}
const dbCall = async (name, ...args) => {
  if (!DB[name]) throw new Error(`unexpected dbCall ${name}`)
  return DB[name](...args)
}

const PID = 2_000_000_001 // no such process: descendants() keeps the root, so only our record is read
const running = new Set()
const keys = []
let screen = ''
const terminalManager = {
  status: () => ({ ok: true }),
  isRunning: id => running.has(id),
  createSession: () => { running.add('term-1'); return { id: 'term-1' } },
  killSession: id => { running.delete(id) },
  sendText: () => {},
  sendKeys: (_id, steps) => { keys.push(...steps) },
  panePids: () => [PID],
  captureScreen: () => screen,
}
const svc = createConversationService({ dbCall, loadSettings: () => ({}), terminalManager })

const c = conversations.createConversation(db, { agent_path: agent, mode: 'live' })
const projects = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeProjectDir(agent)); fs.mkdirSync(projects, { recursive: true })
const sessions = path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions'); fs.mkdirSync(sessions, { recursive: true })
const file = path.join(projects, `${c.session_id}.jsonl`)
const now = () => new Date().toISOString()
const write = records => { fs.writeFileSync(file, records.map(o => JSON.stringify(o)).join('\n') + '\n'); _resetTranscriptCache() }
const claudeStatus = status => fs.writeFileSync(path.join(sessions, `${PID}.json`), JSON.stringify({ pid: PID, sessionId: c.session_id, cwd: agent, status }))

const ask = (id, questions) => ({ type: 'assistant', timestamp: now(), message: { id: `m-${id}`, role: 'assistant', stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] } })
const result = id => ({ type: 'user', timestamp: now(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] } })
const fruit = { question: 'Pick a fruit', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple', description: 'red' }, { label: 'Banana' }] }
const color = { question: 'Pick a color', header: 'Color', multiSelect: false, options: [{ label: 'Red' }, { label: 'Blue' }, { label: 'Green' }] }
const base = [{ type: 'user', timestamp: now(), message: { role: 'user', content: 'go' } }]

await svc.openTerminal(c.id)

// One question, Claude waiting on it: needs you, with the question in the chat.
write([...base, ask('tu1', [fruit])])
claudeStatus('waiting')
let chat = await svc.transcript(c.id)
assert.equal(chat.conversation.state, 'needs_you', 'a prompt is not shown as working')
assert.equal(chat.conversation.waiting_prompt, true)
assert.equal(chat.live_question?.id, 'tu1')
assert.equal(chat.live_question.questions[0].options[0].description, 'red')
assert.equal(chat.live_screen, null)

// Answering: the option's number. A stale id is refused and types nothing.
await assert.rejects(svc.answerPrompt(c.id, { tool_use_id: 'old', answers: [{ option: 0 }] }), /no longer waiting/)
assert.equal(keys.length, 0)
await svc.answerPrompt(c.id, { tool_use_id: 'tu1', answers: [{ option: 1 }] })
assert.deepEqual(keys, [{ key: '2' }])

// Once answered, it's gone and the chat is working again.
keys.length = 0
write([...base, ask('tu1', [fruit]), result('tu1')])
claudeStatus('busy')
chat = await svc.transcript(c.id)
assert.equal(chat.live_question, null)
assert.equal(chat.conversation.state, 'working')

// Two questions: one key each (own answer = the "Type something" number, the text, Enter), then 1 submits.
write([...base, ask('tu2', [fruit, color])])
claudeStatus('waiting')
await svc.answerPrompt(c.id, { tool_use_id: 'tu2', answers: [{ text: 'dragon\nfruit' }, { option: 2 }] })
assert.deepEqual(keys, [{ key: '3' }, { text: 'dragon fruit' }, { key: 'Enter' }, { key: '3' }, { key: '1' }])
await assert.rejects(svc.answerPrompt(c.id, { tool_use_id: 'tu2', answers: [{ option: 0 }] }), /One answer per question/)

// Multi-select isn't answered from the chat: the screen is shown instead.
screen = '❯ 1. [ ] Apple\nEnter to select · ↑/↓ to navigate · Esc to cancel'
write([...base, ask('tu3', [{ ...fruit, multiSelect: true }])])
chat = await svc.transcript(c.id)
assert.equal(chat.live_question, null)
assert.equal(chat.live_screen?.reason, 'prompt')

// A permission prompt (nothing in the transcript): the screen too.
screen = 'Do you want to proceed?\n❯ 1. Yes\n  2. No'
write([...base, { type: 'assistant', timestamp: now(), message: { id: 'm9', role: 'assistant', stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'tu9', name: 'Bash', input: { command: 'rm -rf build' } }] } }])
chat = await svc.transcript(c.id)
assert.equal(chat.conversation.state, 'needs_you')
assert.equal(chat.live_screen?.reason, 'prompt')
assert.match(chat.live_screen.text, /proceed/)

console.log('live-question: ok')
