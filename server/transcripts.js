// Claude session transcripts as chat. A conversation (server/conversations.js) is one Claude Code
// session; Claude writes every turn to <config>/projects/<encoded cwd>/<session>.jsonl, and that
// file is the record of the whole conversation — turns Qalatra ran, turns typed into a terminal on
// the same session, compactions. This module finds that file and turns it into chat items:
//
//   { kind: 'user' | 'assistant', text, at }       what Justin said / what the agent said
//   { kind: 'tools', calls: [{ name, summary, ok }], at }   a run of tool calls, one compact line each
//   { kind: 'compact', at }                         Claude compacted the session here
//
// Parsing is incremental: a cached entry remembers how far into the file it read, so polling a
// long, growing transcript reads only the new bytes. Reads never throw on a malformed line.

import fs from 'fs'
import os from 'os'
import path from 'path'

const MAX_TEXT = 40_000
const CACHE_LIMIT = 24
const cache = new Map() // file -> { size, mtimeMs, offset, carry, items, pendingTools, title, lastAt, lastKind, open }

/** How Claude names a project folder: every non-alphanumeric character of the cwd becomes '-'. */
export function encodeProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-')
}

/** Claude config dirs to look in: $CLAUDE_CONFIG_DIR, ~/.claude, and per-profile ~/.claude-* dirs. */
export function claudeConfigDirs({ home = os.homedir(), env = process.env, extra = [] } = {}) {
  const dirs = [...extra, env.CLAUDE_CONFIG_DIR, path.join(home, '.claude')].filter(Boolean)
  try {
    for (const name of fs.readdirSync(home)) {
      if (name.startsWith('.claude-') && !name.endsWith('.json')) dirs.push(path.join(home, name))
    }
  } catch {}
  return [...new Set(dirs.map(d => path.resolve(d)))].filter(d => {
    try { return fs.statSync(path.join(d, 'projects')).isDirectory() } catch { return false }
  })
}

const SESSION_RE = /^[a-zA-Z0-9-]{8,80}$/

// Claude names the project folder after process.cwd(), which is the resolved path (on macOS /var is
// /private/var, and agent folders are often reached through symlinks). Try both spellings.
function cwdVariants(cwd) {
  const out = [cwd]
  try { const real = fs.realpathSync(cwd); if (real !== cwd) out.push(real) } catch {}
  return out
}

/**
 * The CLAUDE_CONFIG_DIR a session must be resumed with, when that is not the one Claude would use
 * anyway (`currentDir`, default ~/.claude); null otherwise. A session started under another profile
 * (~/.claude-<name>, e.g. picked from a terminal that runs that profile) is only found there:
 * `claude --resume <id>` without it fails with "No conversation found with session ID".
 */
export function sessionConfigDir(sessionId, { cwd = null, currentDir = null, home = os.homedir(), configDirs = null } = {}) {
  const file = findTranscript(sessionId, { cwd, configDirs })
  if (!file) return null
  const dir = path.resolve(path.dirname(file), '..', '..')
  const current = path.resolve(currentDir || path.join(home, '.claude'))
  return dir === current ? null : dir
}

/** Absolute path of a session's transcript, or null. Looks in the cwd's own folder first. */
export function findTranscript(sessionId, { cwd = null, configDirs = null } = {}) {
  if (!sessionId || !SESSION_RE.test(sessionId)) return null
  const dirs = configDirs ?? claudeConfigDirs()
  const file = `${sessionId}.jsonl`
  if (cwd) {
    for (const variant of cwdVariants(cwd)) {
      for (const d of dirs) {
        const p = path.join(d, 'projects', encodeProjectDir(variant), file)
        if (fs.existsSync(p)) return p
      }
    }
  }
  for (const d of dirs) {
    let projects = []
    try { projects = fs.readdirSync(path.join(d, 'projects')) } catch { continue }
    for (const proj of projects) {
      const p = path.join(d, 'projects', proj, file)
      if (fs.existsSync(p)) return p
    }
  }
  return null
}

/**
 * Recent sessions started in a folder (any config dir), newest first — the "continue a terminal
 * session" picker. Title comes from Claude's own ai-title, else the first thing Justin typed.
 */
export function listFolderSessions(cwd, { limit = 15, configDirs = null, preview = false } = {}) {
  const dirs = configDirs ?? claudeConfigDirs()
  const found = []
  const seen = new Set()
  for (const d of dirs) for (const variant of cwdVariants(cwd)) {
    const dir = path.join(d, 'projects', encodeProjectDir(variant))
    if (seen.has(dir)) continue
    seen.add(dir)
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      try {
        const st = fs.statSync(path.join(dir, name))
        if (!st.isFile() || st.size === 0) continue
        found.push({ session_id: name.slice(0, -6), file: path.join(dir, name), size: st.size, last_activity_at: st.mtime.toISOString(), config_dir: d, account: accountName(d) })
      } catch {}
    }
  }
  found.sort((a, b) => b.last_activity_at.localeCompare(a.last_activity_at))
  // The same session can sit under two spellings of one folder; keep the newest copy.
  const unique = found.filter((s, i) => found.findIndex(o => o.session_id === s.session_id) === i)
  return unique.slice(0, limit).map(s => ({ ...s, title: peekTitle(s.file), ...(preview ? { preview: lastSaid(s.file) } : {}), file: undefined }))
}

// Claude rewrites its ai-title record as the session goes, so the newest one is near the end; the
// first thing Justin typed is near the start. Read 256 KB from each end, never the whole file.
function readSlice(fd, size, fromEnd) {
  const len = Math.min(size, 256 * 1024)
  const buf = Buffer.alloc(len)
  const n = fs.readSync(fd, buf, 0, len, fromEnd ? size - len : 0)
  return buf.subarray(0, n).toString('utf8').split('\n')
}

function peekTitle(file) {
  let fd = null
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const tail = readSlice(fd, size, true)
    for (let i = tail.length - 1; i >= 0; i--) {
      if (!tail[i].includes('"ai-title"')) continue
      try { const o = JSON.parse(tail[i]); if (o.aiTitle) return String(o.aiTitle).slice(0, 120) } catch {}
    }
    for (const line of readSlice(fd, size, false)) {
      let o
      try { o = JSON.parse(line) } catch { continue }
      if (o.type === 'ai-title' && o.aiTitle) return String(o.aiTitle).slice(0, 120)
      if (o.type === 'user' && !o.isMeta && !o.isSidechain) {
        const text = userText(o.message?.content).replace(/<\/?pasted_content[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
        if (text) return text.slice(0, 120)
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) try { fs.closeSync(fd) } catch {}
  }
}

// Text Justin typed, minus harness wrappers (slash-command echoes, system reminders, tool output).
/**
 * Claude Code wraps text pasted into its terminal in `<pasted_content id="…">` … `</pasted_content
 * id="…">` so the model knows it was pasted; a paste that itself held those markers keeps them
 * escaped (`<\pasted_content …>`, `<\/pasted_content …>`). The chat shows what the person wrote, so
 * the markers go and the pasted text stays.
 */
export function stripPasteMarkers(text) {
  if (!text || !text.includes('pasted_content')) return text
  return text.replace(/<\\?\/?pasted_content(?:\s+id="[^"]*")?\s*>/g, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Text Qalatra adds to a message for the agent only (e.g. the closing reminder), wrapped in
 * <qalatra-note> tags so the chat can drop it.
 */
export function stripQalatraNotes(text) {
  if (!text || !text.includes('<qalatra-note>')) return text
  return text.replace(/\s*<qalatra-note>[\s\S]*?<\/qalatra-note>\s*/g, '\n').trim()
}

function userText(content) {
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) text = content.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  if (!text) return ''
  if (/^\s*<(local-command-stdout|local-command-stderr|command-name|command-message|bash-stdout|bash-stderr)>/.test(text)) return ''
  return stripQalatraNotes(text).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<[a-z-]+-hook[^>]*>[\s\S]*?<\/[a-z-]+-hook>/g, '').trim()
}

function clip(s, n = MAX_TEXT) {
  return s.length > n ? `${s.slice(0, n)}\n\n[… ${s.length - n} more characters]` : s
}

function short(value, n = 90) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

function base(p) {
  return p ? path.basename(String(p)) : ''
}

/** One line for a tool call: "Edited App.tsx", "Ran npm test", "Called FlightDesk: list_tasks". */
export function summarizeTool(name, input = {}) {
  const i = input && typeof input === 'object' ? input : {}
  switch (name) {
    case 'Read': return `Read ${base(i.file_path)}`
    case 'Edit': case 'MultiEdit': return `Edited ${base(i.file_path)}`
    case 'Write': return `Wrote ${base(i.file_path)}`
    case 'NotebookEdit': return `Edited ${base(i.notebook_path)}`
    case 'Bash': return i.description ? short(i.description) : `Ran ${short(i.command, 70)}`
    case 'Grep': return `Searched for “${short(i.pattern, 50)}”`
    case 'Glob': return `Listed ${short(i.pattern, 60)}`
    case 'WebFetch': return `Fetched ${short(i.url, 70)}`
    case 'WebSearch': return `Searched the web for “${short(i.query, 60)}”`
    case 'Agent': case 'Task': return `Started a helper: ${short(i.description || i.prompt, 70)}`
    case 'TodoWrite': return 'Updated its to-do list'
    case 'Skill': return `Used skill ${short(i.skill ?? i.command, 50)}`
    case 'ToolSearch': return 'Loaded tools'
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(String(name))
      if (m) return `Called ${m[1].replace(/^claude_ai_/, '').replace(/[_-]+/g, ' ')}: ${m[2]}`
      return `Used ${name}`
    }
  }
}

function emptyState() {
  return { size: 0, mtimeMs: 0, offset: 0, carry: '', items: [], pending: new Map(), asking: new Map(), title: null, lastAt: null, open: false }
}

function pushTools(state, call, at) {
  const last = state.items[state.items.length - 1]
  if (last?.kind === 'tools') {
    last.calls.push(call)
    last.at_end = at
  } else {
    state.items.push({ kind: 'tools', calls: [call], at, at_end: at })
  }
}

// A compaction writes a boundary and a summary; show one marker.
function pushCompact(state, at) {
  if (state.items[state.items.length - 1]?.kind !== 'compact') state.items.push({ kind: 'compact', at })
}

/**
 * AskUserQuestion's questions, trimmed to what the chat shows. In a Live terminal the tool waits
 * for a keypress, and the transcript holds the whole question from the moment it is asked; without
 * this the chat could only show an unfinished tool call and a spinner.
 */
function askedQuestions(input) {
  const list = Array.isArray(input?.questions) ? input.questions : []
  return list.slice(0, 8).map(q => ({
    question: String(q?.question ?? '').slice(0, 2000),
    header: q?.header ? String(q.header).slice(0, 60) : null,
    multi_select: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 8).map(o => ({
      label: String(o?.label ?? '').slice(0, 500),
      description: o?.description ? String(o.description).slice(0, 1000) : null,
    })),
  })).filter(q => q.question && q.options.length)
}

function applyRecord(state, o) {
  if (o.isSidechain) return
  const at = o.timestamp ?? null
  if (at) state.lastAt = at
  if (o.type === 'ai-title' && o.aiTitle) { state.title = String(o.aiTitle).slice(0, 120); return }
  if (o.type === 'system' && o.subtype === 'compact_boundary') { pushCompact(state, at); return }
  // A message typed while Claude is busy is queued and recorded only as this attachment, never as
  // a `user` record, so without it the chat loses the message (and its "Sent" bubble never clears).
  // Background-task notifications use the same record with another commandMode; those aren't the
  // person's words.
  if (o.type === 'attachment' && o.attachment?.type === 'queued_command') {
    const a = o.attachment
    if (a.commandMode && a.commandMode !== 'prompt') return
    if (a.origin?.kind && a.origin.kind !== 'human') return
    const text = stripPasteMarkers(userText(a.prompt))
    const last = state.items[state.items.length - 1]
    if (text && !(last?.kind === 'user' && last.text === clip(text))) { state.items.push({ kind: 'user', text: clip(text), at }); state.open = true; if (at) state.lastUserAt = at }
    return
  }
  if (o.type === 'user') {
    if (o.isCompactSummary) { pushCompact(state, at); return }
    const content = o.message?.content
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'tool_result' && b.tool_use_id && state.pending.has(b.tool_use_id)) {
          state.pending.get(b.tool_use_id).ok = !b.is_error
          state.pending.delete(b.tool_use_id)
        }
        if (b?.type === 'tool_result' && b.tool_use_id) state.asking.delete(b.tool_use_id)
      }
    }
    if (o.isMeta) return
    const text = stripPasteMarkers(userText(content))
    if (text) { state.items.push({ kind: 'user', text: clip(text), at }); state.open = true; if (at) state.lastUserAt = at }
    return
  }
  if (o.type === 'assistant') {
    const content = o.message?.content
    if (!Array.isArray(content)) return
    for (const b of content) {
      if (b?.type === 'text' && b.text?.trim()) {
        const last = state.items[state.items.length - 1]
        // One assistant message is written as several lines (one per content block); join its text.
        if (last?.kind === 'assistant' && last.message_id && last.message_id === o.message?.id) last.text = clip(`${last.text}\n\n${b.text.trim()}`)
        else state.items.push({ kind: 'assistant', text: clip(b.text.trim()), at, message_id: o.message?.id ?? null })
      } else if (b?.type === 'tool_use') {
        const call = { name: b.name, summary: summarizeTool(b.name, b.input), ok: null }
        if (b.id) state.pending.set(b.id, call)
        if (b.id && b.name === 'AskUserQuestion') {
          const questions = askedQuestions(b.input)
          if (questions.length) state.asking.set(b.id, { id: b.id, at, questions })
        }
        pushTools(state, call, at)
      }
    }
    // A turn ends when the model stops for something other than a tool call.
    const stop = o.message?.stop_reason
    if (stop && stop !== 'tool_use') state.open = false
    else if (stop === 'tool_use') state.open = true
  }
}

function readState(file) {
  let st
  try { st = fs.statSync(file) } catch { cache.delete(file); return null }
  let state = cache.get(file)
  if (!state || st.size < state.offset) state = emptyState()
  if (st.size > state.offset) {
    const fd = fs.openSync(file, 'r')
    try {
      const chunk = 4 * 1024 * 1024
      const buf = Buffer.alloc(chunk)
      while (state.offset < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(chunk, st.size - state.offset), state.offset)
        if (n <= 0) break
        state.offset += n
        const text = state.carry + buf.subarray(0, n).toString('utf8')
        const lines = text.split('\n')
        state.carry = lines.pop() ?? ''
        for (const line of lines) {
          if (!line) continue
          let o
          try { o = JSON.parse(line) } catch { continue }
          applyRecord(state, o)
        }
      }
    } finally {
      fs.closeSync(fd)
    }
  }
  state.size = st.size
  state.mtimeMs = st.mtimeMs
  cache.delete(file)
  cache.set(file, state)
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
  return state
}

/**
 * A page of a session's chat. Items are numbered from 0; `before` returns the `limit` items before
 * that index (scrolling up), otherwise the newest `limit`. `after` returns only items from that
 * index on (polling for new ones). Returns null when the transcript doesn't exist (yet).
 */
export function readTranscript(sessionId, { cwd = null, limit = 150, before = null, after = null, configDirs = null } = {}) {
  const file = findTranscript(sessionId, { cwd, configDirs })
  if (!file) return null
  const state = readState(file)
  if (!state) return null
  const total = state.items.length
  let start, end
  if (after != null) { start = Math.max(0, Math.min(total, Number(after) || 0)); end = total }
  else {
    end = before != null ? Math.max(0, Math.min(total, Number(before) || 0)) : total
    start = Math.max(0, end - Math.max(1, Math.min(1000, Number(limit) || 150)))
  }
  const items = state.items.slice(start, end).map((item, i) => {
    const { message_id, ...rest } = item
    return { index: start + i, ...rest, calls: item.calls ? item.calls.map(c => ({ ...c })) : undefined }
  })
  return {
    session_id: sessionId,
    total,
    start,
    items,
    title: state.title,
    last_activity_at: state.lastAt,
    // Mid-turn by the transcript's own account: a prompt or tool call with no final reply yet.
    turn_open: state.open,
    // When the newest message from the person was recorded, whatever page was asked for.
    last_user_at: state.lastUserAt ?? null,
    // An AskUserQuestion still waiting for its answer (newest), or null.
    asking: [...state.asking.values()].pop() ?? null,
    modified_at: new Date(state.mtimeMs).toISOString(),
  }
}

export function transcriptExists(sessionId, opts = {}) {
  return Boolean(findTranscript(sessionId, opts))
}

export function _resetTranscriptCache() { cache.clear() }

function accountName(dir) {
  const base = path.basename(dir)
  return base === '.claude' ? 'default' : base.replace(/^\.claude-/, '')
}

/** The last user or assistant text in a transcript, from its tail. */
function lastSaid(file) {
  let text = ''
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const len = Math.min(size, 256 * 1024)
      const buf = Buffer.alloc(len)
      fs.readSync(fd, buf, 0, len, size - len)
      text = buf.toString('utf8')
    } finally { fs.closeSync(fd) }
  } catch { return null }
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let rec
    try { rec = JSON.parse(lines[i]) } catch { continue }
    if (rec?.type !== 'user' && rec?.type !== 'assistant') continue
    if (rec.isMeta || rec.isSidechain) continue
    const c = rec.message?.content
    const said = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x?.type === 'text').map(x => x.text).join(' ') : ''
    const clean = said.replace(/<[^>]+>[^<]*<\/[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (clean) return { role: rec.type, text: clean.slice(0, 220) }
  }
  return null
}
