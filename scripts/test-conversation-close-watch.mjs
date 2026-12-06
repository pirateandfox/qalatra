// Close watcher (server/conversation-service.js): a closing Live chat closes within seconds of a
// ready reply, and nothing is polled after a not-ready reply until the human sends again.
// Drives createConversationService with a fake Live terminal and a fake Claude transcript.
import fs from 'fs'
import os from 'os'
import path from 'path'
import assert from 'assert/strict'

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'close-watch-'))
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'cfg')
const agent = path.join(tmp, 'agent'); fs.mkdirSync(agent)
const { encodeProjectDir } = await import(path.join(repo, 'server/transcripts.js'))
const { createConversationService } = await import(path.join(repo, 'server/conversation-service.js'))

const sid = '11111111-2222-3333-4444-555555555555'
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', encodeProjectDir(agent)); fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, `${sid}.jsonl`)
let n = 0
const line = o => fs.appendFileSync(file, JSON.stringify({ ...o, timestamp: new Date().toISOString() }) + '\n')
const user = text => line({ type: 'user', message: { role: 'user', content: text } })
const reply = text => line({ type: 'assistant', message: { id: `m${++n}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
user('hi'); reply('hello')

const conv = { id: 'c1', status: 'open', closing: false, mode: 'live', agent_path: agent, session_id: sid, session_started: true, live_terminal_id: 't1', running_turns: 0, queued_turns: 0, open_questions: 0, last_activity_at: null }
const dbCalls = []
const dbCall = async (name, ...args) => {
  dbCalls.push(name)
  if (name === 'getConversationDb') return { ...conv }
  if (name === 'noteLiveMessageDb') { if (args[1].kind === 'wrap_up') conv.closing = true; return { ...conv } }
  if (name === 'closeConversationDb') { Object.assign(conv, { status: 'closed', closing: false, live_terminal_id: null }); return { ...conv } }
  if (name === 'updateConversationDb') { Object.assign(conv, args[1]); return { ...conv } }
  throw new Error(`unexpected ${name}`)
}
const sent = []
const terminalManager = { isRunning: () => conv.live_terminal_id !== null, sendText: (_, t) => sent.push(t), killSession: () => { conv.live_terminal_id = null } }
const svc = createConversationService({ dbCall, loadSettings: () => ({}), terminalManager })
const wait = ms => new Promise(r => setTimeout(r, ms))
const reads = () => dbCalls.filter(c => c === 'getConversationDb').length

// 1. Close; the agent replies without the marker: stays open, and polling stops.
await svc.send('c1', 'wrap up please', { kind: 'wrap_up' })
await wait(1500); user('wrap up please'); reply('One thing is still open: the PR.')
await wait(4000)
assert.equal(conv.status, 'open', 'a reply without the marker does not close')
const r1 = reads(); await wait(7000)
assert.equal(reads(), r1, 'no polling after a not-ready reply while nobody sends')

// 2. The human answers; the agent says ready: closes within seconds.
await svc.send('c1', 'leave the PR, close')
await wait(1000); user('leave the PR, close'); const at = Date.now(); reply('Done.\n[[ready-to-close]]')
while (conv.status !== 'closed' && Date.now() - at < 10000) await wait(200)
assert.equal(conv.status, 'closed', 'a ready reply closes')
console.log(`closed ${((Date.now() - at) / 1000).toFixed(1)}s after the ready reply`)
const r2 = reads(); await wait(4000)
assert.equal(reads(), r2, 'no polling after close')
console.log('close-watch: ok')
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(0)
