// Shared by the SQLite worker and MCP. No prompts, raw stdout or launch environment in this store.
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { askQuestion } from './questions.js'
import { sanitizeThreadBody } from './threads.js'

export function ensureIncidentSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_incidents (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, failure_class TEXT NOT NULL,
      first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, failures INTEGER NOT NULL,
      reminder_at TEXT, recovered_at TEXT, question_id TEXT, last_event TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS open_incidents ON job_incidents(source, failure_class) WHERE recovered_at IS NULL;
    CREATE TABLE IF NOT EXISTS job_failures (
      id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, job_id TEXT UNIQUE, event TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS failure_history ON job_failures(incident_id);
    CREATE TABLE IF NOT EXISTS incident_delivery (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL, payload TEXT NOT NULL, due INTEGER NOT NULL, tries INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS incident_probes (name TEXT PRIMARY KEY, next_at INTEGER NOT NULL);
  `)
}

export function classifyFailure({ error, status, terminatedBy, failureKind, output, exitCode }) {
  if (terminatedBy === 'oom' || failureKind === 'oom') return 'oom'
  if (status === 'timed_out' || terminatedBy === 'timeout') return 'timeout'
  if (
    /OAuth session expired|failed to authenticate|(?:model|anthropic|openai|api)[^\n]{0,70}\b401\b|401\b.*(?:authentication_error|unauthorized|invalid.*key)/i.test(
      error,
    )
  )
    return 'auth_expired'
  if (
    failureKind === 'launch_failed' ||
    /\bENOENT\b|command not found|failed to start agent/i.test(error) ||
    output === false
  )
    return 'launch_failed'
  if (output || (Number.isInteger(exitCode) && exitCode !== 0)) return 'agent_error'
  return 'other'
}

export function scrub(value, env = process.env, limit = 500) {
  let text = String(value ?? '')
    .split(/Launch diagnostics \(sanitized\):|\nCommand:|-----BEGIN /)[0]
    .slice(0, 4096)
  // Remove known values before shortening the error, including credentials with no vendor prefix.
  for (const [key, secret] of Object.entries(env)) {
    if (typeof secret !== 'string' || !secret) continue
    if (
      /secret|pass|token|auth|credential|cookie|key|dsn|webhook/i.test(key) ||
      (secret.length >= 8 && !/PATH|DIR|HOME|SHELL|PWD/.test(key))
    )
      text = text.replaceAll(secret, '[redacted]')
  }
  return sanitizeThreadBody(text)
    .body.replace(/(?:https?|postgres(?:ql)?|redis):\/\/\S+/gi, '[url]')
    .replace(
      /(?:\bBearer\s+|--(?:api[-_]?key|token|secret|password)\s+|\b[\w.-]*(?:token|secret|password|passphrase|key|authorization|cookie)\b["']?\s*[:=]\s*|\b[A-Za-z_]\w*=)[^\n]+/gi,
      '[redacted]',
    )
    .replace(/\b[A-Za-z0-9_+/.=-]{32,}/g, '[redacted]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, limit)
}

function hydrate(row) {
  return row && { ...row, status: row.recovered_at ? 'recovered' : 'open', last_event: JSON.parse(row.last_event) }
}
export function listIncidents(db, { status = 'open', limit = 100 } = {}) {
  const filter =
    status === 'all'
      ? ''
      : status === 'recovered'
        ? 'WHERE recovered_at IS NOT NULL'
        : 'WHERE recovered_at IS NULL'
  return db
    .prepare(
      `SELECT * FROM job_incidents ${filter} ORDER BY recovered_at IS NULL DESC, failure_class='auth_expired' DESC, last_seen DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 100)))
    .map(hydrate)
}
export function getIncident(db, id) {
  const row = hydrate(db.prepare('SELECT * FROM job_incidents WHERE id=?').get(id))
  if (!row) return null
  row.events = db
    .prepare('SELECT event FROM job_failures WHERE incident_id=? ORDER BY rowid DESC LIMIT 100')
    .all(id)
    .map(e => JSON.parse(e.event))
  return row
}
export function heartbeatStates(db, rows) {
  const open = db
    .prepare('SELECT source, first_seen FROM job_incidents WHERE recovered_at IS NULL ORDER BY first_seen')
    .all()
  return rows.map(h => {
    const since =
      open.find(i => i.source === 'heartbeat:' + h.id || ['box:claude', 'box:codex'].includes(i.source))
        ?.first_seen ?? null
    return { ...h, state: !h.active ? 'paused' : since ? 'failing' : 'ok', failing_since: since }
  })
}

function headline(event) {
  if (event.failure_class === 'auth_expired')
    return (event.runtime === 'codex' ? 'Codex' : 'Claude') + ' login expired on ' + event.box
  if (event.failure_class === 'auth_expiring') return 'Claude login expires soon on ' + event.box
  return 'Failed: ' + event.title + ' on ' + event.box
}
function card(db, row, event, state, now) {
  const recovery = state === 'recovered'
  const title = (recovery ? 'Recovered: ' + event.title + ' on ' + event.box : headline(event)).slice(0, 295)
  const context = [
    recovery ? 'A successful check or run resolved this incident at ' + now + '.' : null,
    !recovery && row.reminder_at ? 'Reminder — this incident is still open.' : null,
    !recovery && row.failure_class === 'auth_expired'
      ? 'Check the box login. Agents using this login cannot run.'
      : null,
    event.failure_class + ' · ' + row.failures + ' failed check' + (row.failures === 1 ? '' : 's'),
    'First seen ' + row.first_seen + ' · Last seen ' + row.last_seen,
    event.error ? '    ' + event.error.replaceAll('\n', '\n    ') : null,
    event.job_id ? 'Job log: /api/v1/agent-jobs/' + event.job_id : null,
  ]
    .filter(Boolean)
    .join('\n\n')
  const options = recovery
    ? [
        { id: 'dismiss', label: 'Dismiss' },
        { id: 'other', label: 'Something else' },
      ]
    : [
        { id: 'fix', label: "I'll fix it" },
        ...(event.heartbeat_id && !row.source.startsWith('box:')
          ? [{ id: 'pause', label: 'Pause this heartbeat' }]
          : []),
        { id: 'other', label: 'Something else' },
      ]
  // Internal replacement only. Public replaces remains restricted to draft message approvals.
  const replaces = row.question_id
  if (replaces) {
    const updated = db
      .prepare(
        `UPDATE questions SET title=?,context=?,options=?,job_id=?,updated_at=?,revision=revision+1
      WHERE id=? AND status='open' AND agent_path='qalatra:incidents'`,
      )
      .run(title, context, JSON.stringify(options), event.job_id, now, replaces)
    if (updated.changes || state === 'updated') return
  }
  const q = askQuestion(db, {
    asker: { agent_path: 'qalatra:incidents', agent_name: 'Qalatra', verified: 1, job_id: event.job_id },
    title,
    context,
    options,
    answer_type: 'single_choice',
    blocking: false,
    requires_human: false,
  })
  db.prepare('UPDATE job_incidents SET question_id=? WHERE id=?').run(q.id, row.id)
}

export function applyIncidentAnswer(db, q) {
  if (q?.agent_path !== 'qalatra:incidents' || q.answer?.choices?.[0] !== 'pause') return
  // Match an actual open incident, never a path or option supplied by a question author.
  const row = db
    .prepare(
      "SELECT source FROM job_incidents WHERE question_id=? AND recovered_at IS NULL AND source LIKE 'heartbeat:%'",
    )
    .get(q.id)
  if (row)
    db.prepare("UPDATE heartbeats SET active=0, updated_at=datetime('now') WHERE id=?").run(row.source.slice(10))
}

function publish(db, id, state, settings, now, includeCard = true) {
  const row = hydrate(db.prepare('SELECT * FROM job_incidents WHERE id=?').get(id))
  const event = row.last_event
  const config = settings.jobAlerts ?? {}
  if (includeCard && config.questions !== false) card(db, row, event, state, now)
  const payload = JSON.stringify({
    ...event,
    incident_id: id,
    state,
    count: row.failures,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
    at: now,
  })
  const enqueue = channel =>
    db
      .prepare('INSERT INTO incident_delivery(id,channel,payload,due) VALUES (?,?,?,?)')
      .run(randomUUID(), channel, payload, Date.parse(now))
  if (
    config.webhook !== false &&
    process.env.QALATRA_ALERT_WEBHOOK_URL &&
    process.env.QALATRA_ALERT_WEBHOOK_SECRET
  )
    enqueue('webhook')
  if (state !== 'updated' && config.push !== false && process.env.QALATRA_ALERT_EXPO_TOKENS) enqueue('push')
}

function remind(db, row, settings, now, withUpdate = false) {
  const cfg = settings.jobAlerts ?? {}
  if (row.reminder_at || row.recovered_at) return
  const enoughFailures = row.failures >= Math.max(1, Number(cfg.reminderRuns) || 3)
  const old =
    Date.parse(now) - Date.parse(row.first_seen) >= Math.max(0.01, Number(cfg.reminderHours) || 6) * 3600000
  if (!enoughFailures && !old) return
  db.prepare('UPDATE job_incidents SET reminder_at=? WHERE id=?').run(now, row.id)
  if (!withUpdate) publish(db, row.id, 'reminder', settings, now)
  return true
}

export function sweepIncidents(db, settings, now = new Date().toISOString()) {
  return db
    .transaction(() => {
      for (const row of db
        .prepare('SELECT * FROM job_incidents WHERE recovered_at IS NULL AND reminder_at IS NULL')
        .all())
        remind(db, row, settings, now)
      return db
        .prepare('SELECT * FROM incident_delivery WHERE due<=? ORDER BY rowid LIMIT 25')
        .all(Date.parse(now))
    })
    .immediate()
}

export function recordOutcome(db, input, settings = {}, now = new Date().toISOString()) {
  const { heartbeat_id, agent_path, job_id, runtime } = input
  const origin = heartbeat_id ? 'heartbeat:' + heartbeat_id : 'agent:' + agent_path
  const login = runtime === 'codex' ? 'box:codex' : 'box:claude'
  const source =
    input.failure_class === 'auth_expired'
      ? login
      : input.failure_class === 'auth_expiring'
        ? 'box:expiry'
        : origin
  if (input.status === 'done') {
    for (const row of db.prepare('SELECT * FROM job_incidents WHERE recovered_at IS NULL').all()) {
      const last = JSON.parse(row.last_event)
      const sameLogin =
        row.source === login &&
        (input.probe ||
          runtime === 'claude' ||
          runtime === 'codex' ||
          (runtime === last.runtime && last.agent_path === agent_path)) &&
        (last.profile ?? null) === (input.profile ?? null)
      // A status check may only clear a failed real login if the check can verify it.
      if (
        input.probe &&
        row.source === 'box:claude' &&
        db.prepare('SELECT 1 FROM job_failures WHERE incident_id=? AND job_id IS NOT NULL LIMIT 1').get(row.id)
      )
        continue
      if (row.source !== origin && !sameLogin && !(input.probe && input.renewed && row.source === 'box:expiry'))
        continue
      db.prepare('UPDATE job_incidents SET recovered_at=? WHERE id=?').run(now, row.id)
      publish(db, row.id, 'recovered', settings, now)
    }
    return
  }
  if (!['failed', 'timed_out'].includes(input.status)) return
  if (job_id && db.prepare('SELECT 1 FROM job_failures WHERE job_id=?').get(job_id)) return
  const event = {
    runtime: runtime ?? 'claude',
    job_id: job_id ?? null,
    heartbeat_id: heartbeat_id ?? null,
    task_id: input.task_id ?? null,
    agent_path: agent_path ?? null,
    box: scrub(settings.instanceName || hostname(), process.env, 80),
    title: scrub(input.title || basename(agent_path || 'Claude login'), process.env, 160),
    started_at: input.started_at ?? null,
    completed_at: input.completed_at ?? now,
    failure_class: input.failure_class,
    error: scrub(input.error),
    profile: input.profile ?? null,
  }
  const previous = db
    .prepare('SELECT id FROM job_incidents WHERE source=? AND failure_class=? AND recovered_at IS NULL')
    .get(source, input.failure_class)
  const id = previous?.id ?? randomUUID()
  const json = JSON.stringify(event)
  if (previous)
    db.prepare('UPDATE job_incidents SET failures=failures+1,last_seen=?,last_event=? WHERE id=?').run(
      now,
      json,
      id,
    )
  else
    db.prepare(
      'INSERT INTO job_incidents(id,source,failure_class,first_seen,last_seen,failures,last_event) VALUES (?,?,?,?,?,1,?)',
    ).run(id, source, input.failure_class, now, now, json)
  db.prepare('INSERT INTO job_failures(id,incident_id,job_id,event) VALUES (?,?,?,?)').run(
    randomUUID(),
    id,
    event.job_id,
    json,
  )
  const row = db.prepare('SELECT * FROM job_incidents WHERE id=?').get(id)
  const escalated = remind(db, row, settings, now, true)
  publish(db, id, previous ? 'updated' : 'opened', settings, now)
  if (escalated) {
    const acknowledged = db
      .prepare("SELECT 1 FROM questions WHERE id=? AND status='answered'")
      .get(row.question_id)
    publish(db, id, 'reminder', settings, now, Boolean(acknowledged))
  }
}

export function recordProbe(db, check, settings, now = new Date().toISOString()) {
  const probe = { probe: true, title: 'Claude login', runtime: 'claude' }
  db.transaction(() => {
    if (!check.expired)
      recordOutcome(db, { ...probe, status: 'done', renewed: check.known && !check.expiresSoon }, settings, now)
    // Keep a real job's log and profile on the card when the unattended check agrees.
    if (
      check.expired &&
      db
        .prepare(
          `SELECT 1 FROM job_incidents i JOIN job_failures f ON f.incident_id=i.id
      WHERE i.source='box:claude' AND i.recovered_at IS NULL AND f.job_id IS NOT NULL LIMIT 1`,
        )
        .get()
    )
      return
    if (check.expired || check.expiresSoon)
      recordOutcome(
        db,
        {
          ...probe,
          status: 'failed',
          failure_class: check.expired ? 'auth_expired' : 'auth_expiring',
          error: check.expired
            ? 'The login check found no valid Claude session.'
            : 'Renew this login within 14 days to keep scheduled work running.',
        },
        settings,
        now,
      )
  }).immediate()
}

export function recordJob(db, id, details, settings) {
  const job = db
    .prepare(
      `SELECT j.id AS job_id,j.agent_path,j.task_id,j.heartbeat_id,j.runtime,j.claude_profile AS profile,
    j.started_at,j.completed_at,j.status,COALESCE(h.title,t.title) AS title
    FROM agent_jobs j LEFT JOIN heartbeats h ON h.id=j.heartbeat_id LEFT JOIN tasks t ON t.id=j.task_id WHERE j.id=?`,
    )
    .get(id)
  if (job) recordOutcome(db, { ...job, ...details }, settings)
}

export function finishDelivery(db, id, ok) {
  if (ok) db.prepare('DELETE FROM incident_delivery WHERE id=?').run(id)
  else
    db.prepare(
      'UPDATE incident_delivery SET tries=tries+1,due=?+min(3600000,30000*(1<<min(tries,7))) WHERE id=?',
    ).run(Date.now(), id)
}
