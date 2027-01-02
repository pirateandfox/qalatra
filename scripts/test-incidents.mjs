// Run with the Node binary that owns this checkout's better-sqlite3 ABI.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createHash, createHmac } from 'node:crypto'
import { initDbWorker, dbCall, closeDbWorker } from '../server/db-client.js'
import { classifyFailure, plainReason, sweepIncidents, scrub } from '../server/incidents.js'
import { delegateAnswer, returnOverdueQuestions } from '../server/questions.js'
import { probeLogin, deliverIncident } from '../server/incident-monitor.js'
import { buildAgentEnv, finishAgentJobSafely } from '../server/workers.js'

const folder = mkdtempSync(join(tmpdir(), 'qalatra-incident-'))
process.env.TASKOS_DB_DIR = folder
process.env.TASKOS_SETTINGS_FILE = join(folder, 'settings.json')
writeFileSync(process.env.TASKOS_SETTINGS_FILE, JSON.stringify({ instanceName: 'Example' }))
process.env.QALATRA_ALERT_WEBHOOK_SECRET = 'example-webhook-private-key'
process.env.QALATRA_ALERT_WEBHOOK_URL = 'https://example.invalid/hooks'
process.env.QALATRA_ALERT_EXPO_TOKENS = 'device-1'
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'example-login-private-value'
// A delegate is configured for the whole run, so "off by default" is checked with one present.
const delegate = { name: 'Assistant', principal: 'Example Owner', token_id: 'example-token-id' }
process.env.QALATRA_DELEGATES = JSON.stringify([
  {
    name: delegate.name,
    principal: delegate.principal,
    sha256: createHash('sha256').update('example-delegate-key').digest('hex'),
    agent_paths: ['/example/assistant'],
  },
])
assert.equal(plainReason({ failure_class: 'timeout' }), 'it ran out of time')
assert.equal(plainReason({ failure_class: 'agent_error', error: 'Claude usage limit reached' }), 'it hit a usage limit')
assert.equal(plainReason({ failure_class: 'agent_error', error: 'API Error: 429' }), 'it hit a usage limit')
assert.equal(plainReason({ failure_class: 'oom' }), 'it ran out of memory')
assert.equal(plainReason({ failure_class: 'launch_failed', error: 'ENOENT' }), "it couldn't start")
assert.equal(plainReason({ failure_class: 'agent_error', error: 'boom' }), 'it stopped with an error')
const auth = 'Failed to authenticate: OAuth session expired and could not be refreshed'
assert.equal(classifyFailure({ error: auth, output: false }), 'auth_expired')
assert.equal(classifyFailure({ error: 'API Error: 401' }), 'auth_expired')
assert.equal(classifyFailure({ error: 'bad', output: false }), 'launch_failed')
assert.equal(classifyFailure({ output: true }), 'agent_error')
assert.equal(classifyFailure({ status: 'timed_out' }), 'timeout')
assert.equal(classifyFailure({ terminatedBy: 'oom' }), 'oom')
assert.equal(classifyFailure({}), 'other')
assert.equal(scrub('Authorization: Bearer never-reveal').includes('never-reveal'), false)
const env = buildAgentEnv({}, {}, '/bin/sh')
assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN)
assert.equal(env.QALATRA_ALERT_WEBHOOK_SECRET, undefined)
const probe = async info =>
  probeLogin({}, {}, async (binary, args) => {
    assert.deepEqual(args, ['auth', 'status', '--json'])
    return { stdout: JSON.stringify(info) }
  })
assert.deepEqual(await probe({ loggedIn: true, loginExpiresAt: Date.now() + 86400000 }), {
  expired: false,
  expiresSoon: true,
  known: true,
})
assert.equal(
  await probeLogin({}, {}, async () => {
    throw Error('ENOENT')
  }),
  null,
)
const attempted = []
const missingOnPath = async (binary, args) => {
  attempted.push(binary)
  assert.deepEqual(args, ['auth', 'status', '--json'])
  if (binary === join(folder, '.local', 'bin', 'claude')) return { stdout: '{"loggedIn":false}' }
  throw Object.assign(new Error('missing'), { code: 'ENOENT' })
}
assert.deepEqual(await probeLogin({}, { HOME: folder }, missingOnPath), { expired: true })
assert.deepEqual(attempted, ['claude', join(folder, '.local', 'bin', 'claude')])
attempted.length = 0
assert.equal(await probeLogin({ claudeBin: 'custom' }, { HOME: folder }, missingOnPath), null)
assert.deepEqual(attempted, ['custom'])
attempted.length = 0
assert.deepEqual(await probeLogin({}, { HOME: folder }, async binary => {
  attempted.push(binary)
  throw Object.assign(new Error('logged out'), { code: 1, stderr: 'Not logged in' })
}), { expired: true })
assert.deepEqual(attempted, ['claude'])
await initDbWorker(folder)
const db = new Database(join(folder, 'tasks.db'))
try {
  const { handlers } = await import('../mcp/tools/heartbeats.js')
  for (const id of ['A', 'B'])
    db.prepare('INSERT INTO heartbeats(id,title,agent_path,prompt) VALUES (?,?,?,?)').run(
      id,
      'Watch ' + id,
      '/example/' + id,
      'sensitive prompt',
    )
  const run = async (id, h, status, err, runtime = 'claude') => {
    db.prepare(
      "INSERT INTO agent_jobs(id,heartbeat_id,agent_path,prompt,status,started_at,runtime) VALUES (?,?,?,'sensitive prompt','running',datetime('now'),?)",
    ).run(id, h, '/example/' + h, runtime)
    await finishAgentJobSafely({
      job: { id, agent_path: '/example/' + h },
      dbCall,
      status,
      result: err,
      sessionId: null,
      notify: () => {},
      failureInfo: { output: true, env: { ...env, DEPLOY_PASSWORD: 'session-secret' } },
    })
  }
  const events = channel =>
    db
      .prepare('SELECT payload FROM incident_delivery WHERE channel=? ORDER BY rowid')
      .all(channel)
      .map(r => JSON.parse(r.payload))
  for (let i = 1; i <= 5; i++)
    await run(
      'job' + i,
      'A',
      'failed',
      'Error session-secret ' +
        env.CLAUDE_CODE_OAUTH_TOKEN +
        '\nTOKEN=secret-pair\nLaunch diagnostics (sanitized):\nsecret-command',
    )
  const [open] = handlers.list_incidents()
  assert.equal(open.failures, 5)
  assert.equal(open.last_event.box, 'Example')
  assert.equal(handlers.get_incident({ id: open.id }).events.length, 5)
  assert.equal(handlers.list_heartbeats().find(h => h.id === 'A').state, 'failing')
  const cards = () => db.prepare('SELECT * FROM questions').all()
  assert.equal(cards().length, 1)
  assert.equal(cards()[0].revision, 5)
  assert.equal(cards()[0].requires_human, 0)
  assert.equal(cards()[0].blocking, 0)
  assert.equal(cards()[0].title, "Didn't finish: Watch A")
  assert.match(cards()[0].context, /^It stopped with an error\./)
  assert.match(cards()[0].context, /It will run again by itself/)
  assert.match(cards()[0].context, /Qalatra raised this card/)
  assert.match(cards()[0].context, /failed 5 times/)
  // The log-like parts are kept, but out of the card's own text.
  assert.doesNotMatch(cards()[0].context, /api\/v1|agent_error|job5/)
  assert.match(cards()[0].details, /Failure class: agent_error/)
  assert.match(cards()[0].details, /Job: job5/)
  assert.deepEqual(
    JSON.parse(cards()[0].options).map(o => o.id),
    ['run_again', 'pause', 'dismiss'],
  )
  assert.equal(cards()[0].addressed_to, null)
  assert.equal(cards()[0].job_id, 'job5')
  assert.deepEqual(
    events('webhook').map(e => e.state),
    ['opened', 'updated', 'updated', 'reminder', 'updated', 'updated'],
  )
  assert.deepEqual(
    events('push').map(e => e.state),
    ['opened', 'reminder'],
  )
  const payload = JSON.stringify([events('webhook'), cards(), handlers.get_incident({ id: open.id })])
  for (const secret of [
    'session-secret',
    env.CLAUDE_CODE_OAUTH_TOKEN,
    'secret-pair',
    'secret-command',
    'sensitive prompt',
    process.env.QALATRA_ALERT_WEBHOOK_SECRET,
  ])
    assert.ok(!payload.includes(secret))
  const item = db.prepare("SELECT * FROM incident_delivery WHERE channel='webhook' LIMIT 1").get()
  await deliverIncident(item, process.env, async (url, opts) => {
    assert.equal(
      opts.headers['x-qalatra-signature'],
      'sha256=' +
        createHmac('sha256', process.env.QALATRA_ALERT_WEBHOOK_SECRET).update(item.payload).digest('hex'),
    )
    assert.equal(opts.redirect, 'error')
    return { ok: true }
  })
  await closeDbWorker()
  await initDbWorker(folder)
  await run('fixed', 'A', 'done', 'ok')
  assert.deepEqual(handlers.list_incidents(), [])
  assert.equal(events('webhook').at(-1).state, 'recovered')
  assert.equal(cards().length, 1)
  assert.match(cards()[0].title, /^Working again: Watch A/)
  await run('again', 'A', 'failed', 'second incident')
  assert.notEqual(handlers.list_incidents()[0].id, open.id)
  assert.equal(cards().length, 2)
  const q = handlers.list_incidents()[0].question_id
  await dbCall('answerQuestionDb', q, { choices: ['pause'] })
  assert.equal((await dbCall('listHeartbeats')).find(h => h.id === 'A').state, 'paused')
  await run('fixed2', 'A', 'done', 'ok')
  await run('auth1', 'A', 'failed', auth)
  await run('auth2', 'B', 'failed', auth)
  assert.equal(handlers.list_incidents().length, 1)
  assert.equal(handlers.list_incidents()[0].failures, 2)
  assert.equal(handlers.list_incidents()[0].failure_class, 'auth_expired')
  await dbCall('incidentProbe', await probe({ loggedIn: false }))
  assert.equal(handlers.list_incidents()[0].last_event.job_id, 'auth2')
  await run('codex-fail', 'B', 'failed', auth, 'codex')
  assert.equal(handlers.list_incidents().length, 2)
  await run('other', 'B', 'done', 'ok', 'codex')
  assert.equal(handlers.list_incidents().length, 1)
  await run('restored', 'B', 'done', 'ok')
  assert.equal(handlers.list_incidents().length, 0)
  assert.equal(await dbCall('claimLoginProbe', 21600000), true)
  assert.equal(await dbCall('claimLoginProbe', 21600000), false)
  await dbCall('incidentProbe', await probe({ loggedIn: false }))
  const [only] = handlers.list_incidents()
  assert.equal(only.failure_class, 'auth_expired')
  assert.equal(only.last_event.job_id, null)
  const time = new Date(Date.now() + 7 * 3600000).toISOString()
  sweepIncidents(db, {}, time)
  sweepIncidents(db, {}, time)
  assert.equal(events('webhook').filter(e => e.incident_id === only.id && e.state === 'reminder').length, 1)
  await dbCall('incidentProbe', await probe({ loggedIn: true }))
  assert.equal(handlers.list_incidents().length, 0)

  // ── Failures clear with the work ────────────────────────────────────────────
  const work = join(folder, 'agent')
  mkdirSync(work)
  const settings = jobAlerts =>
    writeFileSync(process.env.TASKOS_SETTINGS_FILE, JSON.stringify({ instanceName: 'Example', jobAlerts }))
  const addTask = (id, { orchestrator = null, agentPath = work } = {}) =>
    db
      .prepare('INSERT INTO tasks(id,title,agent_path,orchestrator) VALUES (?,?,?,?)')
      .run(id, 'Task ' + id, agentPath, orchestrator)
  const runTask = async (id, taskId, status = 'failed', agentPath = work) => {
    db.prepare(
      "INSERT INTO agent_jobs(id,task_id,agent_path,prompt,status,started_at,runtime) VALUES (?,?,?,'sensitive prompt','running',datetime('now'),'claude')",
    ).run(id, taskId, agentPath)
    await finishAgentJobSafely({
      job: { id, agent_path: agentPath },
      dbCall,
      status,
      result: status === 'done' ? 'ok' : 'boom',
      sessionId: null,
      notify: () => {},
      failureInfo: { output: true, env },
    })
  }
  const incident = source => db.prepare('SELECT * FROM job_incidents WHERE source=? ORDER BY rowid DESC').get(source)
  const cardFor = source => db.prepare('SELECT * FROM questions WHERE id=?').get(incident(source).question_id)
  const optionIds = source => JSON.parse(cardFor(source).options).map(o => o.id)
  const states = (channel, source) =>
    events(channel)
      .filter(e => e.incident_id === incident(source).id)
      .map(e => e.state)
  const queued = column => id =>
    db.prepare(`SELECT COUNT(*) AS n FROM agent_jobs WHERE ${column}=? AND status='queued'`).get(id).n
  const later = hours => new Date(Date.now() + hours * 3600000).toISOString()
  const forPerson = async () => (await dbCall('listQuestionsDb', { status: 'open' })).questions.map(q => q.id)

  for (const id of ['t1', 't2', 't3', 't4']) {
    addTask(id)
    await runTask('fail-' + id, id)
  }
  // Four tasks in one folder are four failures, each with its own card and its task on it.
  for (const id of ['t1', 't2', 't3', 't4']) {
    assert.equal(cardFor('task:' + id).status, 'open')
    assert.equal(cardFor('task:' + id).task_id, id)
    assert.equal(cardFor('task:' + id).title, "Didn't finish: Task " + id)
    assert.match(cardFor('task:' + id).context, /It won't run again by itself/)
    assert.deepEqual(optionIds('task:' + id), ['run_again', 'dismiss'])
    assert.equal(cardFor('task:' + id).addressed_to, null)
  }
  const cardCount = cards().length
  assert.deepEqual(await dbCall('completeTask', 't1'), { ok: true })
  await dbCall('updateTask', 't2', { status: 'archived' })
  await dbCall('deleteTask', 't3')
  for (const id of ['t1', 't2', 't3']) {
    assert.equal(incident('task:' + id).closed_reason, 'task_closed')
    assert.ok(incident('task:' + id).recovered_at)
    assert.equal(cardFor('task:' + id).status, 'withdrawn')
    // No "Recovered" card and no push for it; a webhook receiver still sees it close.
    assert.deepEqual(states('push', 'task:' + id), ['opened'])
    assert.deepEqual(states('webhook', 'task:' + id), ['opened', 'recovered'])
    assert.equal(
      events('webhook').find(e => e.incident_id === incident('task:' + id).id && e.state === 'recovered').closed_reason,
      'task_closed',
    )
  }
  assert.equal(cards().length, cardCount)
  assert.equal(incident('task:t4').recovered_at, null)
  assert.equal(cardFor('task:t4').status, 'open')
  // A job that finishes recovers its own task's failure and no other.
  addTask('t4b')
  await runTask('fail-t4b', 't4b')
  await runTask('ok-t4b', 't4b', 'done')
  assert.ok(incident('task:t4b').recovered_at)
  assert.equal(incident('task:t4b').closed_reason, null)
  assert.equal(incident('task:t4').recovered_at, null)

  // A run that ends badly after its task was already completed raises nothing.
  addTask('t4c')
  await dbCall('completeTask', 't4c')
  await runTask('fail-t4c', 't4c')
  assert.equal(incident('task:t4c'), undefined)
  assert.equal(cards().length, cardCount + 1) // only t4b's card was added since

  // An incident opened before failures were kept per task: its own history decides.
  addTask('t5')
  addTask('t6')
  const legacyEvent = taskId => JSON.stringify({ title: 'Task', box: 'Example', failure_class: 'agent_error', task_id: taskId, agent_path: work })
  db.prepare(
    "INSERT INTO job_incidents(id,source,failure_class,first_seen,last_seen,failures,last_event) VALUES ('legacy',?,'agent_error',?,?,2,?)",
  ).run('agent:' + work, later(0), later(0), legacyEvent('t6'))
  for (const id of ['t5', 't6'])
    db.prepare('INSERT INTO job_failures(id,incident_id,job_id,event) VALUES (?,?,?,?)').run('legacy-' + id, 'legacy', 'old-' + id, legacyEvent(id))
  await dbCall('completeTask', 't5')
  assert.equal(incident('agent:' + work).recovered_at, null)
  await dbCall('completeTask', 't6')
  assert.equal(incident('agent:' + work).closed_reason, 'task_closed')
  // A job with no task in a folder that is gone clears; one whose folder is still there stays.
  await runTask('loose-gone', null, 'failed', '/example/removed')
  await runTask('loose-here', null, 'failed', work)
  assert.deepEqual(optionIds('agent:' + work), ['dismiss'])
  sweepIncidents(db, {}, later(0))
  assert.equal(incident('agent:/example/removed').closed_reason, 'agent_removed')
  assert.equal(incident('agent:' + work).recovered_at, null)
  await dbCall('answerQuestionDb', incident('agent:' + work).question_id, { choices: ['dismiss'] })

  // A heartbeat that is turned off sends no reminder; one that is deleted takes its card with it.
  db.prepare('INSERT INTO heartbeats(id,title,agent_path,prompt) VALUES (?,?,?,?)').run('C', 'Watch C', '/example/C', 'sensitive prompt')
  await run('fail-C', 'C', 'failed', 'boom')
  assert.deepEqual(optionIds('heartbeat:C'), ['run_again', 'pause', 'dismiss'])
  await dbCall('toggleHeartbeat', 'C')
  sweepIncidents(db, {}, later(7))
  assert.deepEqual(states('webhook', 'heartbeat:C'), ['opened'])
  assert.equal(cardFor('heartbeat:C').status, 'open')
  await dbCall('deleteHeartbeat', 'C')
  assert.equal(incident('heartbeat:C').closed_reason, 'heartbeat_deleted')
  assert.equal(cardFor('heartbeat:C').status, 'withdrawn')
  assert.deepEqual(states('push', 'heartbeat:C'), ['opened'])

  // ── Dismiss: quiet until a job fails again ──────────────────────────────────
  // (The sweep above already sent task t4's reminder, its card being open and seven hours old.)
  assert.deepEqual(states('webhook', 'task:t4'), ['opened', 'reminder'])
  addTask('t7')
  await runTask('fail-t7', 't7')
  const dismissed = incident('task:t7').question_id
  await dbCall('answerQuestionDb', dismissed, { choices: ['dismiss'] })
  assert.ok(incident('task:t7').dismissed_at)
  assert.equal(incident('task:t7').recovered_at, null) // still failing, and still listed as such
  sweepIncidents(db, {}, later(7))
  assert.deepEqual(states('webhook', 'task:t7'), ['opened'])
  assert.deepEqual(states('push', 'task:t7'), ['opened'])
  await runTask('fail-t7-again', 't7')
  assert.notEqual(incident('task:t7').question_id, dismissed)
  assert.equal(cardFor('task:t7').status, 'open')
  assert.equal(incident('task:t7').dismissed_at, null)
  assert.match(cardFor('task:t7').context, /failed 2 times/)
  assert.deepEqual(states('webhook', 'task:t7'), ['opened', 'opened'])
  assert.deepEqual(states('push', 'task:t7'), ['opened', 'opened'])
  // The card's own Dismiss button (a withdrawal, as older apps send it) means the same.
  await dbCall('withdrawQuestionDb', incident('task:t7').question_id, 'Dismissed by the owner')
  assert.ok(incident('task:t7').dismissed_at)
  sweepIncidents(db, {}, later(14))
  assert.deepEqual(states('webhook', 'task:t7'), ['opened', 'opened'])
  // A dismissed login card is not raised again by the next failed login check.
  await dbCall('incidentProbe', await probe({ loggedIn: false }))
  const loginCard = incident('box:claude').question_id
  assert.equal(cardFor('box:claude').requires_human, 1)
  assert.match(cardFor('box:claude').context, /Sign in again on Example/)
  assert.deepEqual(optionIds('box:claude'), ['dismiss'])
  await dbCall('answerQuestionDb', loginCard, { choices: ['dismiss'] })
  await dbCall('incidentProbe', await probe({ loggedIn: false }))
  assert.equal(incident('box:claude').question_id, loginCard)
  assert.equal(incident('box:claude').failures, 2)
  await dbCall('incidentProbe', await probe({ loggedIn: true }))

  // ── Run it again: one press, one job ────────────────────────────────────────
  addTask('t8')
  await runTask('fail-t8', 't8')
  const rerun = incident('task:t8').question_id
  const answered = await dbCall('answerQuestionDb', rerun, { choices: ['run_again'] })
  assert.equal(answered.answer.incident_result, 'A new run is queued.')
  assert.equal(queued('task_id')('t8'), 1)
  assert.deepEqual(await dbCall('applyIncidentAnswerDb', rerun), { already: true })
  await assert.rejects(dbCall('answerQuestionDb', rerun, { choices: ['run_again'] }))
  assert.equal(queued('task_id')('t8'), 1)
  assert.equal(
    db.prepare("SELECT user_message FROM agent_jobs WHERE task_id='t8' AND status='queued'").get().user_message,
    'The previous run did not finish. Pick up where it stopped and finish the task.',
  )
  sweepIncidents(db, {}, later(7))
  assert.deepEqual(states('webhook', 'task:t8'), ['opened']) // an answered card needs no reminder
  // A task that already has a run waiting queues nothing more.
  addTask('t9')
  await runTask('fail-t9', 't9')
  db.prepare("INSERT INTO agent_jobs(id,task_id,agent_path,prompt,status) VALUES ('waiting-t9','t9',?,'p','queued')").run(work)
  const skipped = await dbCall('answerQuestionDb', incident('task:t9').question_id, { choices: ['run_again'] })
  assert.match(skipped.answer.incident_result, /Nothing was queued/)
  assert.equal(queued('task_id')('t9'), 1)
  // Not offered where it is not safe: a task an outside orchestrator runs, or one with a run waiting.
  addTask('t10', { orchestrator: 'example-orchestrator' })
  await runTask('fail-t10', 't10')
  assert.deepEqual(optionIds('task:t10'), ['dismiss'])
  assert.match(cardFor('task:t10').context, /up to the system that schedules it/)
  await runTask('fail-t9-again', 't9')
  assert.deepEqual(optionIds('task:t9'), ['dismiss'])
  // A heartbeat runs again the same way.
  await run('fail-B', 'B', 'failed', 'boom')
  await dbCall('answerQuestionDb', incident('heartbeat:B').question_id, { choices: ['run_again'] })
  assert.equal(queued('heartbeat_id')('B'), 1)
  db.prepare("DELETE FROM agent_jobs WHERE status='queued'").run()

  // ── An agent first ──────────────────────────────────────────────────────────
  // Off by default: a delegate has been configured for this whole run and no card was addressed.
  assert.equal(cards().filter(c => c.addressed_to).length, 0)
  settings({ agentFirst: 'assistant' })
  addTask('t11')
  await runTask('fail-t11', 't11')
  const routed = cardFor('task:t11')
  assert.equal(routed.addressed_to, 'Assistant')
  assert.equal(routed.requires_human, 0)
  assert.ok(!(await forPerson()).includes(routed.id))
  // The push waits while the agent has the card. The webhook does not.
  assert.deepEqual(states('push', 'task:t11'), [])
  assert.deepEqual(states('webhook', 'task:t11'), ['opened'])
  sweepIncidents(db, { jobAlerts: { agentFirst: 'assistant' } }, later(3))
  assert.deepEqual(states('push', 'task:t11'), [])
  assert.deepEqual(states('webhook', 'task:t11'), ['opened']) // no reminder either while it is with the agent
  // Four hours unanswered: it comes back to the person, and the push goes out once.
  const returned = returnOverdueQuestions(db, { at: Date.now() + 4 * 3600000 + 60000 }).map(q => q.id)
  assert.ok(returned.includes(routed.id))
  assert.ok((await forPerson()).includes(routed.id))
  sweepIncidents(db, { jobAlerts: { agentFirst: 'assistant', reminderHours: 100 } }, later(0))
  sweepIncidents(db, { jobAlerts: { agentFirst: 'assistant', reminderHours: 100 } }, later(0))
  assert.deepEqual(states('push', 'task:t11'), ['opened'])
  // The agent deals with it: its answer is acted on, and the person is never pushed.
  addTask('t12')
  await runTask('fail-t12', 't12')
  const handledByAgent = cardFor('task:t12')
  assert.equal(handledByAgent.addressed_to, 'Assistant')
  delegateAnswer(db, handledByAgent.id, { delegate, actor: {}, choices: ['run_again'] })
  assert.ok((await dbCall('applyIncidentAnswerDb', handledByAgent.id)).queued_job_id)
  await dbCall('applyIncidentAnswerDb', handledByAgent.id)
  assert.equal(queued('task_id')('t12'), 1)
  sweepIncidents(db, { jobAlerts: { reminderHours: 100 } }, later(0))
  assert.deepEqual(states('push', 'task:t12'), [])
  // Pausing a schedule stays with the person, even on a card the agent was sent.
  db.prepare('INSERT INTO heartbeats(id,title,agent_path,prompt) VALUES (?,?,?,?)').run('D', 'Watch D', '/example/D', 'sensitive prompt')
  await run('fail-D', 'D', 'failed', 'boom')
  assert.equal(cardFor('heartbeat:D').addressed_to, 'Assistant')
  assert.throws(
    () => delegateAnswer(db, cardFor('heartbeat:D').id, { delegate, actor: {}, choices: ['pause'] }),
    /Only the person pauses a heartbeat/,
  )
  assert.equal((await dbCall('listHeartbeats')).find(h => h.id === 'D').state, 'failing')
  // The agent's own failure goes to the person, by its configured folder or by its name.
  addTask('t13', { agentPath: '/example/assistant/inbox' })
  await runTask('fail-t13', 't13', 'failed', '/example/assistant/inbox')
  assert.equal(cardFor('task:t13').addressed_to, null)
  addTask('t14', { agentPath: '/example/elsewhere/Assistant' })
  await runTask('fail-t14', 't14', 'failed', '/example/elsewhere/Assistant')
  assert.equal(cardFor('task:t14').addressed_to, null)
  // Logins always go straight to the person, and only the person can answer them.
  await dbCall('incidentProbe', await probe({ loggedIn: false }))
  assert.equal(cardFor('box:claude').addressed_to, null)
  assert.equal(cardFor('box:claude').requires_human, 1)
  await dbCall('incidentProbe', await probe({ loggedIn: true, loginExpiresAt: Date.now() + 86400000 }))
  assert.equal(cardFor('box:expiry').addressed_to, null)
  assert.equal(cardFor('box:expiry').requires_human, 1)
  assert.match(cardFor('box:expiry').title, /login expires soon/)
  await run('auth-routed', 'B', 'failed', auth)
  assert.equal(incident('box:claude').recovered_at, null)
  assert.equal(cardFor('box:claude').addressed_to, null)
  assert.equal(cardFor('box:claude').requires_human, 1)
  // A name this server does not accept as a delegate: the person, as if the setting were off.
  settings({ agentFirst: 'Nobody' })
  addTask('t15')
  await runTask('fail-t15', 't15')
  assert.equal(cardFor('task:t15').addressed_to, null)
  assert.deepEqual(states('push', 'task:t15'), ['opened'])
  // Nothing private reached a card, its details or a payload on the way.
  const everything = JSON.stringify([events('webhook'), events('push'), cards()])
  for (const secret of ['session-secret', env.CLAUDE_CODE_OAUTH_TOKEN, 'sensitive prompt', 'example-delegate-key'])
    assert.ok(!everything.includes(secret))
  console.log(
    'Incident state, persistent delivery, recovery, probes, MCP, pause, redaction, clearing, dismiss, re-run and routing passed',
  )
} finally {
  await closeDbWorker()
  db.close()
  rmSync(folder, { recursive: true, force: true })
}
