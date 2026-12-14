// Codex chats: server/codex-transcripts.js (Codex session files → chat items, folder sessions, the
// session a Live terminal is running) and the Codex side of server/conversations.js and
// server/conversation-service.js (runtime column, command choice, resume choice, Live command).
//
// Run: node scripts/test-codex-chat.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ensureQuestionSchema } from '../server/questions.js'
import {
  ensureConversationSchema, createConversation, conversationTurnSession, noteConversationTurnFinished,
  conversationCommand, DEFAULT_AGENT_COMMAND, DEFAULT_CODEX_COMMAND,
} from '../server/conversations.js'
import {
  readCodexTranscript, findCodexTranscript, listCodexFolderSessions, codexSessionForConversation, summarizeCommand, _resetCodexCache,
} from '../server/codex-transcripts.js'
import { liveCommandFor } from '../server/conversation-service.js'
import { commandHasPlaceholder } from '../server/workers.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-codex-chat-'))
const home = path.join(tmp, 'codex-home')
const homes = [home]
const folder = path.join(tmp, 'agent')
fs.mkdirSync(folder, { recursive: true })

const NEW_ID = '01a26061-7159-7f51-8bef-72cd36140305'
const OLD_ID = '0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'

function writeRollout(id, day, lines, cwd = folder) {
  const dir = path.join(home, 'sessions', '2026', '12', day)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-2026-12-${day}T10-00-00-${id}.jsonl`)
  const meta = { timestamp: `2026-12-${day}T14:00:00.000Z`, type: 'session_meta', payload: { id, cwd, originator: 'codex_exec', timestamp: `2026-12-${day}T14:00:00.000Z` } }
  fs.writeFileSync(file, [meta, ...lines].map(l => JSON.stringify(l)).join('\n') + '\n')
  return file
}
const ev = (t, payload) => ({ timestamp: t, type: 'event_msg', payload })

// Newer format (codex-cli 0.16x): item_completed records, injected context as response_items.
const newFile = writeRollout(NEW_ID, '10', [
  { timestamp: '2026-12-10T14:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] } },
  ev('2026-12-10T14:00:01Z', { type: 'task_started' }),
  ev('2026-12-10T14:00:02Z', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'List the folder\n\n<qalatra-note>You are in a Qalatra conversation</qalatra-note>' }] } }),
  ev('2026-12-10T14:00:03Z', { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'I’ll list it.' }], phase: 'commentary' } }),
  ev('2026-12-10T14:00:04Z', { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'ls'], parsed_cmd: [{ type: 'list_files', cmd: 'ls', path: null }], exit_code: 0 } }),
  ev('2026-12-10T14:00:04Z', { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'npm test'], parsed_cmd: [{ type: 'unknown', cmd: 'npm test' }], exit_code: 1 } }),
  ev('2026-12-10T14:00:05Z', { type: 'item_completed', item: { type: 'FileChange', changes: { '/x/App.tsx': {}, '/x/b.ts': {} }, status: 'completed' } }),
  ev('2026-12-10T14:00:06Z', { type: 'item_completed', item: { type: 'McpToolCall', server: 'qalatra', tool: 'create_task', status: 'completed' } }),
  ev('2026-12-10T14:00:07Z', { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'Done.' }], phase: 'final_answer' } }),
  ev('2026-12-10T14:00:08Z', { type: 'task_complete' }),
])

// Older format: user_message / agent_message events and *_end tool events; a turn left open.
writeRollout(OLD_ID, '09', [
  ev('2026-12-09T14:00:01Z', { type: 'task_started' }),
  ev('2026-12-09T14:00:02Z', { type: 'user_message', message: 'Hello' }),
  ev('2026-12-09T14:00:03Z', { type: 'agent_message', message: 'Hi there' }),
  ev('2026-12-09T14:00:03Z', { type: 'agent_message', message: 'Hi there' }), // written twice: shown once
  ev('2026-12-09T14:00:04Z', { type: 'exec_command_end', command: ['bash', '-lc', 'cat README.md'], parsed_cmd: [{ type: 'read', name: 'README.md' }], exit_code: 0 }),
  ev('2026-12-09T14:00:05Z', { type: 'patch_apply_end', changes: { 'src/a.ts': {} }, success: true }),
  ev('2026-12-09T14:00:06Z', { type: 'context_compacted' }),
  ev('2026-12-09T14:00:07Z', { type: 'user_message', message: 'Keep going' }),
])

// Another folder's session: never listed for ours.
writeRollout('0199ffff-0000-7000-8000-000000000001', '10', [ev('2026-12-10T15:00:00Z', { type: 'user_message', message: 'elsewhere' })], path.join(tmp, 'other'))

// ── Reader ──
{
  assert.equal(findCodexTranscript(NEW_ID, { homes }), newFile)
  assert.equal(findCodexTranscript('0199dead-0000-7000-8000-000000000000', { homes }), null)
  assert.equal(findCodexTranscript('../etc', { homes }), null, 'ids are validated')

  const t = readCodexTranscript(NEW_ID, { homes })
  assert.deepEqual(t.items.map(i => i.kind), ['user', 'assistant', 'tools', 'assistant'])
  assert.equal(t.items[0].text, 'List the folder', 'the Qalatra note is hidden and injected context is not shown')
  assert.equal(t.title, 'List the folder')
  assert.deepEqual(t.items[2].calls.map(c => [c.summary, c.ok]), [
    ['Listed files', true], ['Ran npm test', false], ['Edited App.tsx and 1 more', true], ['Called qalatra: create_task', true],
  ])
  assert.equal(t.turn_open, false)
  assert.equal(t.last_user_at, '2026-12-10T14:00:02Z')
  assert.equal(t.asking, null)

  const old = readCodexTranscript(OLD_ID, { homes })
  assert.deepEqual(old.items.map(i => i.kind), ['user', 'assistant', 'tools', 'compact', 'user'])
  assert.deepEqual(old.items[2].calls.map(c => c.summary), ['Read README.md', 'Edited a.ts'])
  assert.equal(old.turn_open, true, 'task_started without task_complete is an open turn')

  const page = readCodexTranscript(NEW_ID, { homes, limit: 2 })
  assert.equal(page.start, 2)
  assert.deepEqual(page.items.map(i => i.index), [2, 3])
  assert.equal(readCodexTranscript(NEW_ID, { homes, after: 3 }).items.length, 1)

  // Appended lines are read incrementally.
  fs.appendFileSync(newFile, JSON.stringify(ev('2026-12-10T14:01:00Z', { type: 'task_started' })) + '\n')
  assert.equal(readCodexTranscript(NEW_ID, { homes }).turn_open, true)

  assert.equal(summarizeCommand(['zsh', '-lc', 'git status'], null), 'Ran git status')
  assert.equal(summarizeCommand('rg foo', [{ type: 'search', query: 'foo' }]), 'Searched for “foo”')
}

// ── Folder sessions and the Live terminal's session ──
{
  const list = listCodexFolderSessions(folder, { homes, preview: true })
  assert.deepEqual(list.map(s => s.session_id).sort(), [NEW_ID, OLD_ID].sort(), 'only this folder’s sessions')
  assert.equal(list.find(s => s.session_id === OLD_ID).title, 'Hello')
  assert.ok(list.every(s => s.account === 'codex'))

  // A session file created after the terminal launched is the one it runs; older ones are not.
  const launched = Date.now()
  const find = (cwd, since) => codexSessionForConversation({ conversationId: 'conv-x', cwd, since }, { homes })
  assert.equal(find(folder, launched + 60_000), null)
  const fresh = '0199abcd-0000-7000-8000-000000000002'
  const day = String(new Date().getDate()).padStart(2, '0')
  const dir = path.join(home, 'sessions', String(new Date().getFullYear()), String(new Date().getMonth() + 1).padStart(2, '0'), day)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `rollout-x-${fresh}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: fresh, cwd: folder, timestamp: new Date().toISOString() } }) + '\n')
  assert.equal(find(folder, launched), fresh)
  assert.equal(find(path.join(tmp, 'other'), launched), null, 'another folder’s new session is not ours')
}

// ── Rows, command choice, turns ──
{
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT DEFAULT 'active', due_date TEXT, context TEXT, project TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, task_id TEXT, agent_path TEXT NOT NULL, prompt TEXT NOT NULL, user_message TEXT, status TEXT NOT NULL DEFAULT 'queued',
      result TEXT, session_id TEXT, terminated_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, completed_at TEXT);`)
  ensureQuestionSchema(db)
  ensureConversationSchema(db)

  const claude = createConversation(db, { agent_path: folder })
  assert.equal(claude.runtime, 'claude', 'Claude is the default')
  const codex = createConversation(db, { agent_path: folder, runtime: 'codex', mode: 'live' })
  assert.equal(codex.runtime, 'codex')
  assert.throws(() => createConversation(db, { agent_path: folder, runtime: 'gemini' }), /runtime must be one of/)

  const has = () => false
  // Codex chats: codex_command, then the folder's own Codex commands, then the box default, then built-in.
  assert.deepEqual(conversationCommand(null, codex, {}, has), { command: DEFAULT_CODEX_COMMAND, source: 'the built-in Codex command', declaredRuntime: 'codex' })
  assert.equal(conversationCommand(null, codex, { defaultCodexCommand: 'codex -m o3' }, has).command, 'codex -m o3')
  assert.equal(conversationCommand({ command: 'codex --yolo' }, codex, {}, has).command, 'codex --yolo')
  assert.equal(conversationCommand({ command: 'claude --x', codex_command: 'codex --full-auto' }, codex, {}, has).command, 'codex --full-auto')
  assert.equal(conversationCommand({ command: 'claude --x' }, codex, {}, has).command, DEFAULT_CODEX_COMMAND, 'a Claude command is never used for Codex')
  assert.equal(conversationCommand(null, { ...codex, local_copy: true, local_command: 'CLAUDE_CONFIG_DIR=~/.claude-x claude' }, {}, has).command, DEFAULT_CODEX_COMMAND, 'a local copy’s Claude command does not apply')
  // Claude chats never pick up a folder's Codex command.
  assert.equal(conversationCommand({ command: 'codex --yolo' }, claude, {}, has).command, DEFAULT_AGENT_COMMAND)
  assert.equal(conversationCommand({ conversation_command: 'codex' }, claude, {}, has).command, DEFAULT_AGENT_COMMAND)
  assert.equal(conversationCommand(null, claude, { defaultAgentCommand: 'codex' }, has).command, DEFAULT_AGENT_COMMAND)
  assert.equal(conversationCommand({ command: 'claude --model opus' }, claude, {}, has).command, 'claude --model opus')

  // Live: the TUI, without exec/--json.
  fs.writeFileSync(path.join(folder, 'agent.config'), JSON.stringify({ codex_command: 'codex exec --json -m o3' }))
  assert.equal(liveCommandFor(folder, {}, codex), 'codex -m o3 -c check_for_update_on_startup=false')
  assert.equal(liveCommandFor(folder, {}, { runtime: 'claude' }).startsWith('claude --dangerously-skip-permissions'), true)
  fs.writeFileSync(path.join(folder, 'agent.config'), JSON.stringify({ codex_command: '{title}' }))
  assert.throws(() => liveCommandFor(folder, {}, codex), /placeholders/)
  fs.rmSync(path.join(folder, 'agent.config'))
  void commandHasPlaceholder

  // Turns: a Codex chat's first turn starts fresh; once Codex reports its id, later turns resume it.
  db.prepare(`INSERT INTO agent_jobs (id, agent_path, prompt, conversation_id) VALUES ('j1', ?, 'hi', ?)`).run(folder, codex.id)
  const seen = []
  const exists = (sid, cwd, runtime) => { seen.push(runtime); return false }
  assert.deepEqual(conversationTurnSession(db, { id: 'j1', conversation_id: codex.id }, { transcriptExists: exists }), { prevSessionId: null, newSessionId: codex.session_id })
  assert.deepEqual(seen, ['codex'], 'the existence check is told the runtime')
  db.prepare(`UPDATE agent_jobs SET session_id = ? WHERE id = 'j1'`).run(NEW_ID)
  noteConversationTurnFinished(db, 'j1', { status: 'done', result: 'ok', sessionId: NEW_ID })
  db.prepare(`INSERT INTO agent_jobs (id, agent_path, prompt, conversation_id) VALUES ('j2', ?, 'more', ?)`).run(folder, codex.id)
  assert.deepEqual(conversationTurnSession(db, { id: 'j2', conversation_id: codex.id }, { transcriptExists: exists }), { prevSessionId: NEW_ID, newSessionId: null })
}

_resetCodexCache()
fs.rmSync(tmp, { recursive: true, force: true })
console.log('test-codex-chat: ok')
