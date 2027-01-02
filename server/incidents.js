// Shared by the SQLite worker and MCP. No prompts, raw stdout or launch environment in this store.
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { existsSync } from 'node:fs'
import { basename, sep } from 'node:path'
import { askQuestion, matchAddressee } from './questions.js'
import { sanitizeThreadBody } from './threads.js'
import { delegateFolders, delegateNames } from '../mcp/delegates.js'

const ASKER = 'qalatra:incidents'
const RERUN_MESSAGE = 'The previous run did not finish. Pick up where it stopped and finish the task.'
const CLOSED_TASK = ['done', 'archived', 'deleted']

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
  // closed_reason: why an incident closed without a successful run (its work was closed).
  // dismissed_at: the person or the addressed agent dismissed its card; quiet until a job fails again.
  // action_key: the answer last acted on, so a re-run is never queued twice for one press.
  // held_push: a push kept back while an agent has the card, sent when the card reaches the person.
  for (const column of ['closed_reason', 'dismissed_at', 'action_key', 'held_push']) {
    try {
      db.exec(`ALTER TABLE job_incidents ADD COLUMN ${column} TEXT`)
    } catch {
      /* already there */
    }
  }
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
    // A flag such as TOKEN_REFRESH=1 is no secret, and removing "1" everywhere mangles titles and counts.
    if (typeof secret !== 'string' || secret.length < 6) continue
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
  if (!row) return row
  const { action_key, held_push, ...incident } = row
  return { ...incident, status: row.recovered_at ? 'recovered' : 'open', last_event: JSON.parse(row.last_event) }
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
  return "Didn't finish: " + event.title
}

const isLogin = row => row.source.startsWith('box:') || /^auth_/.test(row.failure_class)
const sameName = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase()
// A table this process has not created yet reads as "no row", never as an error.
function lookup(db, sql, ...args) {
  try {
    return db.prepare(sql).get(...args)
  } catch {
    return undefined
  }
}
function cardOf(db, questionId) {
  if (!questionId) return null
  return (
    lookup(db, 'SELECT status,addressed_to,returned_at,requires_human FROM questions WHERE id=?', questionId) ?? null
  )
}
// The card is waiting on the agent it was addressed to and has not come back to the person.
const withAgent = q => !!q && q.status === 'open' && !!q.addressed_to && !q.returned_at && !q.requires_human

/** Everyday words for why a job did not finish. The failure class itself never changes. */
export function plainReason(event) {
  if (event.failure_class === 'auth_expired') return 'its login expired'
  if (event.failure_class === 'timeout') return 'it ran out of time'
  if (event.failure_class === 'oom') return 'it ran out of memory'
  if (/usage limit|rate.?limit|quota|too many requests|\b429\b|limit (?:reached|exceeded)/i.test(event.error || ''))
    return 'it hit a usage limit'
  if (event.failure_class === 'launch_failed') return "it couldn't start"
  return 'it stopped with an error'
}

/**
 * What "Run it again" would run, or null when it is not safe to offer: a heartbeat that is on, or
 * an active task with an agent that no outside orchestrator runs, with nothing queued or running.
 */
function rerunTarget(db, row) {
  if (isLogin(row) || row.recovered_at) return null
  const busy = (column, id) =>
    lookup(db, `SELECT 1 FROM agent_jobs WHERE ${column}=? AND status IN ('queued','running') LIMIT 1`, id)
  if (row.source.startsWith('heartbeat:')) {
    const id = row.source.slice(10)
    const heartbeat = lookup(db, 'SELECT active FROM heartbeats WHERE id=?', id)
    return heartbeat?.active && !busy('heartbeat_id', id) ? { heartbeat_id: id } : null
  }
  const last = typeof row.last_event === 'string' ? JSON.parse(row.last_event) : row.last_event
  const id = row.source.startsWith('task:') ? row.source.slice(5) : last.task_id
  if (!id) return null
  const task = lookup(db, 'SELECT status,agent_path,orchestrator FROM tasks WHERE id=?', id)
  if (!task || task.status !== 'active' || !task.agent_path || task.orchestrator || busy('task_id', id)) return null
  return { task_id: id }
}

/**
 * The configured delegate a failure card goes to first, or null for the person. Off unless
 * `jobAlerts.agentFirst` names a delegate this server accepts. Logins, an unknown name and the
 * agent whose own job failed always mean the person; any doubt does too.
 */
export function alertAddressee(db, row, event, settings) {
  const wanted = settings?.jobAlerts?.agentFirst
  if (typeof wanted !== 'string' || !wanted.trim() || isLogin(row)) return null
  try {
    const name = matchAddressee(wanted, delegateNames())
    if (!name || sameName(name, 'Qalatra')) return null
    const folder = event.agent_path
    if (folder) {
      if (sameName(basename(folder), name)) return null
      if (delegateFolders(name).some(p => folder === p || folder.startsWith(p.endsWith(sep) ? p : p + sep)))
        return null
      const profile = lookup(db, 'SELECT display_name FROM agent_profiles WHERE agent_path=?', folder)
      if (sameName(profile?.display_name, name)) return null
    }
    return name
  } catch {
    return null
  }
}

function failureText(db, row, event) {
  const box = event.box
  const login = isLogin(row)
  const rerun = rerunTarget(db, row)
  const heartbeat = row.source.startsWith('heartbeat:')
    ? lookup(db, 'SELECT active FROM heartbeats WHERE id=?', row.source.slice(10))
    : null
  const taskId = row.source.startsWith('task:') ? row.source.slice(5) : event.task_id
  const task = taskId ? lookup(db, 'SELECT status,orchestrator FROM tasks WHERE id=?', taskId) : null
  const reason = plainReason(event)
  let why, again, todo
  if (row.failure_class === 'auth_expiring') {
    why = 'The Claude login on ' + box + ' expires within 14 days.'
    again = 'Agents keep running until it expires.'
    todo = 'Renew the login on ' + box + ' before then.'
  } else if (login) {
    why = 'The ' + (event.runtime === 'codex' ? 'Codex' : 'Claude') + ' login on ' + box + ' has expired.'
    again = "Agents that use this login can't run until someone signs in again on " + box + '.'
    todo = 'Sign in again on ' + box + '.'
  } else {
    why = reason[0].toUpperCase() + reason.slice(1) + '.'
    again = heartbeat
      ? heartbeat.active
        ? 'It will run again by itself at its next scheduled time.'
        : "Its heartbeat is paused, so it won't run again until you turn it on."
      : task?.orchestrator
        ? 'Whether it runs again is up to the system that schedules it.'
        : "It won't run again by itself."
    const then = rerun ? ', then run it again.' : '.'
    todo =
      reason === 'it hit a usage limit'
        ? 'Wait for the limit to reset' + then
        : reason === "it couldn't start"
          ? "Check the agent's command in its folder" + then
          : reason === 'it ran out of memory'
            ? "Raise the agent's memory limit or give it a smaller job" + then
            : heartbeat?.active
              ? 'Nothing is needed if the next run works. Pause the heartbeat if it keeps failing.'
              : rerun
                ? 'Run it again, or open the task to see where it stopped.'
                : task
                  ? 'Open the task to see where it stopped.'
                  : 'Start it again from where you ran it, or dismiss this card.'
  }
  const raised =
    'Qalatra raised this card when ' + (login ? 'it checked the login' : 'the job failed') + ' on ' + box + '.'
  const repeat =
    row.failures > 1 ? ' It has failed ' + row.failures + ' times since ' + row.first_seen.slice(0, 10) + '.' : ''
  const details = [
    'Failure class: ' + event.failure_class,
    'Failed ' + row.failures + (row.failures === 1 ? ' time' : ' times'),
    'First seen ' + row.first_seen + ' · Last seen ' + row.last_seen,
    event.agent_path ? 'Agent folder: ' + event.agent_path : null,
    event.job_id ? 'Job: ' + event.job_id : null,
    event.error ? 'Error:\n    ' + event.error.replaceAll('\n', '\n    ') : null,
  ]
    .filter(Boolean)
    .join('\n')
  return {
    title: headline(event),
    context: [why, again, todo, raised + repeat].join('\n\n'),
    details,
    options: [
      ...(rerun ? [{ id: 'run_again', label: 'Run it again' }] : []),
      ...(heartbeat?.active ? [{ id: 'pause', label: 'Pause this heartbeat' }] : []),
      { id: 'dismiss', label: 'Dismiss' },
    ],
    taskId: task ? taskId : null,
    login,
  }
}

function card(db, row, event, state, now, settings) {
  const recovery = state === 'recovered'
  const open =
    row.question_id &&
    lookup(db, "SELECT 1 FROM questions WHERE id=? AND status='open' AND agent_path=?", row.question_id, ASKER)
  // A card already answered or dismissed is finished: only a new failure raises another.
  if (!open && (recovery || (row.question_id && state !== 'opened'))) return
  const text = recovery
    ? {
        title: 'Working again: ' + event.title,
        context:
          'The latest run or login check succeeded, so there is nothing to do.\n\nQalatra raised this card when the job failed on ' +
          event.box +
          '.',
        details: 'Resolved at ' + now + ' after ' + row.failures + ' failed ' + (row.failures === 1 ? 'run' : 'runs') + '.',
        options: [{ id: 'dismiss', label: 'Dismiss' }],
      }
    : failureText(db, row, event)
  const title = text.title.slice(0, 295)
  // Internal replacement only. Public replaces remains restricted to draft message approvals.
  if (open) {
    db.prepare(
      `UPDATE questions SET title=?,context=?,details=?,options=?,job_id=?,updated_at=?,revision=revision+1
      WHERE id=? AND status='open' AND agent_path=?`,
    ).run(title, text.context, text.details, JSON.stringify(text.options), event.job_id, now, row.question_id, ASKER)
    return
  }
  const ask = addressed_to =>
    askQuestion(db, {
      asker: { agent_path: ASKER, agent_name: 'Qalatra', verified: 1, job_id: event.job_id },
      title,
      context: text.context,
      details: text.details,
      options: text.options,
      answer_type: 'single_choice',
      blocking: false,
      // Only the person deals with a login: never a delegate, addressed or not.
      requires_human: text.login,
      task_id: text.taskId,
      addressed_to,
      delegate_names: addressed_to ? [addressed_to] : [],
    })
  const addressee = alertAddressee(db, row, event, settings)
  let q
  try {
    q = ask(addressee)
  } catch (err) {
    if (!addressee) throw err
    q = ask(null)
  }
  db.prepare('UPDATE job_incidents SET question_id=? WHERE id=?').run(q.id, row.id)
}

/**
 * Act on an answered incident card: pause its heartbeat (owner only), dismiss the failure, or run
 * the job again. `jobs` holds the worker's job creators. Each answer is acted on once, however
 * often this is called, so one press queues at most one run.
 */
export function applyIncidentAnswer(db, q, jobs = {}, now = new Date().toISOString()) {
  if (q?.agent_path !== ASKER || q.status !== 'answered') return null
  const choice = q.answer?.choices?.[0]
  // Match an actual incident, never a path or option supplied by a question author.
  const row = db.prepare('SELECT * FROM job_incidents WHERE question_id=?').get(q.id)
  if (!row || !['pause', 'dismiss', 'run_again'].includes(choice)) return null
  const key = q.id + ':' + q.answered_at
  if (row.action_key === key) return { already: true }
  const done = () => db.prepare('UPDATE job_incidents SET action_key=? WHERE id=?').run(key, row.id)
  if (choice === 'pause') {
    const owner = q.answered_by === 'human' || String(q.answered_by).startsWith('relay:')
    if (!owner || row.recovered_at || !row.source.startsWith('heartbeat:')) return null
    db.prepare("UPDATE heartbeats SET active=0, updated_at=datetime('now') WHERE id=?").run(row.source.slice(10))
    done()
    return { paused: true }
  }
  if (choice === 'dismiss') {
    db.prepare('UPDATE job_incidents SET dismissed_at=?, held_push=NULL WHERE id=?').run(now, row.id)
    done()
    return { dismissed: true }
  }
  const target = rerunTarget(db, row)
  const job =
    target && (target.heartbeat_id ? jobs.createHeartbeatJob : jobs.createAgentJob)
      ? target.heartbeat_id
        ? jobs.createHeartbeatJob(target.heartbeat_id)
        : jobs.createAgentJob(target.task_id, RERUN_MESSAGE)
      : null
  done()
  db.prepare('UPDATE job_incidents SET held_push=NULL WHERE id=?').run(row.id)
  const result = job
    ? 'A new run is queued.'
    : 'Nothing was queued: it is already queued or running, or it can no longer be run again.'
  // Shown on the answered card, so the button's outcome is never a guess.
  db.prepare('UPDATE questions SET answer=? WHERE id=?').run(JSON.stringify({ ...q.answer, incident_result: result }), q.id)
  return job ? { queued_job_id: job.id, task_id: target.task_id ?? null } : { skipped: result }
}

/** The person withdrew (dismissed) an incident card: no reminder, nothing more until a job fails again. */
export function dismissIncidentCard(db, questionId, now = new Date().toISOString()) {
  return db
    .prepare('UPDATE job_incidents SET dismissed_at=?, held_push=NULL WHERE question_id=? AND recovered_at IS NULL')
    .run(now, questionId).changes
}

function publish(db, id, state, settings, now, { includeCard = true, push = true, extra = null } = {}) {
  const raw = db.prepare('SELECT * FROM job_incidents WHERE id=?').get(id)
  const row = hydrate(raw)
  const event = row.last_event
  const config = settings.jobAlerts ?? {}
  if (includeCard && config.questions !== false) card(db, row, event, state, now, settings)
  const payload = JSON.stringify({
    ...event,
    incident_id: id,
    state,
    count: row.failures,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
    at: now,
    ...extra,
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
  if (!push || state === 'updated' || config.push === false || !process.env.QALATRA_ALERT_EXPO_TOKENS) return
  const questionId = db.prepare('SELECT question_id FROM job_incidents WHERE id=?').get(id).question_id
  if (state === 'recovered' && raw.held_push) {
    // The person never heard about this failure, so its recovery is not news to them either.
    db.prepare('UPDATE job_incidents SET held_push=NULL WHERE id=?').run(id)
  } else if (withAgent(cardOf(db, questionId))) {
    // Wait while an agent has the card. Sent when it reaches the person (releaseHeldPushes).
    db.prepare('UPDATE job_incidents SET held_push=? WHERE id=?').run(payload, id)
  } else enqueue('push')
}

// A push held while an agent had the card goes out once the card is the person's, and is dropped
// when the agent dealt with it.
function releaseHeldPushes(db, now) {
  for (const row of db
    .prepare('SELECT id,question_id,held_push FROM job_incidents WHERE held_push IS NOT NULL')
    .all()) {
    const q = cardOf(db, row.question_id)
    if (withAgent(q)) continue
    if (q?.status === 'open')
      db.prepare('INSERT INTO incident_delivery(id,channel,payload,due) VALUES (?,?,?,?)').run(
        randomUUID(),
        'push',
        row.held_push,
        Date.parse(now),
      )
    db.prepare('UPDATE job_incidents SET held_push=NULL WHERE id=?').run(row.id)
  }
}

function closedReason(db, row) {
  const closed = id => {
    const task = db.prepare('SELECT status FROM tasks WHERE id=?').get(id)
    return !task || CLOSED_TASK.includes(task.status)
  }
  if (row.source.startsWith('task:')) return closed(row.source.slice(5)) ? 'task_closed' : null
  if (row.source.startsWith('heartbeat:'))
    return db.prepare('SELECT 1 FROM heartbeats WHERE id=?').get(row.source.slice(10)) ? null : 'heartbeat_deleted'
  if (!row.source.startsWith('agent:')) return null
  // Opened before failures were kept per task, or by a job with no task: judge it by its own history.
  const tasks = db
    .prepare('SELECT event FROM job_failures WHERE incident_id=?')
    .all(row.id)
    .map(f => JSON.parse(f.event).task_id)
  if (!tasks.length) return null
  if (tasks.every(Boolean)) return tasks.every(closed) ? 'task_closed' : null
  if (tasks.some(Boolean)) return null
  return existsSync(row.source.slice(6)) ? null : 'agent_removed'
}

/**
 * Close every open failure whose work is closed: its task completed, archived or deleted, its
 * heartbeat deleted, or its agent folder gone. The open card is withdrawn. No reminder, no
 * "Recovered" card and no push; a webhook receiver gets `recovered` with `closed_reason`.
 * Returns how many closed.
 */
export function closeFinishedIncidents(db, settings = {}, now = new Date().toISOString()) {
  let closed = 0
  for (const row of db.prepare('SELECT * FROM job_incidents WHERE recovered_at IS NULL').all()) {
    let reason = null
    try {
      reason = closedReason(db, row)
    } catch {
      reason = null // a table this process cannot see is no proof that the work is closed
    }
    if (!reason) continue
    db.prepare('UPDATE job_incidents SET recovered_at=?, closed_reason=?, held_push=NULL WHERE id=?').run(
      now,
      reason,
      row.id,
    )
    if (row.question_id)
      db.prepare(
        `UPDATE questions SET status='withdrawn', answer=?, updated_at=? WHERE id=? AND status='open' AND agent_path=?`,
      ).run(
        JSON.stringify({ choices: [], labels: [], text: null, withdrawn_reason: 'The work behind this card was closed.' }),
        now,
        row.question_id,
        ASKER,
      )
    publish(db, row.id, 'recovered', settings, now, { includeCard: false, push: false, extra: { closed_reason: reason } })
    closed++
  }
  return closed
}

function remind(db, row, settings, now, withUpdate = false) {
  const cfg = settings.jobAlerts ?? {}
  if (row.reminder_at || row.recovered_at || row.dismissed_at) return
  // A reminder nudges the person about a card they have not dealt with. An answered or dismissed
  // card, one an agent still has, and a heartbeat that was turned off need none.
  const q = cardOf(db, row.question_id)
  if (row.question_id && (q?.status !== 'open' || withAgent(q))) return
  if (
    row.source.startsWith('heartbeat:') &&
    lookup(db, 'SELECT active FROM heartbeats WHERE id=?', row.source.slice(10))?.active === 0
  )
    return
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
      closeFinishedIncidents(db, settings, now)
      releaseHeldPushes(db, now)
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
  // One incident per task, so closing a task clears its own failure and no other in that folder.
  // A job with neither a heartbeat nor a task is still kept by folder.
  const folder = 'agent:' + agent_path
  const origin = heartbeat_id ? 'heartbeat:' + heartbeat_id : input.task_id ? 'task:' + input.task_id : folder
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
      // An incident opened before failures were kept per task recovers as it always did: on the
      // next job in its folder that finishes.
      const sameFolder = !heartbeat_id && !input.probe && row.source === folder
      if (
        row.source !== origin &&
        !sameFolder &&
        !sameLogin &&
        !(input.probe && input.renewed && row.source === 'box:expiry')
      )
        continue
      db.prepare('UPDATE job_incidents SET recovered_at=? WHERE id=?').run(now, row.id)
      publish(db, row.id, 'recovered', settings, now)
    }
    return
  }
  if (!['failed', 'timed_out'].includes(input.status)) return
  if (job_id && db.prepare('SELECT 1 FROM job_failures WHERE job_id=?').get(job_id)) return
  // The task was already completed, archived or deleted when its run ended (an agent that finishes
  // the task and then times out, say): there is no work left to raise a card about.
  try {
    if (source.startsWith('task:') && closedReason(db, { source })) return
  } catch {
    /* no tasks table in this process: record the failure */
  }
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
  // The card for this failure was answered or dismissed and a real job has failed again: that is
  // news, so it gets a new card. A failed login check is not (it would return every few hours).
  const handled = previous && cardOf(db, row.question_id)
  if (handled && handled.status !== 'open' && event.job_id) {
    // reminder_at is set so the sweep does not follow the new card with a reminder straight away.
    db.prepare(
      'UPDATE job_incidents SET question_id=NULL, dismissed_at=NULL, reminder_at=COALESCE(reminder_at, ?) WHERE id=?',
    ).run(now, id)
    publish(db, id, 'opened', settings, now)
    return
  }
  const escalated = remind(db, row, settings, now, true)
  publish(db, id, previous ? 'updated' : 'opened', settings, now)
  if (escalated) publish(db, id, 'reminder', settings, now, { includeCard: false })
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
