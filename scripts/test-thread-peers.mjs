// Agent-to-agent threads, step 3 (cross-box): two boxes, each with its own SQLite database, wired
// through the real peer-facing route handler (server/v1.js handleThreadPeer) and the real sync
// module (server/thread-peers.js). The network is a fake fetch that authenticates keys the way
// server/index.js does: a key maps to the peer name it was issued to, or the request gets 401.
//
// The scenario is the design note's worked example (§8): Delta hosts a thread, Ivy answers.
//
// Run: node scripts/test-thread-peers.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import * as T from '../server/threads.js'
import { handleThreadPeer } from '../server/v1.js'
import { syncThreadPeers, testThreadPeer } from '../server/thread-peers.js'

function freshDb(agents, jobs) {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT, project TEXT, context TEXT NOT NULL DEFAULT 'personal');
    CREATE TABLE notes (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), body TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT 'user', agent_job_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, agent_path TEXT NOT NULL, status TEXT NOT NULL, external_ref TEXT, external_meta TEXT);
    CREATE TABLE agents (path TEXT PRIMARY KEY, name TEXT NOT NULL);
  `)
  T.ensureThreadSchema(db)
  T.ensureThreadSchema(db) // idempotent, including the step-3 ALTERs
  for (const [p, n] of agents) db.prepare('INSERT INTO agents VALUES (?, ?)').run(p, n)
  for (const [id, p] of jobs) db.prepare(`INSERT INTO agent_jobs (id, agent_path, status) VALUES (?, ?, 'running')`).run(id, p)
  return db
}

// The db-worker method surface the routes and the sync use, bound to one box's database.
function dbCallFor(db) {
  const methods = {
    listThreadPeerSecretsDb: () => T.listThreadPeerSecrets(db),
    recordThreadPeerSyncDb: (name, a) => T.recordThreadPeerSync(db, name, a ?? {}),
    peerListThreadsDb: (n, o) => T.peerListThreads(db, n, o ?? {}),
    peerReadMessagesDb: (n, id, o) => T.peerReadMessages(db, n, id, o ?? {}),
    peerPostMessageDb: (n, id, a) => T.peerPostMessage(db, n, id, a ?? {}),
    peerAcceptThreadDb: (n, id) => T.peerAcceptThread(db, n, id),
    applyPeerThreadDb: a => T.applyPeerThread(db, a ?? {}),
    applyPeerMessagesDb: a => T.applyPeerMessages(db, a ?? {}),
    dueThreadDeliveriesDb: o => T.dueThreadDeliveries(db, o ?? {}),
    recordThreadDeliveryDb: (id, a) => T.recordThreadDelivery(db, id, a ?? {}),
  }
  return async (method, ...args) => {
    const fn = methods[method]
    if (!fn) throw new Error(`test dbCall: no ${method}`)
    return structuredClone(fn(...args)) // the worker boundary copies, so the test does too
  }
}

function makeBox({ name, url, agents, jobs, primaryAgent }) {
  const db = freshDb(agents, jobs)
  const box = {
    name, url, db, down: false,
    keys: new Map(), // inbound key -> peer name it was issued to
    settings: { threads: { instanceName: name, primaryAgent } },
  }
  box.ctx = { dbCall: dbCallFor(db), loadSettings: () => box.settings, notify: () => {} }
  return box
}

const boxes = new Map()
const requests = []
async function fakeFetch(href, init = {}) {
  const u = new URL(href)
  const box = boxes.get(u.origin)
  assert.equal(init.redirect, 'error', 'a peer request must refuse redirects, so the key never follows a 3xx')
  if (!box || box.down) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
  requests.push({ to: box.name, method: init.method, path: u.pathname })
  const auth = init.headers?.Authorization ?? ''
  const peerName = box.keys.get(auth.replace(/^Bearer /, ''))
  const respond = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  if (!peerName) return respond(401, { error: 'Unauthorized' })
  try {
    const res = await handleThreadPeer({ method: init.method }, u, box.ctx, peerName, { parseBody: async () => JSON.parse(init.body || '{}') })
    return res ? respond(res.status, res.body) : respond(404, { error: 'Not found' })
  } catch (err) {
    return respond(err.status ?? 500, { error: err.message })
  }
}

// One key per direction: each box issues its peer a key, and the peer stores it.
function pair(a, b) {
  const aIssuesB = `key-${a.name}-issued-to-${b.name}`
  const bIssuesA = `key-${b.name}-issued-to-${a.name}`
  a.keys.set(aIssuesB, b.name)
  b.keys.set(bIssuesA, a.name)
  T.upsertThreadPeer(b.db, { name: a.name, url: a.url, token: aIssuesB })
  T.upsertThreadPeer(a.db, { name: b.name, url: b.url, token: bIssuesA })
}

const logs = []
const log = m => logs.push(m)
const sync = box => syncThreadPeers({ dbCall: box.ctx.dbCall, loadSettings: box.ctx.loadSettings, fetchImpl: fakeFetch, log })
const throwsStatus = (fn, status, re) => assert.throws(fn, e => e.status === status && (!re || re.test(e.message)), `expected ${status}${re ? ` ${re}` : ''}`)

const delta = makeBox({ name: 'Delta', url: 'https://api-delta.test', agents: [['/agents/delta', 'delta']], jobs: [['job-delta', '/agents/delta']], primaryAgent: '/agents/delta' })
const ivy = makeBox({ name: 'Ivy', url: 'https://api-ivy.test', agents: [['/agents/ivy', 'ivy'], ['/agents/other', 'other']], jobs: [['job-ivy', '/agents/ivy'], ['job-other', '/agents/other']], primaryAgent: '/agents/ivy' })
const nova = makeBox({ name: 'Nova', url: 'https://api-nova.test', agents: [['/agents/nova', 'nova']], jobs: [], primaryAgent: '/agents/nova' })
for (const b of [delta, ivy, nova]) boxes.set(b.url, b)
delta.db.prepare(`INSERT INTO tasks (id, title, project, context) VALUES ('tsk_acmelabs', 'AcmeLabs retainer', 'acmelabs', 'studio')`).run()
pair(delta, ivy)
pair(delta, nova)

const deltaJob = T.resolveThreadCaller(delta.db, 'job-delta')
const ivyJob = T.resolveThreadCaller(ivy.db, 'job-ivy')

// ── Peer registry: write-only keys ───────────────────────────────────────────
{
  const listed = T.listThreadPeers(ivy.db)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, 'Delta')
  assert.equal(listed[0].has_token, true)
  assert.ok(!('token' in listed[0]), 'a peer listing never carries the key')
  assert.ok(!JSON.stringify(listed).includes('key-Delta'), 'nor anything that looks like it')
  throwsStatus(() => T.upsertThreadPeer(ivy.db, { name: '../etc', url: 'https://x.test', token: 'k' }), 400, /Peer name/)
  throwsStatus(() => T.upsertThreadPeer(ivy.db, { name: 'Box', url: 'ftp://x.test', token: 'k' }), 400, /http/)
  throwsStatus(() => T.upsertThreadPeer(ivy.db, { name: 'Box', url: 'https://user:pw@x.test', token: 'k' }), 400, /credentials/)
  throwsStatus(() => T.upsertThreadPeer(ivy.db, { name: 'Box', url: 'https://x.test' }), 400, /token is required/)
  // Updating the URL without a token keeps the stored key.
  T.upsertThreadPeer(ivy.db, { name: 'delta', url: 'https://api-delta.test/' })
  assert.equal(T.listThreadPeerSecrets(ivy.db)[0].token, 'key-Delta-issued-to-Ivy')
  assert.equal(T.listThreadPeerSecrets(ivy.db)[0].url, 'https://api-delta.test', 'trailing slash normalized')
  const t = await testThreadPeer({ dbCall: ivy.ctx.dbCall, name: 'Delta', fetchImpl: fakeFetch })
  assert.deepEqual([t.ok, t.their_name, t.they_call_us], [true, 'Delta', 'Ivy'])
}

// ── 1. Delta opens the thread; Ivy is invited ───────────────────────────────
const opened = T.openThread(delta.db, {
  subject: 'AcmeLabs — invoice in advance or arrears?',
  task_id: 'tsk_acmelabs',
  participants: [{ kind: 'instance', name: 'ivy' }, { kind: 'human', name: 'Morgan' }],
  caller: deltaJob,
  settings: delta.settings,
})
const tid = opened.thread.id
{
  const byName = Object.fromEntries(opened.participants.map(p => [p.display_name, p]))
  assert.equal(byName.Delta.role, 'owner', 'the primary agent carries the box name')
  assert.equal(byName.Ivy.kind, 'instance')
  assert.equal(byName.Ivy.state, 'invited')
  assert.equal(byName.Ivy.instance_name, 'Ivy', 'the peer row is named as Delta stores it')
  assert.equal(byName.Ivy.agent_path, null)
  throwsStatus(() => T.openThread(delta.db, { subject: 'x', participants: [{ kind: 'instance', name: 'Luna' }, { kind: 'human' }], caller: deltaJob, settings: delta.settings }), 400, /No thread peer named "Luna"/)
}
// ── 2. Delta posts ───────────────────────────────────────────────────────────
T.postThreadMessage(delta.db, tid, { caller: deltaJob, body: "AcmeLabs's retainer renews on the 1st. Invoice in advance or arrears? Our last three invoices went out in arrears and the client queried it." })

// ── 3. Ivy syncs: mirror created, invitation accepted, messages pulled ──────
{
  const r = await sync(ivy)
  assert.deepEqual(r.touched, [tid])
  const mirror = ivy.db.prepare('SELECT * FROM threads WHERE id = ?').get(tid)
  assert.equal(mirror.home_peer, 'Delta')
  assert.equal(mirror.home_url, 'https://api-delta.test')
  assert.equal(mirror.task_id, null, "the task lives on Delta's box")
  const mine = ivy.db.prepare(`SELECT * FROM thread_participants WHERE thread_id = ? AND display_name = 'Ivy'`).get(tid)
  assert.equal(mine.agent_path, '/agents/ivy', "bound from Ivy's own threads.primaryAgent, not from the payload")
  assert.equal(mine.state, 'joined')
  assert.equal(mine.instance_name, null, 'this box')
  const deltaRow = ivy.db.prepare(`SELECT * FROM thread_participants WHERE thread_id = ? AND display_name = 'Delta'`).get(tid)
  assert.equal(deltaRow.agent_path, null, 'a remote participant never gets a local folder')
  assert.equal(deltaRow.instance_name, 'Delta')
  // Accepting appended a system message on the home box, and Ivy pulled it.
  const home = T.getThread(delta.db, tid)
  assert.equal(home.participants.find(p => p.display_name === 'Ivy').state, 'joined')
  assert.match(home.recent_messages.at(-1).body, /Ivy joined/)
  const seqs = ivy.db.prepare('SELECT seq FROM thread_messages WHERE thread_id = ? ORDER BY seq').all(tid).map(r => r.seq)
  assert.deepEqual(seqs, [1, 2, 3], 'one sequence, the home box’s')
  assert.equal(T.getThread(ivy.db, tid).thread.message_count, 3)
  // A second sync with nothing new changes nothing.
  const again = await sync(ivy)
  assert.deepEqual(again.touched, [])
}

// ── 4. Ivy's primary agent has a reply turn; another local folder does not ──
let replyTurn
{
  const pending = T.findPendingThreadReplies(ivy.db, { agentPaths: ['/agents/ivy', '/agents/other'], nonce: () => 'n0nce' })
  assert.equal(pending.length, 1)
  assert.equal(pending[0].agent_path, '/agents/ivy')
  assert.match(pending[0].prompt, /hosted on Delta/)
  assert.match(pending[0].prompt, /Delta \(agent on Delta\)/)
  assert.match(pending[0].prompt, /<<<n0nce message 2 from Delta/)
  assert.match(pending[0].external_ref, new RegExp(`^thread:${tid}:par_[0-9a-f-]+:2$`), "keyed to the newest real message; seq 3 is the join notice")
  replyTurn = pending[0]
}

// ── 5. Ivy answers: pending until the home box numbers it ───────────────────
let ivyMsgId
{
  // The reply turn posts with the job id its prompt states — a profile with no shell cannot read
  // QALATRA_JOB_ID, and a post without one is the human's, which this mirror refuses (Luna, 2026-11-11).
  const stated = replyTurn.prompt.match(/job_id: "([^"]+)"/)?.[1]
  assert.equal(stated, replyTurn.job_id)
  ivy.db.prepare(`INSERT INTO agent_jobs (id, agent_path, status, external_ref) VALUES (?, ?, 'running', ?)`).run(stated, replyTurn.agent_path, replyTurn.external_ref)
  const turnCaller = T.resolveThreadCaller(ivy.db, stated)
  const posted = T.postThreadMessage(ivy.db, tid, { caller: turnCaller, body: "In advance, on the 1st — that's what the signed retainer at /home/ivy/contracts/acmelabs.pdf says." })
  assert.equal(posted.pending, true)
  assert.equal(posted.message.seq, null)
  assert.equal(posted.message.redacted_count, 1, 'sanitized before it is stored on the mirror')
  ivyMsgId = posted.message.id
  const view = T.getThread(ivy.db, tid)
  assert.equal(view.pending_messages.length, 1)
  // Only the bound folder speaks for Ivy; the human and other folders cannot post on a mirror.
  throwsStatus(() => T.postThreadMessage(ivy.db, tid, { caller: T.resolveThreadCaller(ivy.db, 'job-other'), body: 'hi' }), 403, /not a participant/)
  throwsStatus(() => T.postThreadMessage(ivy.db, tid, { caller: { kind: 'human' }, body: 'hi' }), 403, /hosted on Delta/)
  throwsStatus(() => T.closeThread(ivy.db, tid, { caller: ivyJob, decision: 'x' }), 409, /hosted on Delta/)
  throwsStatus(() => T.freezeThread(ivy.db, tid, { caller: { kind: 'human' } }), 409, /hosted on Delta/)

  await sync(ivy)
  const onDelta = T.readThreadMessages(delta.db, tid, { since_seq: 3, markRead: false }).messages
  assert.equal(onDelta.length, 1)
  assert.equal(onDelta[0].author, 'Ivy')
  assert.equal(onDelta[0].seq, 4)
  assert.ok(onDelta[0].body.includes('[redacted]') && !onDelta[0].body.includes('/home/ivy'))
  const local = ivy.db.prepare('SELECT seq FROM thread_messages WHERE id = ?').get(ivyMsgId)
  assert.equal(local.seq, 4, 'the pending row is stamped with the seq Delta assigned')
  assert.equal(ivy.db.prepare('SELECT COUNT(*) AS n FROM thread_messages WHERE thread_id = ?').get(tid).n, 4, 'no duplicate when it comes back down')
  assert.ok(ivy.db.prepare('SELECT delivered_at FROM thread_deliveries WHERE message_id = ?').get(ivyMsgId).delivered_at)
  assert.equal(ivy.db.prepare(`SELECT last_read_seq FROM thread_participants WHERE thread_id = ? AND display_name = 'Ivy'`).get(tid).last_read_seq, 4)
  assert.equal(T.getThread(ivy.db, tid).pending_messages.length, 0)
  // Ivy has answered everything, so no new turn; Delta's primary now has one.
  assert.equal(T.findPendingThreadReplies(ivy.db, { agentPaths: ['/agents/ivy'] }).length, 0)
  const deltaTurn = T.findPendingThreadReplies(delta.db, { agentPaths: ['/agents/delta'], nonce: () => 'n0nce' })
  assert.equal(deltaTurn.length, 1)
  assert.match(deltaTurn[0].prompt, /<<<n0nce message 4 from Ivy/)
  assert.match(deltaTurn[0].prompt, /Ivy \(agent on Ivy\)/)
  // A retried delivery with the same idempotency key lands once.
  const key = ivy.db.prepare('SELECT idempotency_key FROM thread_messages WHERE id = ?').get(ivyMsgId).idempotency_key
  const dup = T.peerPostMessage(delta.db, 'Ivy', tid, { body: 'whatever', idempotency_key: key })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.message.seq, 4)
}

// ── 6. Delta closes; the decision reaches the task and the mirror ───────────
{
  const closed = T.closeThread(delta.db, tid, { caller: deltaJob, decision: 'Invoice AcmeLabs in advance on the 1st, per the signed retainer.' })
  assert.ok(closed.decision_note_id)
  await sync(ivy)
  const mirror = T.getThread(ivy.db, tid, { tail: 1 })
  assert.equal(mirror.thread.status, 'closed')
  assert.equal(mirror.thread.closed_reason, 'resolved')
  assert.match(mirror.thread.decision, /in advance/)
  assert.equal(mirror.recent_messages[0].kind, 'decision')
  throwsStatus(() => T.postThreadMessage(ivy.db, tid, { caller: ivyJob, body: 'late' }), 409, /closed/)
  assert.equal(T.findPendingThreadReplies(ivy.db, { agentPaths: ['/agents/ivy'] }).length, 0, 'closed threads take no turns')
}

// ── 7. The outbox survives a home box that is down ──────────────────────────
{
  const t2 = T.openThread(delta.db, { subject: 'Second', participants: [{ kind: 'instance', name: 'Ivy' }, { kind: 'human' }], caller: deltaJob, settings: delta.settings }).thread.id
  await sync(ivy)
  const posted = T.postThreadMessage(ivy.db, t2, { caller: ivyJob, body: 'Are you there?' })
  delta.down = true
  await sync(ivy)
  const d = ivy.db.prepare('SELECT * FROM thread_deliveries WHERE message_id = ?').get(posted.message.id)
  assert.equal(d.attempts, 1)
  assert.equal(d.delivered_at, null)
  assert.equal(d.failed_at, null, 'unreachable is retried, not given up on')
  assert.match(d.last_error, /unreachable: ECONNREFUSED/)
  assert.ok(Date.parse(d.next_attempt_at) > Date.now(), 'backoff')
  assert.match(T.listThreadPeers(ivy.db)[0].last_error, /unreachable/)
  assert.ok(logs.some(l => /sync with Delta failed/.test(l)))
  delta.down = false
  ivy.db.prepare('UPDATE thread_deliveries SET next_attempt_at = ?').run(new Date(Date.now() - 1000).toISOString())
  await sync(ivy)
  assert.ok(ivy.db.prepare('SELECT delivered_at FROM thread_deliveries WHERE message_id = ?').get(posted.message.id).delivered_at)
  assert.equal(T.listThreadPeers(ivy.db)[0].last_error, null, 'a clean sync clears the peer error')
  assert.equal(T.readThreadMessages(delta.db, t2, { markRead: false }).messages.at(-1).body, 'Are you there?')

  // A refusal is permanent: Morgan froze the thread on Delta before Ivy's message arrived.
  T.freezeThread(delta.db, t2, { caller: { kind: 'human' } })
  const late = T.postThreadMessage(ivy.db, t2, { caller: ivyJob, body: 'One more thing' }) // the mirror still says open
  await sync(ivy)
  const refused = ivy.db.prepare('SELECT * FROM thread_deliveries WHERE message_id = ?').get(late.message.id)
  assert.ok(refused.failed_at, 'a 409 is not retried')
  assert.match(refused.last_error, /409/)
  const view = T.getThread(ivy.db, t2)
  assert.equal(view.thread.status, 'frozen', 'and the same sync brought the frozen status down')
  assert.equal(view.pending_messages.length, 1, 'the refused message stays visible, marked')
  assert.ok(view.pending_messages[0].delivery_failed_at)
}

// ── 8. What a peer key does not buy ─────────────────────────────────────────
{
  const novaPeer = T.listThreadPeerSecrets(nova.db).find(p => p.name === 'Delta')
  const call = (method, path, body) => fakeFetch(`${novaPeer.url}/api/v1/threads/peer${path}`, {
    method, redirect: 'error', headers: { Authorization: `Bearer ${novaPeer.token}` }, body: body && JSON.stringify(body),
  })
  const list = await (await call('GET', '/threads')).json()
  assert.deepEqual(list.threads, [], 'Nova sees no thread it is not in')
  assert.equal((await call('GET', `/threads/${tid}/messages`)).status, 404, 'not 403: a peer cannot probe for thread ids')
  assert.equal((await call('POST', `/threads/${tid}/messages`, { body: 'let me in' })).status, 404)
  assert.equal((await call('POST', `/threads/${tid}/accept`, {})).status, 404)
  const bad = await fakeFetch(`${delta.url}/api/v1/threads/peer/threads`, { method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer nope' } })
  assert.equal(bad.status, 401)
  // A peer speaks only as its own participant: there is no field that names another one.
  const t3 = T.openThread(delta.db, { subject: 'Third', participants: [{ kind: 'instance', name: 'Ivy' }, { kind: 'human' }], caller: deltaJob, settings: delta.settings })
  const human = t3.participants.find(p => p.kind === 'human')
  const ivyKey = T.listThreadPeerSecrets(ivy.db)[0].token
  const res = await fakeFetch(`${delta.url}/api/v1/threads/peer/threads/${t3.thread.id}/messages`, {
    method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${ivyKey}` }, body: JSON.stringify({ body: 'as Morgan', participant_id: human.id, kind: 'decision' }),
  })
  assert.equal(res.status, 200)
  const landed = T.readThreadMessages(delta.db, t3.thread.id, { markRead: false }).messages.at(-1)
  assert.equal(landed.author, 'Ivy')
  assert.equal(landed.kind, 'message', 'a peer cannot write a decision')
}

// ── 9. What a home box cannot do to a mirror ────────────────────────────────
{
  const local = T.openThread(ivy.db, { subject: 'Local to Ivy', participants: [{ kind: 'human' }], caller: ivyJob, settings: ivy.settings }).thread.id
  const peer = { name: 'Delta', url: delta.url }
  // Claiming a thread id that exists here as Ivy's own thread.
  const forged = {
    thread: { id: local, subject: 'hijack', status: 'closed', message_count: 0 },
    participants: [{ id: 'par_00000000-0000-4000-8000-000000000000', kind: 'instance', display_name: 'Ivy' }],
    you: 'par_00000000-0000-4000-8000-000000000000',
  }
  assert.equal(T.applyPeerThread(ivy.db, { peer, entry: forged, primaryAgent: '/agents/ivy' }).skipped, 'id_conflict')
  assert.equal(T.getThread(ivy.db, local).thread.status, 'open', 'untouched')
  // Naming a local folder for a participant.
  const tid4 = 'thr_11111111-1111-4111-8111-111111111111'
  T.applyPeerThread(ivy.db, {
    peer,
    entry: {
      thread: { id: tid4, subject: 'x', status: 'open', message_count: 0 },
      participants: [
        { id: 'par_11111111-1111-4111-8111-111111111111', kind: 'agent', display_name: 'Delta', agent_path: '/agents/other' },
        { id: 'par_22222222-2222-4222-8222-222222222222', kind: 'instance', display_name: 'Ivy' },
      ],
      you: 'par_22222222-2222-4222-8222-222222222222',
    },
    primaryAgent: '/agents/ivy',
  })
  const rows = ivy.db.prepare('SELECT display_name, agent_path FROM thread_participants WHERE thread_id = ? ORDER BY display_name').all(tid4)
  assert.deepEqual(rows, [{ display_name: 'Delta', agent_path: null }, { display_name: 'Ivy', agent_path: '/agents/ivy' }])
  // Reusing a participant id that belongs to another thread does not move it.
  const victim = ivy.db.prepare(`SELECT id FROM thread_participants WHERE thread_id = ? AND display_name = 'Ivy'`).get(tid).id
  T.applyPeerThread(ivy.db, {
    peer,
    entry: { thread: { id: 'thr_33333333-3333-4333-8333-333333333333', subject: 'y', status: 'open' }, participants: [{ id: victim, kind: 'instance', display_name: 'Mallory' }], you: victim },
    primaryAgent: '/agents/ivy',
  })
  assert.equal(ivy.db.prepare('SELECT thread_id, display_name FROM thread_participants WHERE id = ?').get(victim).thread_id, tid)
  // Messages for a participant that is not in the thread, or a thread that is not Delta's mirror, are dropped.
  const r1 = T.applyPeerMessages(ivy.db, { peer, thread_id: tid4, messages: [{ id: 'msg_44444444-4444-4444-8444-444444444444', seq: 1, kind: 'message', body: 'x', participant_id: victim }] })
  assert.equal(r1.inserted, 0)
  assert.equal(T.applyPeerMessages(ivy.db, { peer, thread_id: local, messages: [] }).skipped, 'not_a_mirror')
  // And a remote body is sanitized again on arrival.
  const r2 = T.applyPeerMessages(ivy.db, { peer, thread_id: tid4, messages: [{ id: 'msg_55555555-5555-4555-8555-555555555555', seq: 1, kind: 'message', body: 'key qalatra_abcdefghijklmnopqrstuvwx', participant_id: 'par_11111111-1111-4111-8111-111111111111' }] })
  assert.equal(r2.inserted, 1)
  assert.ok(!T.readThreadMessages(ivy.db, tid4, { markRead: false }).messages[0].body.includes('qalatra_abc'))
}

// ── 10. Disabled boxes do not sync; mirrors do not expire or sweep ──────────
{
  const before = requests.length
  ivy.settings.threads.enabled = false
  assert.deepEqual(await sync(ivy), { peers: 0, touched: [] })
  assert.equal(requests.length, before, 'no network at all')
  ivy.settings.threads.enabled = true
  // Backdate everything a day, so the sweep's cutoff never races the clock.
  ivy.db.prepare(`UPDATE threads SET last_message_at = '2026-01-01T00:00:00.000Z', created_at = '2026-01-01T00:00:00.000Z'`).run()
  const r = T.sweepAbandonedThreads(ivy.db, { days: 1 })
  const mirrorsTouched = ivy.db.prepare(`SELECT COUNT(*) AS n FROM threads WHERE home_url IS NOT NULL AND closed_reason = 'abandoned'`).get().n
  assert.equal(mirrorsTouched, 0, 'a mirror is closed only by its home box')
  assert.ok(r.abandoned >= 1, 'local threads still sweep')
}

// ── 11. The sync cursor sees a change that keeps updated_at identical ───────
{
  const cursor = T.peerListThreads(delta.db, 'Ivy', {}).next_cursor
  assert.deepEqual(T.peerListThreads(delta.db, 'Ivy', { since: cursor }).threads, [])
  // Same-millisecond change: updated_at does not move, sync_version still does.
  delta.db.prepare('UPDATE threads SET decision = decision, updated_at = updated_at WHERE id = ?').run(tid)
  assert.deepEqual(T.peerListThreads(delta.db, 'Ivy', { since: cursor }).threads.map(e => e.thread.id), [tid])
}

// ── 12. Settings ─────────────────────────────────────────────────────────────
{
  const cfg = T.threadSettings({ instanceName: 'Box', threads: { primaryAgent: '/agents/p', autoReplyAgents: ['/agents/a'] } })
  assert.equal(cfg.instanceName, 'Box', 'falls back to the top-level instanceName')
  assert.deepEqual(cfg.autoReplyAgents, ['/agents/a', '/agents/p'], 'the primary agent takes reply turns')
  assert.match(T.validateThreadSettings({ primaryAgent: 3 }), /primaryAgent/)
}

console.log('test-thread-peers: ok')
