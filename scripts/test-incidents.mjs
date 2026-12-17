// Run with the Node binary that owns this checkout's better-sqlite3 ABI.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createHmac } from 'node:crypto'
import { initDbWorker, dbCall, closeDbWorker } from '../server/db-client.js'
import { classifyFailure, sweepIncidents, scrub } from '../server/incidents.js'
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
  assert.match(cards()[0].context, /5 failed/)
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
  assert.match(cards()[0].title, /Recovered/)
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
  console.log('Incident state, persistent delivery, recovery, probes, MCP, pause and redaction passed')
} finally {
  await closeDbWorker()
  db.close()
  rmSync(folder, { recursive: true, force: true })
}
