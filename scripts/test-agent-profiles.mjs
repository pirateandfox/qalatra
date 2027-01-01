// Agent directory: server/agent-profiles.js (categories, per-agent profiles, live activity join).
//
// Run: node scripts/test-agent-profiles.mjs   (needs better-sqlite3 built for the running Node)

import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ensureAgentSchema } from '../server/capability-registry.js'
import { ensureQuestionSchema, askQuestion, resolveQuestionAsker } from '../server/questions.js'
import {
  ensureAgentProfileSchema, getAgentDirectory, updateProfile, listCategories,
  createCategory, updateCategory, deleteCategory, hueForPath, initialsFor, AGENT_HUES,
} from '../server/agent-profiles.js'

function freshDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, agent_path TEXT NOT NULL, status TEXT NOT NULL, task_id TEXT,
      session_id TEXT, created_at TEXT, started_at TEXT, completed_at TEXT);
  `)
  ensureAgentSchema(db)
  ensureQuestionSchema(db)
  ensureAgentProfileSchema(db)
  ensureAgentProfileSchema(db) // idempotent: no second seed
  const ins = db.prepare('INSERT INTO agents (path, name, coding, last_seen) VALUES (?, ?, ?, ?)')
  ins.run('/w/flightdesk-pm', 'FlightDesk PM', 0, 'x')
  ins.run('/w/qalatra/plan', 'qalatra plan', 1, 'x')
  ins.run('/w/ivy', 'Ivy', 0, 'x')
  db.prepare(`INSERT INTO tasks VALUES ('t1', 'Weekly plan')`).run()
  db.prepare(`INSERT INTO agent_jobs VALUES ('j1', '/w/ivy', 'running', 't1', NULL, '2026-12-02T10:00:00Z', '2026-12-02T10:00:01Z', NULL)`).run()
  db.prepare(`INSERT INTO agent_jobs VALUES ('j2', '/w/flightdesk-pm', 'done', NULL, 's', '2026-12-01T10:00:00Z', '2026-12-01T10:00:01Z', '2026-12-01T10:05:00Z')`).run()
  return db
}

const throwsStatus = (fn, status) => assert.throws(fn, e => e.status === status, `expected ${status}`)
const byPath = (dir, p) => dir.agents.find(a => a.path === p)

// ── Seeded categories ────────────────────────────────────────────────────────
{
  const db = freshDb()
  const cats = listCategories(db)
  assert.deepEqual(cats.map(c => c.id), ['assistants', 'coding', 'ops'])
  assert.deepEqual(cats.filter(c => c.is_primary).map(c => c.id), ['assistants'])
}

// ── Default category, colour, initials, state ────────────────────────────────
{
  const db = freshDb()
  const asker = resolveQuestionAsker(db, { agent: '/w/flightdesk-pm' })
  askQuestion(db, { asker, title: 'Ship it?', answer_type: 'free_text', blocking: true })
  const dir = getAgentDirectory(db)
  const pm = byPath(dir, '/w/flightdesk-pm'), plan = byPath(dir, '/w/qalatra/plan'), ivy = byPath(dir, '/w/ivy')
  assert.equal(pm.category_id, 'assistants')
  assert.equal(plan.category_id, 'coding', 'coding agents default to Coding')
  assert.equal(pm.category_chosen, false)
  assert.equal(pm.state, 'needs_you')
  assert.equal(pm.open_questions, 1)
  assert.equal(pm.blocking_questions, 1)
  // A card addressed to another agent is not the person's: it does not make its asker "needs you".
  const plans = resolveQuestionAsker(db, { agent: '/w/qalatra/plan' })
  const forIvy = askQuestion(db, { asker: plans, title: 'Enter the categories', addressed_to: 'Ivy', delegate_names: ['Ivy'] })
  assert.equal(forIvy.addressed_to, 'Ivy')
  assert.equal(byPath(getAgentDirectory(db), '/w/qalatra/plan').open_questions, 0)
  assert.notEqual(byPath(getAgentDirectory(db), '/w/qalatra/plan').state, 'needs_you')
  db.prepare(`UPDATE questions SET returned_at = 'x', return_reason = 'timeout' WHERE id = ?`).run(forIvy.id)
  assert.equal(byPath(getAgentDirectory(db), '/w/qalatra/plan').state, 'needs_you', 'once it comes back it counts')
  db.prepare(`DELETE FROM questions WHERE id = ?`).run(forIvy.id)
  assert.equal(ivy.state, 'working')
  assert.equal(ivy.current_work, 'Weekly plan')
  assert.equal(plan.state, 'idle')
  assert.equal(pm.last_activity, '2026-12-01T10:05:00Z')
  assert.equal(pm.hue, hueForPath('/w/flightdesk-pm'))
  assert.ok(AGENT_HUES.includes(pm.hue))
  assert.equal(pm.initials, 'FP')
  assert.equal(ivy.initials, 'IV')
  assert.equal(initialsFor('Pirate & Fox Sales'), 'PF')
}

// ── Profiles ─────────────────────────────────────────────────────────────────
{
  const db = freshDb()
  const a = updateProfile(db, '/w/qalatra/plan', { category_id: 'ops', favorite: true, display_name: '  Qalatra Planner ', hue: '#123abc', blurb: 'Plans Qalatra work' })
  assert.deepEqual([a.category_id, a.category_chosen, a.favorite, a.name, a.initials, a.hue, a.blurb],
    ['ops', true, true, 'Qalatra Planner', 'QP', '#123abc', 'Plans Qalatra work'])
  // Partial patch keeps the rest.
  const b = updateProfile(db, '/w/qalatra/plan', { hidden: true })
  assert.deepEqual([b.hidden, b.favorite, b.category_id], [true, true, 'ops'])
  // Clearing falls back to defaults.
  const c = updateProfile(db, '/w/qalatra/plan', { category_id: null, display_name: '', hue: null })
  assert.deepEqual([c.category_id, c.name, c.hue], ['coding', 'qalatra plan', hueForPath('/w/qalatra/plan')])
  throwsStatus(() => updateProfile(db, '/w/ivy', { category_id: 'nope' }), 400)
  throwsStatus(() => updateProfile(db, '/w/ivy', { hue: 'red' }), 400)
  throwsStatus(() => updateProfile(db, '', {}), 400)
}

// ── Categories ───────────────────────────────────────────────────────────────
{
  const db = freshDb()
  const biz = createCategory(db, { name: 'Business' })
  assert.equal(biz.id, 'business')
  assert.equal(createCategory(db, { name: 'Business' }).id, 'business-2')
  throwsStatus(() => createCategory(db, { name: '  ' }), 400)

  updateCategory(db, 'business', { is_primary: true })
  assert.deepEqual(listCategories(db).filter(c => c.is_primary).map(c => c.id), ['business'])
  // Non-coding agents without a choice follow the primary.
  assert.equal(byPath(getAgentDirectory(db), '/w/ivy').category_id, 'business')
  throwsStatus(() => updateCategory(db, 'business', { is_primary: false }), 400)
  throwsStatus(() => deleteCategory(db, 'business'), 400)
  updateCategory(db, 'business', { name: 'Biz', sort_order: 9 })
  assert.equal(listCategories(db).at(-1).name, 'Biz')

  updateProfile(db, '/w/ivy', { category_id: 'ops' })
  deleteCategory(db, 'ops')
  assert.equal(byPath(getAgentDirectory(db), '/w/ivy').category_id, 'business', 'deleted category falls back')
  throwsStatus(() => deleteCategory(db, 'ops'), 404)
}

// ── Narrowing to one agent ───────────────────────────────────────────────────
{
  const db = freshDb()
  const one = getAgentDirectory(db, { agentPath: '/w/ivy' })
  assert.equal(one.agents.length, 1)
  assert.equal(one.categories.length, 3)
  assert.deepEqual(one.recent.map(j => [j.id, j.task_title, j.status]), [['j1', 'Weekly plan', 'running']])
  assert.equal(getAgentDirectory(db).recent, undefined)
}

// Avatar: a small image data URL, or null for initials; anything else is refused.
{
  const db = freshDb()
  const png = 'data:image/png;base64,iVBORw0KGgo='
  updateProfile(db, '/w/ivy', { avatar: png })
  updateProfile(db, '/w/ivy', { blurb: 'keeps the avatar' })
  assert.equal(getAgentDirectory(db, { agentPath: '/w/ivy' }).agents[0].avatar, png)
  assert.throws(() => updateProfile(db, '/w/ivy', { avatar: 'javascript:alert(1)' }), e => e.status === 400)
  assert.throws(() => updateProfile(db, '/w/ivy', { avatar: 'data:image/svg+xml;base64,PHN2Zz4=' }), e => e.status === 400, 'no SVG')
  assert.throws(() => updateProfile(db, '/w/ivy', { avatar: `data:image/png;base64,${'A'.repeat(70_000)}` }), e => e.status === 400, 'size cap')
  updateProfile(db, '/w/ivy', { avatar: null })
  assert.equal(getAgentDirectory(db, { agentPath: '/w/ivy' }).agents[0].avatar, null)
  // A folder that is gone is flagged; /w/... does not exist on this machine.
  assert.equal(getAgentDirectory(db, { agentPath: '/w/ivy' }).agents[0].missing, true)
}

console.log('agent-profiles: ok')
