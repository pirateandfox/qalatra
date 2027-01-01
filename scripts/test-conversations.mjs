// Conversations: server/conversations.js (rows, turns, resume choice, wrap-up) and
// server/transcripts.js (Claude transcript → chat items, folder session list).
//
// Run: node scripts/test-conversations.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { ensureQuestionSchema, askQuestion, resolveQuestionAsker, answerQuestion, getQuestion } from '../server/questions.js'
import {
  ensureConversationSchema, createConversation, getConversation, listConversations, updateConversation,
  queueConversationTurn, noteLiveMessage, cancelQueuedTurns, runningTurnIds, closeConversation, reopenConversation,
  clearClosedConversations, conversationTurnSession, noteConversationTurnFinished, wrapUpMessage, titleFromMessage,
  answerDeliveryMessage, READY_TO_CLOSE, DEFAULT_WRAP_UP, listConversationTasks, conversationSystemNote,
  conversationCommand, DEFAULT_AGENT_COMMAND, withClosingReminder,
} from '../server/conversations.js'
import {
  readTranscript, findTranscript, sessionConfigDir, stripPasteMarkers, stripQalatraNotes, listFolderSessions, encodeProjectDir, summarizeTool, _resetTranscriptCache,
} from '../server/transcripts.js'
import { withBypassPromptSkipped, liveCommandFor, terminalStartCommand } from '../server/conversation-service.js'
import { commandHasPlaceholder } from '../server/workers.js'
import { descendants, claudeSessionForPid, claudeSessionInPane } from '../server/live-session.js'

function freshDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, status TEXT DEFAULT 'active', due_date TEXT, context TEXT, project TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT);
    CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, task_id TEXT, agent_path TEXT NOT NULL, prompt TEXT NOT NULL, user_message TEXT,
      status TEXT NOT NULL DEFAULT 'queued', result TEXT, session_id TEXT, terminated_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, completed_at TEXT);
    CREATE TABLE agents (path TEXT PRIMARY KEY, name TEXT);
  `)
  ensureQuestionSchema(db)
  ensureConversationSchema(db)
  ensureConversationSchema(db) // idempotent
  db.prepare(`INSERT INTO tasks (id, title) VALUES ('t1', 'Ship it')`).run()
  return db
}
const throwsStatus = (fn, status) => assert.throws(fn, e => e.status === status, `expected ${status}`)
const A = '/w/ivy'

// ── Create, list, title ──────────────────────────────────────────────────────
{
  const db = freshDb()
  const c = createConversation(db, { agent_path: A })
  assert.equal(c.mode, 'turns')
  assert.equal(c.status, 'open')
  assert.equal(c.session_started, false, 'a fresh conversation reserves a session id but has not started it')
  assert.match(c.session_id, /^[0-9a-f-]{36}$/)
  assert.equal(c.title, null)
  throwsStatus(() => createConversation(db, {}), 400)
  throwsStatus(() => createConversation(db, { agent_path: A, mode: 'chatty' }), 400)
  throwsStatus(() => createConversation(db, { agent_path: A, session_id: 'bad id!' }), 400)
  throwsStatus(() => getConversation(db, 'nope'), 404)

  // Continuing a terminal session: started already; the same session twice returns the same row.
  const imported = createConversation(db, { agent_path: A, session_id: 'abcdef12-3456-7890-abcd-ef1234567890', title: 'From Warp' })
  assert.equal(imported.session_started, true)
  assert.equal(imported.title_chosen, true)
  assert.equal(createConversation(db, { agent_path: A, session_id: imported.session_id }).id, imported.id)

  assert.equal(listConversations(db, { agent_path: A }).length, 2)
  assert.equal(listConversations(db, { agent_path: '/elsewhere' }).length, 0)
  assert.equal(titleFromMessage('\n  Plan the week\nmore'), 'Plan the week')
  assert.equal(titleFromMessage('x'.repeat(100)).length, 70)
}

// ── Turns: queue, title from first message, keyed per conversation, resume choice ─────────
{
  const db = freshDb()
  const c = createConversation(db, { agent_path: A })
  const { job_id, conversation } = queueConversationTurn(db, c.id, { text: 'Go through my FlightDesk tasks\nand triage' })
  assert.equal(conversation.title, 'Go through my FlightDesk tasks', 'untitled conversation takes its first line')
  assert.equal(conversation.queued_turns, 1)
  const job = db.prepare('SELECT * FROM agent_jobs WHERE id = ?').get(job_id)
  assert.equal(job.task_id, null, 'a conversation turn is never a task')
  assert.equal(job.conversation_id, c.id)
  assert.equal(job.prompt, job.user_message)
  throwsStatus(() => queueConversationTurn(db, c.id, { text: '   ' }), 400)

  // First turn: create the session under the reserved id.
  assert.deepEqual(conversationTurnSession(db, job), { prevSessionId: null, newSessionId: c.session_id })
  // …unless Claude already wrote it (a first turn that died after starting).
  assert.deepEqual(conversationTurnSession(db, job, { transcriptExists: () => true }), { prevSessionId: c.session_id, newSessionId: null })

  // A Live terminal marks the session started on launch; if Claude never wrote it, a turn still
  // creates it rather than resuming a session that does not exist.
  db.prepare('UPDATE conversations SET session_started = 1 WHERE id = ?').run(c.id)
  assert.deepEqual(conversationTurnSession(db, job), { prevSessionId: null, newSessionId: c.session_id })
  db.prepare('UPDATE conversations SET session_started = 0 WHERE id = ?').run(c.id)

  // Finish: session started; later turns resume it; title stays.
  db.prepare(`UPDATE agent_jobs SET status = 'done', session_id = ? WHERE id = ?`).run(c.session_id, job_id)
  noteConversationTurnFinished(db, job_id, { status: 'done', result: 'ok', sessionId: c.session_id })
  const after = getConversation(db, c.id)
  assert.equal(after.session_started, true)
  const second = queueConversationTurn(db, c.id, { text: 'next' })
  const job2 = db.prepare('SELECT * FROM agent_jobs WHERE id = ?').get(second.job_id)
  assert.deepEqual(conversationTurnSession(db, job2), { prevSessionId: c.session_id, newSessionId: null })
  assert.equal(second.conversation.title, 'Go through my FlightDesk tasks')

  // A runtime that names its own session (codex) moves the conversation onto it.
  noteConversationTurnFinished(db, second.job_id, { status: 'done', result: 'ok', sessionId: 'codex-thread-12345678' })
  assert.equal(getConversation(db, c.id).session_id, 'codex-thread-12345678')

  // Non-conversation jobs are ignored.
  db.prepare(`INSERT INTO agent_jobs (id, agent_path, prompt) VALUES ('task-job', ?, 'x')`).run(A)
  assert.equal(noteConversationTurnFinished(db, 'task-job', { status: 'done' }), null)
  assert.equal(conversationTurnSession(db, { id: 'task-job' }), null)
}

// ── Pause, close, wrap-up, reopen, clear ─────────────────────────────────────
{
  const db = freshDb()
  const c = createConversation(db, { agent_path: A })
  const t1 = queueConversationTurn(db, c.id, { text: 'one' })
  queueConversationTurn(db, c.id, { text: 'two' })
  db.prepare(`UPDATE agent_jobs SET status = 'running' WHERE id = ?`).run(t1.job_id)
  assert.deepEqual(cancelQueuedTurns(db, c.id), { cancelled: 1 })
  assert.deepEqual(runningTurnIds(db, c.id), [t1.job_id])

  // Wrap-up: closes only when the reply carries the marker.
  const w = queueConversationTurn(db, c.id, { text: wrapUpMessage(null), kind: 'wrap_up' })
  assert.equal(w.conversation.closing, true)
  assert.match(wrapUpMessage(null), new RegExp(DEFAULT_WRAP_UP.slice(0, 20)))
  assert.match(wrapUpMessage('Push everything.'), /^Push everything\./)
  assert.ok(wrapUpMessage('x').includes(READY_TO_CLOSE))
  let r = noteConversationTurnFinished(db, w.job_id, { status: 'done', result: 'The migration PR is still open.', sessionId: c.session_id })
  assert.equal(r.closed, false)
  assert.equal(getConversation(db, c.id).status, 'open')
  assert.equal(getConversation(db, c.id).closing, true, 'a wrap-up that did not close keeps closing')
  // Keeps trying: a later message stays in closing and carries the hidden reminder; the first reply
  // that says nothing is left open closes it.
  const m1 = queueConversationTurn(db, c.id, { text: withClosingReminder('ok, merge the PR then') })
  assert.equal(m1.conversation.closing, true, 'a message does not cancel the close')
  assert.equal(stripQalatraNotes(withClosingReminder('ok, merge the PR then')), 'ok, merge the PR then', 'the reminder is hidden in the chat')
  r = noteConversationTurnFinished(db, m1.job_id, { status: 'done', result: 'Merging now.', sessionId: c.session_id })
  assert.equal(r.closed, false)
  updateConversation(db, c.id, { closing: false })
  assert.equal(getConversation(db, c.id).closing, false, "Don't close clears it")
  const m2 = queueConversationTurn(db, c.id, { text: 'carry on' })
  r = noteConversationTurnFinished(db, m2.job_id, { status: 'done', result: `Done.\n${READY_TO_CLOSE}`, sessionId: c.session_id })
  assert.equal(r.closed, false, 'the marker closes nothing once the close is called off')
  queueConversationTurn(db, c.id, { text: wrapUpMessage(null), kind: 'wrap_up' })
  const w2 = queueConversationTurn(db, c.id, { text: withClosingReminder('one more thing first') })
  assert.equal(w2.conversation.closing, true)
  r = noteConversationTurnFinished(db, w2.job_id, { status: 'done', result: `All committed.\n${READY_TO_CLOSE}`, sessionId: c.session_id })
  assert.equal(r.closed, true)
  assert.equal(getConversation(db, c.id).status, 'closed')
  assert.equal(listConversations(db, { agent_path: A }).length, 0, 'closed ones leave the open list')
  assert.equal(listConversations(db, { agent_path: A, status: 'closed' }).length, 1)

  // Sending to a closed conversation reopens it.
  queueConversationTurn(db, c.id, { text: 'one more thing' })
  assert.equal(getConversation(db, c.id).status, 'open')
  closeConversation(db, c.id)
  assert.equal(reopenConversation(db, c.id).status, 'open')
  closeConversation(db, c.id)
  // Reopening when another open conversation took the session is refused.
  const twin = createConversation(db, { agent_path: A, session_id: getConversation(db, c.id).session_id })
  assert.notEqual(twin.id, c.id)
  throwsStatus(() => reopenConversation(db, c.id), 409)

  throwsStatus(() => clearClosedConversations(db, {}), 400)
  assert.deepEqual(clearClosedConversations(db, { agent_path: A }), { cleared: 1 })
  throwsStatus(() => getConversation(db, c.id), 404)
}

// ── A Live terminal that ended without a pause or close ─────────────────────
{
  const db = freshDb()
  const c = createConversation(db, { agent_path: A, mode: 'live' })
  updateConversation(db, c.id, { live_terminal_id: 'term-1' })
  const at = '2026-12-06T18:00:00.000Z'
  const ended = updateConversation(db, c.id, { live_terminal_id: null, live_ended_at: at })
  assert.equal(ended.live_terminal_id, null)
  assert.equal(ended.live_ended_at, at, 'the sweep records when the terminal ended')
  assert.equal(ended.status, 'open', 'an ended terminal leaves the chat open')
  assert.equal(updateConversation(db, c.id, { live_terminal_id: 'term-2' }).live_ended_at, null, 'a new terminal (resume) clears it')
  updateConversation(db, c.id, { live_terminal_id: null, live_ended_at: at })
  assert.equal(updateConversation(db, c.id, { live_terminal_id: null, live_ended_at: null }).live_ended_at, null, 'pause clears it')
  updateConversation(db, c.id, { live_terminal_id: null, live_ended_at: at })
  closeConversation(db, c.id)
  assert.equal(getConversation(db, c.id).live_ended_at, null, 'close clears it')
}

// ── Live bookkeeping, update, questions ──────────────────────────────────────
{
  const db = freshDb()
  const c = createConversation(db, { agent_path: A, mode: 'live' })
  const live = noteLiveMessage(db, c.id, { text: 'Morning check-in' })
  assert.equal(live.title, 'Morning check-in')
  assert.equal(live.session_started, true)
  const u = updateConversation(db, c.id, { title: 'Daily', mode: 'turns', linked_task_id: 't1', live_terminal_id: 'term-1' })
  assert.equal(u.title, 'Daily')
  assert.equal(u.title_chosen, true)
  assert.equal(u.mode, 'turns')
  assert.equal(u.linked_task_title, 'Ship it')
  assert.equal(u.live_terminal_id, 'term-1')
  assert.equal(updateConversation(db, c.id, { auto_title: 'Claude title' }).title, 'Daily', 'a chosen title is kept')
  throwsStatus(() => updateConversation(db, c.id, { mode: 'nope' }), 400)
  throwsStatus(() => updateConversation(db, c.id, { linked_task_id: 'missing' }), 400)

  // A question asked from a conversation turn is linked to it and counted.
  const { job_id } = queueConversationTurn(db, c.id, { text: 'ask me something' })
  const asker = resolveQuestionAsker(db, { job_id })
  assert.equal(asker.conversation_id, c.id)
  const q = askQuestion(db, { asker, title: 'Which branch?', answer_type: 'single_choice', options: [{ id: 'a', label: 'main' }, { id: 'b', label: 'develop' }] })
  assert.equal(getConversation(db, c.id).open_questions, 1)
  answerQuestion(db, q.id, { choices: ['b'] })
  assert.equal(getConversation(db, c.id).open_questions, 0)
  assert.match(answerDeliveryMessage(getQuestion(db, q.id)), /“Which branch\?”.*develop/)
  // A card the chat's agent addressed to another agent is not counted until it comes back.
  const other = askQuestion(db, { asker, title: 'Enter the categories', addressed_to: 'Nova', delegate_names: ['Nova'] })
  assert.equal(getConversation(db, c.id).open_questions, 0)
  db.prepare(`UPDATE questions SET returned_at = 'x' WHERE id = ?`).run(other.id)
  assert.equal(getConversation(db, c.id).open_questions, 1)
}

// ── Transcripts ──────────────────────────────────────────────────────────────
{
  _resetTranscriptCache()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-transcripts-'))
  const config = path.join(home, '.claude')
  const cwd = '/w/ivy.agent'
  const dir = path.join(config, 'projects', encodeProjectDir(cwd))
  assert.equal(encodeProjectDir(cwd), '-w-ivy-agent')
  fs.mkdirSync(dir, { recursive: true })
  const sid = '11111111-2222-3333-4444-555555555555'
  const file = path.join(dir, `${sid}.jsonl`)
  const lines = [
    { type: 'user', timestamp: '2026-12-02T10:00:00Z', message: { role: 'user', content: 'Triage my inbox' } },
    { type: 'user', isMeta: true, message: { content: 'meta noise' } },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'assistant', timestamp: '2026-12-02T10:00:05Z', message: { id: 'm1', content: [{ type: 'text', text: 'Looking now.' }], stop_reason: null } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/x/inbox.md' } }], stop_reason: 'tool_use' } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'tu2', name: 'mcp__flightdesk__list_tasks', input: {} }], stop_reason: 'tool_use' } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: 'boom' }] } },
    { type: 'assistant', isSidechain: true, message: { id: 'side', content: [{ type: 'text', text: 'helper chatter' }] } },
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-02T11:00:00Z' },
    { type: 'user', isCompactSummary: true, message: { content: 'summary…' } },
    { type: 'ai-title', aiTitle: 'Inbox triage' },
    { type: 'assistant', timestamp: '2026-12-02T11:00:09Z', message: { id: 'm3', content: [{ type: 'text', text: 'Done: 3 archived.' }], stop_reason: 'end_turn' } },
  ]
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n{not json\n')
  const configDirs = [config]

  assert.equal(findTranscript(sid, { cwd, configDirs }), file)
  assert.equal(findTranscript(sid, { configDirs }), file, 'found by scanning when the cwd is unknown')
  assert.equal(findTranscript('../etc/passwd', { configDirs }), null)
  // A session in a non-default profile is resumed with that profile; in the default one, with nothing.
  assert.equal(sessionConfigDir(sid, { cwd, configDirs, currentDir: path.join(home, 'elsewhere') }), path.resolve(config))
  assert.equal(sessionConfigDir(sid, { cwd, configDirs, currentDir: config }), null)
  assert.equal(sessionConfigDir('missing-session-id', { cwd, configDirs }), null)

  // Pasted text shows without Claude Code's paste markers, escaped nested ones included.
  assert.equal(
    stripPasteMarkers('Look:\n\n<pasted_content id="190a">\n<\\pasted_content id="3601">\nhi\n<\\/pasted_content id="3601">\n</pasted_content id="190a">\n\nok?'),
    'Look:\n\nhi\n\nok?')
  assert.equal(stripPasteMarkers('a <b>c</b>'), 'a <b>c</b>')
  const t = readTranscript(sid, { cwd, configDirs })
  assert.deepEqual(t.items.map(i => i.kind), ['user', 'assistant', 'tools', 'compact', 'assistant'])
  assert.equal(t.items[0].text, 'Triage my inbox')
  assert.deepEqual(t.items[2].calls.map(c => [c.summary, c.ok]), [['Read inbox.md', true], ['Called flightdesk: list_tasks', false]])
  assert.equal(t.title, 'Inbox triage')
  assert.equal(t.turn_open, false)
  assert.equal(t.total, 5)

  // Paging: newest N, before, after.
  assert.deepEqual(readTranscript(sid, { cwd, configDirs, limit: 2 }).items.map(i => i.index), [3, 4])
  assert.deepEqual(readTranscript(sid, { cwd, configDirs, before: 2, limit: 10 }).items.map(i => i.index), [0, 1])
  assert.deepEqual(readTranscript(sid, { cwd, configDirs, after: 4 }).items.map(i => i.index), [4])

  // Appending is read incrementally; an open tool call means mid-turn.
  fs.appendFileSync(file, `${JSON.stringify({ type: 'user', timestamp: '2026-12-02T12:00:00Z', message: { content: 'And the calendar?' } })}\n`
    + `${JSON.stringify({ type: 'assistant', message: { id: 'm4', content: [{ type: 'tool_use', id: 'tu3', name: 'Bash', input: { command: 'gcal list', description: 'List today\'s events' } }], stop_reason: 'tool_use' } })}\n`)
  const t2 = readTranscript(sid, { cwd, configDirs, after: 5 })
  assert.deepEqual(t2.items.map(i => i.kind), ['user', 'tools'])
  assert.equal(t2.items[1].calls[0].summary, "List today's events")
  assert.equal(t2.turn_open, true)

  // A message typed while Claude is busy is recorded only as a queued_command attachment; it shows
  // as the person's message. A background-task notification in the same record does not.
  fs.appendFileSync(file, `${JSON.stringify({ type: 'attachment', timestamp: '2026-12-02T12:00:05Z', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'Answer to your question: yes' } })}\n`
    + `${JSON.stringify({ type: 'attachment', timestamp: '2026-12-02T12:00:06Z', attachment: { type: 'queued_command', commandMode: 'task-notification', origin: { kind: 'task-notification' }, prompt: '<task-notification>done</task-notification>' } })}\n`)
  const t3 = readTranscript(sid, { cwd, configDirs, after: 7 })
  assert.deepEqual(t3.items.map(i => [i.kind, i.text]), [['user', 'Answer to your question: yes']])
  assert.equal(t3.items[0].at, '2026-12-02T12:00:05Z')
  // Reported for any page, so "is the message in yet?" works on an incremental poll.
  assert.equal(readTranscript(sid, { cwd, configDirs, after: 8 }).last_user_at, '2026-12-02T12:00:05Z')

  assert.equal(readTranscript('99999999-0000-0000-0000-000000000000', { cwd, configDirs }), null)
  const sessions = listFolderSessions(cwd, { configDirs })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].session_id, sid)
  assert.equal(sessions[0].title, 'Inbox triage')

  assert.equal(summarizeTool('Edit', { file_path: '/a/b/App.tsx' }), 'Edited App.tsx')
  assert.equal(summarizeTool('Weird', {}), 'Used Weird')
  fs.rmSync(home, { recursive: true, force: true })
}

// ── Tasks created in a conversation ──────────────────────────────────────────
{
  const db = freshDb()
  const c = createConversation(db, { agent_path: A })
  db.prepare(`INSERT INTO tasks (id, title, status, conversation_id) VALUES ('a', 'Call Northwind', 'active', ?), ('b', 'Send invoice', 'done', ?), ('c', 'Elsewhere', 'active', NULL)`).run(c.id, c.id)
  const got = getConversation(db, c.id)
  assert.equal(got.task_count, 2)
  assert.equal(got.open_task_count, 1)
  assert.deepEqual(listConversationTasks(db, c.id).map(t => t.id), ['a', 'b'], 'active first')
  assert.match(conversationSystemNote(c.id), new RegExp(`conversation_id: "${c.id}"`))
}

// ── Live terminals: bypass confirmation, following the running session ───────
{
  const skip = `--settings '{"skipDangerousModePermissionPrompt":true}'`
  assert.equal(withBypassPromptSkipped('claude --dangerously-skip-permissions'), `claude --dangerously-skip-permissions ${skip}`)
  assert.equal(withBypassPromptSkipped(`'node' '/x/fake.cjs' '--dangerously-skip-permissions'`), `'node' '/x/fake.cjs' '--dangerously-skip-permissions' ${skip}`, 'argv form')
  assert.equal(withBypassPromptSkipped('claude --permission-mode bypassPermissions'), `claude --permission-mode bypassPermissions ${skip}`)
  assert.equal(withBypassPromptSkipped('claude --model opus'), 'claude --model opus', 'no bypass: untouched')
  assert.equal(withBypassPromptSkipped('claude --dangerously-skip-permissions-x'), 'claude --dangerously-skip-permissions-x', 'not a lookalike flag')
  assert.equal(withBypassPromptSkipped(`claude --dangerously-skip-permissions --settings /s.json`), `claude --dangerously-skip-permissions --settings /s.json`, 'own --settings kept')

  const db = freshDb()
  const c = createConversation(db, { agent_path: A })
  const other = createConversation(db, { agent_path: A })
  const sid = '11111111-2222-3333-4444-555555555555'
  assert.equal(updateConversation(db, c.id, { session_id: sid, session_started: true }).session_id, sid)
  throwsStatus(() => updateConversation(db, other.id, { session_id: sid }), 409)
  throwsStatus(() => updateConversation(db, other.id, { session_id: '../etc' }), 400)

  const children = new Map([[10, [11]], [11, [12, 13]], [12, [14]]])
  assert.deepEqual(descendants([10], children), [10, 11, 12, 13, 14])
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-live-'))
  fs.mkdirSync(path.join(cfg, 'sessions'))
  fs.writeFileSync(path.join(cfg, 'sessions', '12.json'), JSON.stringify({ pid: 12, sessionId: 'aaaaaaaa-0000-0000-0000-000000000001', status: 'idle' }))
  fs.writeFileSync(path.join(cfg, 'sessions', '14.json'), JSON.stringify({ pid: 14, sessionId: 'aaaaaaaa-0000-0000-0000-000000000002', status: 'busy' }))
  fs.writeFileSync(path.join(cfg, 'sessions', '13.json'), JSON.stringify({ pid: 99, sessionId: 'aaaaaaaa-0000-0000-0000-000000000003' }))
  assert.equal(claudeSessionForPid(13, { configDirs: [cfg] }), null, 'a record for another pid is ignored')
  const found = claudeSessionInPane([10], { children, configDirs: [cfg] })
  assert.equal(found.sessionId, 'aaaaaaaa-0000-0000-0000-000000000002', 'the deepest Claude wins (relaunched inside)')
  assert.equal(found.status, 'busy')
  assert.equal(claudeSessionInPane([13], { children, configDirs: [cfg] }), null, 'no Claude in the pane')
  assert.equal(claudeSessionInPane([], { children, configDirs: [cfg] }), null)
  fs.rmSync(cfg, { recursive: true, force: true })
}

// Local copies: a laptop chat runs agent.config local.command, then the server's local command,
// before the folder's own commands (which name the server's account). Server chats are unchanged.
{
  const db = freshDb()
  const plain = createConversation(db, { agent_path: '/a', local_command: 'ignored' })
  assert.equal(plain.local_copy, false)
  assert.equal(plain.local_command, null, 'a local command only sticks to a local-copy chat')
  const local = createConversation(db, { agent_path: '/a', local_copy: true, local_command: '  CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions  ' })
  assert.equal(local.local_copy, true)
  assert.equal(local.local_command, 'CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions')
  assert.equal(getConversation(db, local.id).local_copy, true, 'stored, not just echoed')
  throwsStatus(() => createConversation(db, { agent_path: '/a', local_copy: true, local_command: 'a\nb' }), 400)
  throwsStatus(() => createConversation(db, { agent_path: '/a', local_copy: true, local_command: 42 }), 400)
  assert.equal(createConversation(db, { agent_path: '/a', local_copy: true, local_command: '   ' }).local_command, null)

  const pick = (cfg, conv, settings = {}) => conversationCommand(cfg, conv, settings, commandHasPlaceholder).command
  const server = { command: 'claude --dangerously-skip-permissions --model opus', conversation_command: null }
  const srvConv = { local_copy: false, local_command: null }
  const lapConv = { local_copy: true, local_command: 'workclaude' }
  assert.equal(pick(server, srvConv), server.command, 'server chat: the folder command')
  assert.equal(pick(server, lapConv), 'workclaude', 'laptop chat: the server\'s local command beats the folder command')
  assert.equal(pick({ ...server, conversation_command: 'chatclaude' }, lapConv), 'workclaude', '…and conversation_command')
  assert.equal(pick({ ...server, local: { command: 'oneoff' } }, lapConv), 'oneoff', 'agent.config local.command beats the instance')
  assert.equal(pick({ ...server, local: { command: 'oneoff' } }, srvConv), server.command, 'local.command is ignored on the server')
  assert.equal(pick({ ...server, local: { command: '  ' } }, lapConv), 'workclaude', 'a blank local.command does not count')
  assert.equal(pick(server, { local_copy: true, local_command: null }), server.command, 'no local command: unchanged')
  assert.equal(pick(null, lapConv), 'workclaude', 'no agent.config')
  assert.equal(pick(null, { local_copy: true }, {}), DEFAULT_AGENT_COMMAND)
  assert.equal(pick(null, { local_copy: true }, { defaultAgentCommand: 'x' }), 'x')
  assert.equal(pick({ command: 'run.sh {description}' }, srvConv, { defaultAgentCommand: 'd' }), 'd', 'a template command is skipped')
  assert.equal(conversationCommand({ command: 'claude', runtime: 'claude' }, lapConv, {}, commandHasPlaceholder).declaredRuntime, undefined,
    'the folder runtime does not carry over to a local command')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-localcmd-'))
  fs.writeFileSync(path.join(dir, 'agent.config'), JSON.stringify({ command: 'claude --dangerously-skip-permissions' }))
  const live = liveCommandFor(dir, {}, { local_copy: true, local_command: 'CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions' })
  assert.ok(live.startsWith('CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions'), live)
  assert.ok(liveCommandFor(dir, {}, null).startsWith('claude --dangerously-skip-permissions'), 'no conversation: folder command')
  const oldHome = process.env.HOME
  try {
    process.env.HOME = dir
    const profile = '.claude-Example Team'
    fs.mkdirSync(path.join(dir, profile, 'projects'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'agent.config'), JSON.stringify({ command: 'CLAUDE_CONFIG_DIR=~/.claude-work claude --model opus' }))
    const expected = `CLAUDE_CONFIG_DIR='${path.join(dir, profile)}' claude --model opus`
    assert.equal(terminalStartCommand('claude', dir, {}, profile), expected)
    throwsStatus(() => terminalStartCommand('codex', dir, {}, profile), 400)
    throwsStatus(() => terminalStartCommand('claude', dir, {}, '.claude-work'), 409)
    fs.writeFileSync(path.join(dir, 'agent.config'), JSON.stringify({ runtime: 'claude', command: ['env', 'CLAUDE_CONFIG_DIR=/old', 'claude'] }))
    const argv = liveCommandFor(dir, {}, { claude_profile: profile })
    assert.ok(!argv.includes('/old') && argv.includes(profile), 'profile overrides an argv env wrapper')
  } finally {
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
  }
  fs.writeFileSync(path.join(dir, 'agent.config'), JSON.stringify({ command: 'claude', local: { command: 'codex --yolo' } }))
  throwsStatus(() => liveCommandFor(dir, {}, { local_copy: true }), 400)
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log('test-conversations: ok')
