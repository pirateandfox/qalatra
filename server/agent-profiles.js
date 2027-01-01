// Agent directory — the human's view of the agents: categories, favourites, hidden agents, colour and
// a one-line description, joined with what each agent is doing right now (running jobs, open
// questions). Feeds the Agents tab (plan/AGENT_WORKSPACE_DESIGN_BRIEF.md §2–3).
//
// Profiles are keyed by agent folder path, like agent_jobs.agent_path. They are user metadata kept
// apart from the scanned `agents` table, so a rescan never touches them. A profile row only exists
// once the human changes something; everything has a default.
//
// Categories: a small user-owned list, exactly one primary (the tab the Agents screen opens on).
// Seeded with Assistants (primary), Coding and Ops. An agent with no chosen category lands in Coding
// when its agent.config says `coding`, otherwise in the primary category, so a hundred repo agents
// stay out of the way without anyone sorting them by hand.
//
// Every function takes a better-sqlite3 handle and is synchronous, like server/questions.js.

const now = () => new Date().toISOString()

const MAX_NAME = 80
const MAX_BLURB = 200
const MAX_CATEGORIES = 30
const HUE_RE = /^#[0-9a-f]{6}$/i

// The avatar ladder. An agent without a chosen colour gets one by hashing its folder path, so it
// never changes between sessions or boxes.
import fs from 'fs'
import { forPersonSql } from './questions.js'
export const AGENT_HUES = ['#a77bff', '#5aa6ff', '#38bdf8', '#3ccf91', '#a3e635', '#f5b544', '#ff8a5c', '#f472b6', '#94a3b8']

const DEFAULT_CATEGORIES = [
  { id: 'assistants', name: 'Assistants', sort_order: 0, is_primary: 1 },
  { id: 'coding', name: 'Coding', sort_order: 1, is_primary: 0 },
  { id: 'ops', name: 'Ops', sort_order: 2, is_primary: 0 },
]

function fail(status, message) {
  const e = new Error(message)
  e.status = status
  return e
}

export function ensureAgentProfileSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_categories (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      is_primary  INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_profiles (
      agent_path   TEXT PRIMARY KEY,
      display_name TEXT,
      blurb        TEXT,
      category_id  TEXT,
      favorite     INTEGER NOT NULL DEFAULT 0,
      hidden       INTEGER NOT NULL DEFAULT 0,
      hue          TEXT,
      updated_at   TEXT NOT NULL
    );
  `)
  // Per-agent Close routine for conversations (server/conversations.js wrapUpMessage).
  try { db.exec('ALTER TABLE agent_profiles ADD COLUMN wrap_up_prompt TEXT') } catch {}
  try { db.exec('ALTER TABLE agent_profiles ADD COLUMN avatar TEXT') } catch {}
  const count = db.prepare('SELECT COUNT(*) AS n FROM agent_categories').get().n
  if (count === 0) {
    const ins = db.prepare('INSERT INTO agent_categories (id, name, sort_order, is_primary, created_at) VALUES (?, ?, ?, ?, ?)')
    const t = now()
    for (const c of DEFAULT_CATEGORIES) ins.run(c.id, c.name, c.sort_order, c.is_primary, t)
  }
}

export function hueForPath(agentPath) {
  let h = 0
  for (const ch of String(agentPath)) h = (h * 31 + ch.codePointAt(0)) >>> 0
  return AGENT_HUES[h % AGENT_HUES.length]
}

export function initialsFor(name) {
  const words = String(name || '?').replace(/[^\p{L}\p{N}\s&]/gu, ' ').split(/\s+/).filter(w => w && w !== '&')
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
  return (words[0] || '?').slice(0, 2).toUpperCase()
}

function slugify(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'category'
}

export function listCategories(db) {
  return db.prepare('SELECT id, name, sort_order, is_primary FROM agent_categories ORDER BY sort_order, created_at')
    .all().map(c => ({ ...c, is_primary: !!c.is_primary }))
}

function primaryCategoryId(db) {
  return db.prepare('SELECT id FROM agent_categories WHERE is_primary = 1 LIMIT 1').pluck().get() ?? null
}

export function createCategory(db, { name } = {}) {
  const clean = String(name ?? '').trim().slice(0, MAX_NAME)
  if (!clean) throw fail(400, 'name required')
  if (db.prepare('SELECT COUNT(*) FROM agent_categories').pluck().get() >= MAX_CATEGORIES) throw fail(400, `at most ${MAX_CATEGORIES} categories`)
  let id = slugify(clean)
  for (let n = 2; db.prepare('SELECT 1 FROM agent_categories WHERE id = ?').get(id); n++) id = `${slugify(clean)}-${n}`
  const sort = (db.prepare('SELECT MAX(sort_order) FROM agent_categories').pluck().get() ?? -1) + 1
  db.prepare('INSERT INTO agent_categories (id, name, sort_order, is_primary, created_at) VALUES (?, ?, ?, 0, ?)').run(id, clean, sort, now())
  return listCategories(db).find(c => c.id === id)
}

export function updateCategory(db, id, { name, sort_order, is_primary } = {}) {
  const cur = db.prepare('SELECT * FROM agent_categories WHERE id = ?').get(id)
  if (!cur) throw fail(404, 'category not found')
  const tx = db.transaction(() => {
    if (name !== undefined) {
      const clean = String(name).trim().slice(0, MAX_NAME)
      if (!clean) throw fail(400, 'name cannot be empty')
      db.prepare('UPDATE agent_categories SET name = ? WHERE id = ?').run(clean, id)
    }
    if (sort_order !== undefined) {
      if (!Number.isInteger(sort_order)) throw fail(400, 'sort_order must be an integer')
      db.prepare('UPDATE agent_categories SET sort_order = ? WHERE id = ?').run(sort_order, id)
    }
    // Exactly one primary: setting one clears the rest. Clearing the only primary is refused.
    if (is_primary === true) {
      db.prepare('UPDATE agent_categories SET is_primary = (id = ?)').run(id)
    } else if (is_primary === false && cur.is_primary) {
      throw fail(400, 'choose another primary category instead')
    }
  })
  tx()
  return listCategories(db).find(c => c.id === id)
}

export function deleteCategory(db, id) {
  const cur = db.prepare('SELECT * FROM agent_categories WHERE id = ?').get(id)
  if (!cur) throw fail(404, 'category not found')
  if (cur.is_primary) throw fail(400, 'the primary category cannot be deleted; make another one primary first')
  const tx = db.transaction(() => {
    // Its agents fall back to the default rule (coding → Coding, else primary).
    db.prepare('UPDATE agent_profiles SET category_id = NULL, updated_at = ? WHERE category_id = ?').run(now(), id)
    db.prepare('DELETE FROM agent_categories WHERE id = ?').run(id)
  })
  tx()
  return { deleted: id }
}

export function updateProfile(db, agentPath, patch = {}) {
  if (!agentPath || typeof agentPath !== 'string') throw fail(400, 'agent_path required')
  const cur = db.prepare('SELECT * FROM agent_profiles WHERE agent_path = ?').get(agentPath) ?? {
    agent_path: agentPath, display_name: null, blurb: null, category_id: null, favorite: 0, hidden: 0, hue: null, wrap_up_prompt: null, avatar: null,
  }
  const next = { ...cur }
  if ('display_name' in patch) next.display_name = patch.display_name == null ? null : (String(patch.display_name).trim().slice(0, MAX_NAME) || null)
  if ('blurb' in patch) next.blurb = patch.blurb == null ? null : (String(patch.blurb).trim().slice(0, MAX_BLURB) || null)
  if ('category_id' in patch) {
    if (patch.category_id != null && !db.prepare('SELECT 1 FROM agent_categories WHERE id = ?').get(patch.category_id)) throw fail(400, 'unknown category')
    next.category_id = patch.category_id ?? null
  }
  if ('favorite' in patch) next.favorite = patch.favorite ? 1 : 0
  if ('hidden' in patch) next.hidden = patch.hidden ? 1 : 0
  if ('avatar' in patch) next.avatar = validAvatar(patch.avatar)
  if ('wrap_up_prompt' in patch) next.wrap_up_prompt = patch.wrap_up_prompt == null ? null : (String(patch.wrap_up_prompt).trim().slice(0, 4000) || null)
  if ('hue' in patch) {
    if (patch.hue != null && !HUE_RE.test(patch.hue)) throw fail(400, 'hue must be a #rrggbb colour')
    next.hue = patch.hue ?? null
  }
  db.prepare(`INSERT INTO agent_profiles (agent_path, display_name, blurb, category_id, favorite, hidden, hue, wrap_up_prompt, avatar, updated_at)
              VALUES (@agent_path, @display_name, @blurb, @category_id, @favorite, @hidden, @hue, @wrap_up_prompt, @avatar, @updated_at)
              ON CONFLICT(agent_path) DO UPDATE SET display_name = excluded.display_name, blurb = excluded.blurb,
                category_id = excluded.category_id, favorite = excluded.favorite, hidden = excluded.hidden,
                hue = excluded.hue, wrap_up_prompt = excluded.wrap_up_prompt, avatar = excluded.avatar, updated_at = excluded.updated_at`)
    .run({ ...next, wrap_up_prompt: next.wrap_up_prompt ?? null, avatar: next.avatar ?? null, updated_at: now() })
  return getAgentDirectory(db, { agentPath }).agents[0] ?? null
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
}

// The scanned agents joined with their profiles and live activity. `agentPath` narrows to one.
// An uploaded picture, stored inline as a small data URL. The app downscales before upload; the cap
// keeps a directory of a hundred agents light, since every poll carries them.
export const MAX_AVATAR_CHARS = 60_000
const AVATAR_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/
function validAvatar(value) {
  if (value == null || value === '') return null
  if (typeof value !== 'string' || !AVATAR_RE.test(value)) throw fail(400, 'avatar must be a PNG, JPEG, WebP or GIF data URL')
  if (value.length > MAX_AVATAR_CHARS) throw fail(400, `avatar is too large (max ${Math.round(MAX_AVATAR_CHARS / 1024)} KB as a data URL); use a smaller image`)
  return value
}

export function getAgentDirectory(db, { agentPath = null } = {}) {
  const categories = listCategories(db)
  const known = new Set(categories.map(c => c.id))
  const primary = primaryCategoryId(db)
  const where = agentPath ? 'WHERE a.path = ?' : ''
  const rows = db.prepare(`
    SELECT a.path, a.name, a.context, a.project, a.description, a.coding, a.relative_path, a.folder,
           p.display_name, p.blurb, p.category_id, p.favorite, p.hidden, p.hue, p.wrap_up_prompt, p.avatar
      FROM agents a LEFT JOIN agent_profiles p ON p.agent_path = a.path ${where}
     ORDER BY LOWER(COALESCE(p.display_name, a.name))`).all(...(agentPath ? [agentPath] : []))

  const jobs = new Map()
  for (const j of db.prepare(`
    SELECT agent_path,
           SUM(status = 'running') AS running,
           SUM(status = 'queued') AS queued,
           MAX(COALESCE(completed_at, started_at, created_at)) AS last_activity
      FROM agent_jobs GROUP BY agent_path`).all()) jobs.set(j.agent_path, j)
  const hasConversations = tableExists(db, 'conversations')
  const current = new Map()
  for (const j of db.prepare(`
    SELECT j.agent_path, ${hasConversations ? "COALESCE(t.title, (SELECT 'Talking: ' || COALESCE(c.title, 'a conversation') FROM conversations c WHERE c.id = j.conversation_id))" : 't.title'} AS title
      FROM agent_jobs j LEFT JOIN tasks t ON t.id = j.task_id
     WHERE j.status = 'running' ORDER BY j.started_at DESC`).all()) {
    if (!current.has(j.agent_path)) current.set(j.agent_path, j.title)
  }
  const conversations = new Map()
  if (hasConversations) {
    for (const c of db.prepare(`SELECT agent_path, COUNT(*) AS open FROM conversations WHERE status = 'open' GROUP BY agent_path`).all()) conversations.set(c.agent_path, c.open)
  }
  const questions = new Map()
  if (tableExists(db, 'questions')) {
    // Only cards that are the person's: one addressed to another agent does not make its asker
    // "needs you". A database whose questions table predates the recipient column counts them all.
    const mine = db.prepare(`SELECT 1 FROM pragma_table_info('questions') WHERE name = 'addressed_to'`).get() ? ` AND ${forPersonSql()}` : ''
    for (const q of db.prepare(`SELECT agent_path, COUNT(*) AS open, SUM(blocking) AS blocking
                                  FROM questions WHERE status = 'open'${mine} GROUP BY agent_path`).all()) questions.set(q.agent_path, q)
  }

  const agents = rows.map(r => {
    const j = jobs.get(r.path) ?? {}
    const q = questions.get(r.path) ?? {}
    const name = r.display_name || r.name
    const category = r.category_id && known.has(r.category_id)
      ? r.category_id
      : (r.coding && known.has('coding') ? 'coding' : primary)
    const openQuestions = q.open ?? 0
    const running = j.running ?? 0
    const state = openQuestions > 0 ? 'needs_you' : running > 0 ? 'working' : (j.queued ?? 0) > 0 ? 'queued' : 'idle'
    return {
      path: r.path,
      // The folder was scanned once but is gone now (moved, deleted, or the scan root itself is
      // missing, so the scan never ran to forget it). Nothing can run there.
      missing: !fs.existsSync(r.path),
      name,
      scanned_name: r.name,
      initials: initialsFor(name),
      hue: r.hue || hueForPath(r.path),
      blurb: r.blurb || r.description || null,
      context: r.context ?? null,
      project: r.project ?? null,
      coding: !!r.coding,
      folder: r.folder ?? null,
      relative_path: r.relative_path ?? null,
      category_id: category,
      category_chosen: !!(r.category_id && known.has(r.category_id)),
      favorite: !!r.favorite,
      hidden: !!r.hidden,
      state,
      open_questions: openQuestions,
      blocking_questions: q.blocking ?? 0,
      running_jobs: running,
      queued_jobs: j.queued ?? 0,
      current_work: current.get(r.path) ?? null,
      open_conversations: conversations.get(r.path) ?? 0,
      wrap_up_prompt: r.wrap_up_prompt ?? null,
      avatar: r.avatar ?? null,
      last_activity: j.last_activity ?? null,
    }
  })
  if (!agentPath) return { agents, categories }
  // One agent: also its recent work, newest first (the One agent screen's "Recent work").
  const recent = db.prepare(`
    SELECT j.id, j.task_id, t.title AS task_title, j.status, j.session_id, j.created_at, j.started_at, j.completed_at
      FROM agent_jobs j LEFT JOIN tasks t ON t.id = j.task_id
     WHERE j.agent_path = ? ${hasConversations ? 'AND j.conversation_id IS NULL' : ''}
     ORDER BY COALESCE(j.started_at, j.created_at) DESC LIMIT 20`).all(agentPath)
  return { agents, categories, recent }
}
