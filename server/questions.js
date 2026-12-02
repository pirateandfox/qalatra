// Questions inbox — schema + logic, shared by db-worker.js (owner API) and the MCP tools.
//
// Any agent on any box can post a question for the human: Qalatra agent jobs, and interactive Claude
// sessions started by hand (Warp, a Qalatra terminal) whose MCP points at this server. Questions are
// self-contained — title, what is being decided, options, a recommendation, and what the agent will
// do if nobody answers — so the human can answer from one inbox without scrolling a transcript.
// Answers are structured (option ids and/or text) and the agent reads them back with get_answers.
// Design: plan/AGENT_WORKSPACE_DESIGN_BRIEF.md §6.
//
// Identity. A job_id resolves the asker from the agent_jobs row (folder, task, session). Without
// one, the asker states its own working directory. That is self-reported and stored as such
// (`verified = 0`): a question only asks the human something, so a wrong folder mislabels the
// question but grants nothing. Answers are handed back only to the same folder (and session or task
// when known), so one agent does not consume another's answers by accident.
//
// Every function takes a better-sqlite3 handle and is synchronous, like server/threads.js.

import { randomUUID } from 'crypto'
import path from 'path'
import { sanitizeThreadBody } from './threads.js'

export const QUESTION_STATUSES = ['open', 'answered', 'withdrawn']
export const ANSWER_TYPES = ['single_choice', 'multi_choice', 'free_text']

const MAX_TITLE = 300
const MAX_CONTEXT = 8000
const MAX_OPTION_LABEL = 300
const MAX_OPTIONS = 12
const MAX_ANSWER_TEXT = 8000
const MAX_LIST = 200

const now = () => new Date().toISOString()

function fail(status, message) {
  const e = new Error(message)
  e.status = status
  return e
}

export function ensureQuestionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS questions (
      id                    TEXT PRIMARY KEY,
      agent_path            TEXT NOT NULL,
      agent_name            TEXT,
      verified              INTEGER NOT NULL DEFAULT 0,
      job_id                TEXT,
      session_id            TEXT,
      conversation_id       TEXT,
      task_id               TEXT,
      title                 TEXT NOT NULL,
      context               TEXT,
      answer_type           TEXT NOT NULL DEFAULT 'free_text',
      options               TEXT,
      recommendation        TEXT,
      default_if_unanswered TEXT,
      blocking              INTEGER NOT NULL DEFAULT 1,
      status                TEXT NOT NULL DEFAULT 'open',
      answer                TEXT,
      answered_at           TEXT,
      answered_by           TEXT,
      delivered_at          TEXT,
      idempotency_key       TEXT,
      redacted_count        INTEGER NOT NULL DEFAULT 0,
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status, blocking, created_at);
    CREATE INDEX IF NOT EXISTS idx_questions_agent ON questions(agent_path, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_questions_idem ON questions(agent_path, idempotency_key) WHERE idempotency_key IS NOT NULL;
  `)
}

// ── Identity ─────────────────────────────────────────────────────────────────

function agentNameFor(db, agentPath) {
  try {
    const row = db.prepare('SELECT name FROM agents WHERE path = ?').get(agentPath)
    if (row?.name) return row.name
  } catch { /* agents table absent (tests, minimal installs) */ }
  return path.basename(agentPath) || agentPath
}

/**
 * Who is asking. job_id wins (verified from agent_jobs); otherwise the caller's own working
 * directory. Returns { agent_path, agent_name, verified, job_id, session_id, task_id }.
 */
export function resolveQuestionAsker(db, { job_id = null, agent = null, session_id = null, conversation_id = null } = {}) {
  if (job_id) {
    const job = db.prepare('SELECT * FROM agent_jobs WHERE id = ?').get(String(job_id))
    if (!job) throw fail(403, `job_id ${job_id} does not name a Qalatra agent job`)
    return {
      agent_path: job.agent_path,
      agent_name: agentNameFor(db, job.agent_path),
      verified: 1,
      job_id: job.id,
      session_id: session_id || job.session_id || null,
      conversation_id: conversation_id || job.conversation_id || null,
      task_id: job.task_id ?? null,
    }
  }
  const raw = typeof agent === 'string' ? agent.trim() : ''
  if (!raw) throw fail(400, 'Pass job_id (QALATRA_JOB_ID) or agent (your absolute working directory) so the answer can find its way back to you')
  if (!path.isAbsolute(raw)) throw fail(400, `agent must be an absolute path (your working directory), got "${raw}"`)
  const agentPath = path.normalize(raw).replace(/\/+$/, '') || '/'
  return {
    agent_path: agentPath,
    agent_name: agentNameFor(db, agentPath),
    verified: 0,
    job_id: null,
    session_id: session_id || null,
    conversation_id: conversation_id || null,
    task_id: null,
  }
}

// ── Shape ────────────────────────────────────────────────────────────────────

function clean(text, max, field) {
  if (text === undefined || text === null) return { body: null, redacted_count: 0 }
  const s = String(text).trim()
  if (s.length > max) throw fail(400, `${field} is ${s.length} characters; the limit is ${max}`)
  return sanitizeThreadBody(s)
}

function normalizeOptions(options, answerType) {
  if (answerType === 'free_text') {
    if (options && options.length) throw fail(400, 'free_text questions take no options')
    return []
  }
  if (!Array.isArray(options) || options.length < 2) throw fail(400, `${answerType} questions need at least 2 options`)
  if (options.length > MAX_OPTIONS) throw fail(400, `At most ${MAX_OPTIONS} options`)
  const seen = new Set()
  return options.map((opt, i) => {
    const o = typeof opt === 'string' ? { label: opt } : (opt ?? {})
    const label = String(o.label ?? '').trim()
    if (!label) throw fail(400, `Option ${i + 1} has no label`)
    if (label.length > MAX_OPTION_LABEL) throw fail(400, `Option ${i + 1} label is too long`)
    const id = String(o.id ?? '').trim() || String.fromCharCode(97 + i) // a, b, c…
    if (seen.has(id)) throw fail(400, `Duplicate option id "${id}"`)
    seen.add(id)
    const description = o.description ? String(o.description).trim().slice(0, MAX_OPTION_LABEL) : null
    return { id, label: sanitizeThreadBody(label).body, ...(description ? { description: sanitizeThreadBody(description).body } : {}) }
  })
}

// A recommendation may name an option by id or by label; store the id.
function matchOption(options, ref) {
  if (ref === undefined || ref === null || ref === '') return null
  const s = String(ref).trim()
  const hit = options.find(o => o.id === s) ?? options.find(o => o.label.toLowerCase() === s.toLowerCase())
  return hit?.id ?? null
}

function hydrate(row) {
  if (!row) return null
  return {
    ...row,
    verified: !!row.verified,
    blocking: !!row.blocking,
    options: row.options ? JSON.parse(row.options) : [],
    answer: row.answer ? JSON.parse(row.answer) : null,
  }
}

function getRow(db, id) {
  const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(String(id))
  if (!row) throw fail(404, `Question ${id} not found`)
  return row
}

// ── Operations ───────────────────────────────────────────────────────────────

export function askQuestion(db, { asker, title, context = null, answer_type = 'free_text', options = [],
  recommendation = null, default_if_unanswered = null, blocking = true, task_id = null, idempotency_key = null }) {
  if (!asker?.agent_path) throw fail(400, 'asker is required')
  if (!ANSWER_TYPES.includes(answer_type)) throw fail(400, `answer_type must be one of ${ANSWER_TYPES.join(', ')}`)
  const t = clean(title, MAX_TITLE, 'title')
  if (!t.body) throw fail(400, 'title is required: one line stating the question')
  const c = clean(context, MAX_CONTEXT, 'context')
  const d = clean(default_if_unanswered, MAX_OPTION_LABEL * 2, 'default_if_unanswered')
  const opts = normalizeOptions(options, answer_type)
  let rec = null
  if (recommendation !== null && recommendation !== undefined && recommendation !== '') {
    if (answer_type === 'free_text') {
      rec = clean(recommendation, MAX_OPTION_LABEL * 2, 'recommendation').body
    } else {
      rec = matchOption(opts, recommendation)
      if (!rec) throw fail(400, `recommendation "${recommendation}" matches no option id or label`)
    }
  }

  if (idempotency_key) {
    const existing = db.prepare('SELECT * FROM questions WHERE agent_path = ? AND idempotency_key = ?').get(asker.agent_path, String(idempotency_key))
    if (existing) return hydrate(existing)
  }

  if (task_id) {
    const hasTask = (() => { try { return db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(String(task_id)) } catch { return true } })()
    if (!hasTask) throw fail(404, `Task ${task_id} not found`)
  }

  const id = randomUUID()
  const ts = now()
  db.prepare(`INSERT INTO questions (id, agent_path, agent_name, verified, job_id, session_id, conversation_id, task_id,
      title, context, answer_type, options, recommendation, default_if_unanswered, blocking, status,
      idempotency_key, redacted_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`).run(
    id, asker.agent_path, asker.agent_name ?? null, asker.verified ? 1 : 0, asker.job_id ?? null,
    asker.session_id ?? null, asker.conversation_id ?? null, task_id ?? asker.task_id ?? null,
    t.body, c.body, answer_type, opts.length ? JSON.stringify(opts) : null, rec, d.body, blocking ? 1 : 0,
    idempotency_key ? String(idempotency_key) : null, t.redacted_count + c.redacted_count + d.redacted_count, ts, ts,
  )
  return hydrate(getRow(db, id))
}

/** Inbox order: open before answered, blocking first, oldest first. */
export function listQuestions(db, { status = 'open', agent_path = null, task_id = null, session_id = null, limit = 100 } = {}) {
  const where = []
  const args = []
  if (status && status !== 'all') {
    const list = String(status).split(',').map(s => s.trim()).filter(Boolean)
    for (const s of list) if (!QUESTION_STATUSES.includes(s)) throw fail(400, `Unknown status "${s}"`)
    where.push(`status IN (${list.map(() => '?').join(',')})`)
    args.push(...list)
  }
  if (agent_path) { where.push('agent_path = ?'); args.push(agent_path) }
  if (task_id) { where.push('task_id = ?'); args.push(task_id) }
  if (session_id) { where.push('session_id = ?'); args.push(session_id) }
  const n = Math.max(1, Math.min(MAX_LIST, parseInt(limit, 10) || 100))
  const rows = db.prepare(`SELECT * FROM questions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, blocking DESC,
             CASE status WHEN 'open' THEN created_at END ASC, updated_at DESC
    LIMIT ?`).all(...args, n)
  return rows.map(hydrate)
}

export function getQuestion(db, id) {
  return hydrate(getRow(db, id))
}

export function countOpenQuestions(db) {
  const r = db.prepare(`SELECT COUNT(*) AS open, COALESCE(SUM(blocking), 0) AS blocking FROM questions WHERE status = 'open'`).get()
  return { open: r.open, blocking: r.blocking }
}

/** The human answers. choices: option ids (labels accepted); text: free text or a note on a choice. */
export function answerQuestion(db, id, { choices = [], text = null, answered_by = 'human' } = {}) {
  const row = getRow(db, id)
  if (row.status !== 'open') throw fail(409, `Question is ${row.status}; only open questions can be answered`)
  const q = hydrate(row)
  const picked = []
  for (const ref of Array.isArray(choices) ? choices : [choices]) {
    if (ref === null || ref === undefined || ref === '') continue
    const hit = matchOption(q.options, ref)
    if (!hit) throw fail(400, `"${ref}" is not one of this question's options`)
    if (!picked.includes(hit)) picked.push(hit)
  }
  const note = clean(text, MAX_ANSWER_TEXT, 'text').body
  if (q.answer_type === 'single_choice' && picked.length > 1) throw fail(400, 'Pick one option')
  if (q.answer_type !== 'free_text' && picked.length === 0 && !note) throw fail(400, 'Pick an option or write an answer')
  if (q.answer_type === 'free_text' && !note) throw fail(400, 'Write an answer')
  const answer = {
    choices: picked,
    labels: picked.map(pid => q.options.find(o => o.id === pid)?.label ?? pid),
    text: note,
  }
  const ts = now()
  db.prepare(`UPDATE questions SET status = 'answered', answer = ?, answered_at = ?, answered_by = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(answer), ts, String(answered_by || 'human').slice(0, 100), ts, q.id)
  return getQuestion(db, q.id)
}

/** The asker (or the human) withdraws a question that no longer matters. */
export function withdrawQuestion(db, id, { asker = null, reason = null } = {}) {
  const row = getRow(db, id)
  if (asker && row.agent_path !== asker.agent_path) throw fail(403, 'Only the agent that asked can withdraw this question')
  if (row.status !== 'open') throw fail(409, `Question is ${row.status}`)
  const ts = now()
  const note = clean(reason, MAX_OPTION_LABEL, 'reason').body
  db.prepare(`UPDATE questions SET status = 'withdrawn', answer = ?, updated_at = ? WHERE id = ?`)
    .run(note ? JSON.stringify({ choices: [], labels: [], text: null, withdrawn_reason: note }) : null, ts, row.id)
  return getQuestion(db, row.id)
}

/**
 * Answers waiting for this asker. Scoped to its folder, and narrowed to its session (or, for a job,
 * its task) when known, so two conversations with one agent don't take each other's answers. Marks
 * what it returns as delivered unless ack is false; include_delivered re-reads them.
 */
export function getAnswers(db, { asker, question_ids = null, include_delivered = false, ack = true } = {}) {
  if (!asker?.agent_path) throw fail(400, 'asker is required')
  const where = [`agent_path = ?`, `status = 'answered'`]
  const args = [asker.agent_path]
  if (Array.isArray(question_ids) && question_ids.length) {
    where.push(`id IN (${question_ids.map(() => '?').join(',')})`)
    args.push(...question_ids.map(String))
  } else if (asker.session_id) {
    where.push('(session_id = ? OR session_id IS NULL)')
    args.push(asker.session_id)
  } else if (asker.task_id) {
    where.push('(task_id = ? OR task_id IS NULL)')
    args.push(asker.task_id)
  }
  if (!include_delivered) where.push('delivered_at IS NULL')
  const rows = db.prepare(`SELECT * FROM questions WHERE ${where.join(' AND ')} ORDER BY answered_at ASC LIMIT ${MAX_LIST}`).all(...args)
  if (ack && rows.length) {
    const ts = now()
    const mark = db.prepare('UPDATE questions SET delivered_at = COALESCE(delivered_at, ?), updated_at = ? WHERE id = ?')
    db.transaction(() => { for (const r of rows) mark.run(ts, ts, r.id) })()
  }
  const open = db.prepare(`SELECT COUNT(*) AS n FROM questions WHERE agent_path = ? AND status = 'open'`).get(asker.agent_path).n
  return {
    answers: rows.map(r => {
      const q = hydrate(r)
      return { id: q.id, title: q.title, task_id: q.task_id, answer_type: q.answer_type, options: q.options, answer: q.answer, answered_at: q.answered_at }
    }),
    still_open: open,
  }
}
