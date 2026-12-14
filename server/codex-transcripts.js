// Codex session files as chat, the Codex counterpart of server/transcripts.js. Codex writes every
// session to $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl (default
// ~/.codex), turns run by `codex exec` and typed into the TUI alike. This module finds that file
// and turns it into the same chat items readTranscript returns:
//
//   { kind: 'user' | 'assistant', text, at }
//   { kind: 'tools', calls: [{ name, summary, ok }], at }
//   { kind: 'compact', at }
//
// Codex has changed its record shapes between versions, so both are read:
// - newer (0.16x): event_msg `item_completed` with item.type UserMessage, AgentMessage,
//   CommandExecution, FileChange, McpToolCall, WebSearch
// - older: event_msg `user_message`, `agent_message`, `exec_command_end`, `patch_apply_end`,
//   `mcp_tool_call_end`, `web_search_end`
// `response_item` records (what the model saw, including injected context) are not shown.
// A turn is open from `task_started` until `task_complete` / `turn_aborted`.

import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { stripQalatraNotes, stripPasteMarkers } from './transcripts.js'
import { descendants, processChildren } from './live-session.js'

const MAX_TEXT = 40_000
const CACHE_LIMIT = 24
const SESSION_RE = /^[a-zA-Z0-9-]{8,80}$/
const ROLLOUT_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const cache = new Map() // file -> parse state
const located = new Map() // session id -> file

/** Codex home dirs to look in: $CODEX_HOME, then ~/.codex. */
export function codexHomes({ home = os.homedir(), env = process.env } = {}) {
  const dirs = [env.CODEX_HOME, path.join(home, '.codex')].filter(Boolean).map(d => path.resolve(d))
  return [...new Set(dirs)].filter(d => { try { return fs.statSync(path.join(d, 'sessions')).isDirectory() } catch { return false } })
}

/** Every rollout file, newest day folder first. Day folders keep this to a few readdir calls per day. */
function rolloutFiles({ homes = codexHomes(), days = null } = {}) {
  const out = []
  for (const h of homes) {
    const root = path.join(h, 'sessions')
    const sorted = dir => { try { return fs.readdirSync(dir).sort().reverse() } catch { return [] } }
    let seenDays = 0
    for (const y of sorted(root)) for (const m of sorted(path.join(root, y))) for (const d of sorted(path.join(root, y, m))) {
      if (days != null && seenDays++ >= days) return out
      const dir = path.join(root, y, m, d)
      for (const name of sorted(dir)) if (ROLLOUT_RE.test(name)) out.push(path.join(dir, name))
    }
  }
  return out
}

/** Absolute path of a Codex session's file, or null. */
export function findCodexTranscript(sessionId, { homes = null } = {}) {
  if (!sessionId || !SESSION_RE.test(sessionId)) return null
  const hit = located.get(sessionId)
  if (hit && fs.existsSync(hit)) return hit
  for (const file of rolloutFiles({ homes: homes ?? codexHomes() })) {
    if (file.endsWith(`-${sessionId}.jsonl`)) { located.set(sessionId, file); return file }
  }
  return null
}

export function codexTranscriptExists(sessionId, opts = {}) {
  return Boolean(findCodexTranscript(sessionId, opts))
}

function clip(s, n = MAX_TEXT) {
  return s.length > n ? `${s.slice(0, n)}\n\n[… ${s.length - n} more characters]` : s
}

function short(value, n = 90) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

/** `["/bin/zsh", "-lc", "ls"]` → `ls`; a plain string stays as it is. */
function commandText(command) {
  if (Array.isArray(command)) {
    const i = command.findIndex(a => a === '-lc' || a === '-c')
    return String(i >= 0 && command[i + 1] != null ? command[i + 1] : command.join(' '))
  }
  return String(command ?? '')
}

/** One line for a shell command, using Codex's own parse when it has one. */
export function summarizeCommand(command, parsed) {
  const first = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : null
  if (first?.type === 'read' && (first.name || first.path)) return `Read ${path.basename(String(first.name || first.path))}`
  if (first?.type === 'list_files') return `Listed ${first.path ? path.basename(String(first.path)) : 'files'}`
  if (first?.type === 'search' && first.query) return `Searched for “${short(first.query, 50)}”`
  return `Ran ${short(commandText(command), 70)}`
}

function fileChangeSummary(changes) {
  const names = changes && typeof changes === 'object'
    ? (Array.isArray(changes) ? changes.map(c => c?.path) : Object.keys(changes)).filter(Boolean).map(p => path.basename(String(p)))
    : []
  if (!names.length) return 'Edited files'
  return names.length === 1 ? `Edited ${names[0]}` : `Edited ${names[0]} and ${names.length - 1} more`
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => typeof b?.text === 'string').map(b => b.text).join('\n')
}

function emptyState() {
  return { size: 0, mtimeMs: 0, offset: 0, carry: '', items: [], title: null, lastAt: null, lastUserAt: null, open: false, cwd: null }
}

function pushTools(state, call, at) {
  const last = state.items[state.items.length - 1]
  if (last?.kind === 'tools') { last.calls.push(call); last.at_end = at }
  else state.items.push({ kind: 'tools', calls: [call], at, at_end: at })
}

function pushText(state, kind, raw, at) {
  let text = String(raw ?? '')
  if (kind === 'user') text = stripPasteMarkers(stripQalatraNotes(text))
  text = text.trim()
  if (!text) return
  const last = state.items[state.items.length - 1]
  // Some versions write a message both as an event and as an item; show it once.
  if (last?.kind === kind && last.text === clip(text)) return
  state.items.push({ kind, text: clip(text), at })
  if (kind === 'user') {
    state.lastUserAt = at
    if (!state.title) state.title = short(text, 120)
  }
}

function applyItem(state, item, at) {
  switch (item?.type) {
    case 'UserMessage': pushText(state, 'user', textOf(item.content), at); return
    case 'AgentMessage': pushText(state, 'assistant', textOf(item.content) || item.text, at); return
    case 'CommandExecution':
      pushTools(state, { name: 'shell', summary: summarizeCommand(item.command, item.parsed_cmd), ok: item.exit_code == null ? null : item.exit_code === 0 }, at); return
    case 'FileChange':
      pushTools(state, { name: 'apply_patch', summary: fileChangeSummary(item.changes), ok: item.status ? item.status === 'completed' : null }, at); return
    case 'McpToolCall':
      pushTools(state, { name: `mcp__${item.server}__${item.tool}`, summary: `Called ${short(item.server, 30)}: ${short(item.tool, 50)}`, ok: item.error ? false : item.status ? item.status === 'completed' : null }, at); return
    case 'WebSearch':
      pushTools(state, { name: 'web_search', summary: `Searched the web for “${short(item.query, 60)}”`, ok: true }, at); return
    default:
  }
}

function applyRecord(state, o) {
  const at = o.timestamp ?? null
  if (at) state.lastAt = at
  const p = o.payload ?? {}
  if (o.type === 'session_meta') { state.cwd = p.cwd ?? state.cwd; return }
  if (o.type === 'compacted') { if (state.items[state.items.length - 1]?.kind !== 'compact') state.items.push({ kind: 'compact', at }); return }
  if (o.type !== 'event_msg') return
  switch (p.type) {
    case 'task_started': state.open = true; return
    case 'task_complete': case 'turn_aborted': state.open = false; return
    case 'item_completed': applyItem(state, p.item, at); return
    case 'user_message': pushText(state, 'user', p.message, at); return
    case 'agent_message': pushText(state, 'assistant', p.message, at); return
    case 'exec_command_end':
      pushTools(state, { name: 'shell', summary: summarizeCommand(p.command, p.parsed_cmd), ok: p.exit_code == null ? null : p.exit_code === 0 }, at); return
    case 'patch_apply_end':
      pushTools(state, { name: 'apply_patch', summary: fileChangeSummary(p.changes), ok: p.success !== false }, at); return
    case 'mcp_tool_call_end': {
      const inv = p.invocation ?? {}
      pushTools(state, { name: `mcp__${inv.server}__${inv.tool}`, summary: `Called ${short(inv.server, 30)}: ${short(inv.tool, 50)}`, ok: p.result?.Err ? false : true }, at); return
    }
    case 'web_search_end': pushTools(state, { name: 'web_search', summary: `Searched the web for “${short(p.query, 60)}”`, ok: true }, at); return
    case 'context_compacted': if (state.items[state.items.length - 1]?.kind !== 'compact') state.items.push({ kind: 'compact', at }); return
    default:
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
      const buf = Buffer.alloc(4 * 1024 * 1024)
      while (state.offset < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - state.offset), state.offset)
        if (n <= 0) break
        state.offset += n
        const lines = (state.carry + buf.subarray(0, n).toString('utf8')).split('\n')
        state.carry = lines.pop() ?? ''
        for (const line of lines) {
          if (!line) continue
          let o
          try { o = JSON.parse(line) } catch { continue }
          applyRecord(state, o)
        }
      }
    } finally { fs.closeSync(fd) }
  }
  state.size = st.size
  state.mtimeMs = st.mtimeMs
  cache.delete(file)
  cache.set(file, state)
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value)
  return state
}

/** A page of a Codex session's chat, in readTranscript's shape. Null when there is no file (yet). */
export function readCodexTranscript(sessionId, { limit = 150, before = null, after = null, homes = null } = {}) {
  const file = findCodexTranscript(sessionId, { homes })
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
  return {
    session_id: sessionId,
    total,
    start,
    items: state.items.slice(start, end).map((item, i) => ({ index: start + i, ...item, calls: item.calls ? item.calls.map(c => ({ ...c })) : undefined })),
    title: state.title,
    last_activity_at: state.lastAt,
    turn_open: state.open,
    last_user_at: state.lastUserAt ?? null,
    asking: null,
    modified_at: new Date(state.mtimeMs).toISOString(),
  }
}

/** First line of a rollout: its session_meta ({ id, cwd, timestamp, source, … }), or null. */
const metaCache = new Map() // file -> session_meta payload (written once, never changes)
function sessionMeta(file) {
  if (metaCache.has(file)) return metaCache.get(file)
  const meta = readSessionMeta(file)
  if (meta) {
    metaCache.set(file, meta)
    while (metaCache.size > 2000) metaCache.delete(metaCache.keys().next().value)
  }
  return meta
}
function readSessionMeta(file) {
  let fd = null
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(256 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    const first = buf.subarray(0, n).toString('utf8').split('\n')[0]
    const o = JSON.parse(first)
    return o?.type === 'session_meta' ? o.payload ?? null : null
  } catch { return null } finally { if (fd !== null) try { fs.closeSync(fd) } catch {} }
}

/**
 * Whether a rollout is a session someone started (TUI or exec), not one Codex spawned. Subagents
 * ("spawn an agent to…") write their own rollouts in the same folder: `source` is
 * `{ subagent: { thread_spawn: { parent_thread_id } } }`, `thread_source` is 'subagent', they carry
 * `forked_from_id`/`parent_thread_id`, and their `session_id` is the parent's while `id` is their
 * own. They also inherit the parent's history, Qalatra note included, so the note alone can't tell
 * them apart. Resuming one opens a side thread, not the conversation.
 */
export function isTopLevelCodexSession(meta) {
  if (!meta) return false
  if (meta.source && typeof meta.source === 'object') return false
  if (meta.thread_source && meta.thread_source !== 'user') return false
  if (meta.forked_from_id || meta.parent_thread_id) return false
  if (meta.session_id && meta.id && meta.session_id !== meta.id) return false
  return true
}

// The note withCodexNote puts on a chat's first message (conversationSystemNote's opening words).
const NOTE_RE = /<qalatra-note>You are in a Qalatra conversation \(id ([a-zA-Z0-9-]{8,80})\)/
const NOTE_SCAN_BYTES = 4 * 1024 * 1024
const noteCache = new Map() // file -> { conversationId } (final) or { size } (looked, not found yet)

/**
 * The Qalatra conversation a rollout was started for: the id in the <qalatra-note> on its first
 * message, or null. The note comes after Codex's injected instructions (AGENTS.md and so on), a
 * few hundred KB in, so the head of the file is read in chunks until it turns up.
 */
export function rolloutConversationId(file) {
  let size
  try { size = fs.statSync(file).size } catch { return null }
  const hit = noteCache.get(file)
  if (hit && ('conversationId' in hit || hit.size === size)) return hit.conversationId ?? null
  let fd = null
  let found = null
  try {
    fd = fs.openSync(file, 'r')
    const chunk = Buffer.alloc(256 * 1024)
    let carry = ''
    for (let pos = 0; pos < Math.min(size, NOTE_SCAN_BYTES);) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos)
      if (n <= 0) break
      pos += n
      const text = carry + chunk.subarray(0, n).toString('utf8')
      const m = NOTE_RE.exec(text)
      if (m) { found = m[1]; break }
      carry = text.slice(-200)
    }
  } catch { return null } finally { if (fd !== null) try { fs.closeSync(fd) } catch {} }
  // A note found, or a file past the scan window without one, is final. A young file may not have
  // its first message yet, so it is looked at again once it grows.
  noteCache.set(file, found || size >= NOTE_SCAN_BYTES ? { conversationId: found } : { size })
  while (noteCache.size > 500) noteCache.delete(noteCache.keys().next().value)
  return found
}

/** What is known about one Codex session: { id, file, cwd, topLevel, conversationId, parentId }, or null. */
export function codexSessionInfo(sessionId, { homes = null } = {}) {
  const file = findCodexTranscript(sessionId, { homes })
  if (!file) return null
  const meta = sessionMeta(file)
  const parentId = meta?.source?.subagent?.thread_spawn?.parent_thread_id ?? meta?.parent_thread_id ?? meta?.forked_from_id ?? null
  return { id: sessionId, file, cwd: meta?.cwd ?? null, topLevel: isTopLevelCodexSession(meta), conversationId: rolloutConversationId(file), parentId }
}

function sameFolder(a, b) {
  if (!a || !b) return false
  const norm = p => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
  return a === b || norm(a) === norm(b)
}

/**
 * Recent Codex sessions started in a folder, newest first, in listFolderSessions' shape (the
 * "resume a session" choices when Codex exits in a Live terminal or the terminal ended). Looks at
 * the last 30 days. Subagent sessions are left out: they are side threads of another session.
 */
export function listCodexFolderSessions(cwd, { limit = 15, homes = null, preview = false } = {}) {
  const found = []
  for (const file of rolloutFiles({ homes: homes ?? codexHomes(), days: 30 })) {
    const meta = sessionMeta(file)
    if (!meta || !sameFolder(meta.cwd, cwd) || !isTopLevelCodexSession(meta)) continue
    let st
    try { st = fs.statSync(file) } catch { continue }
    const id = meta.id ?? ROLLOUT_RE.exec(path.basename(file))?.[1]
    if (!id) continue
    found.push({ id, file, st })
  }
  found.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
  return found.slice(0, limit).map(({ id, file, st }) => {
    const state = readState(file)
    const lastSaid = state ? [...state.items].reverse().find(i => i.kind === 'user' || i.kind === 'assistant') : null
    return {
      session_id: id,
      size: st.size,
      last_activity_at: st.mtime.toISOString(),
      config_dir: null,
      account: 'codex',
      title: state?.title ?? null,
      // The Qalatra conversation whose note this session carries, so a picker can mark the match.
      note_conversation_id: rolloutConversationId(file),
      ...(preview ? { preview: lastSaid ? { role: lastSaid.kind, text: short(lastSaid.text, 220) } : null } : {}),
    }
  })
}

/** pid -> command name for the given pids: /proc on Linux, one `ps` call elsewhere. */
function processNames(pids) {
  const names = new Map()
  let proc = true
  for (const pid of pids) {
    try { names.set(pid, fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim()) } catch { proc = false; break }
  }
  if (proc) return names
  const r = spawnSync('ps', ['-A', '-o', 'pid=,comm='], { encoding: 'utf8', timeout: 3000 })
  const wanted = new Set(pids)
  for (const line of (r.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (m && wanted.has(Number(m[1]))) names.set(Number(m[1]), path.basename(m[2].trim()))
  }
  return names
}

/**
 * The Codex session a Live chat's terminal is running, or null when none can be told yet. Codex
 * picks its own id and doesn't keep the file open, so the process can't be asked; the folder's
 * session files are matched to the chat instead. Only top-level sessions count (never a subagent's),
 * and once the chat holds one that is its own it stays put:
 *
 * 1. `current` is a top-level session in this folder carrying this chat's note → it (pinned).
 * 2. A top-level session in the folder carrying this chat's note, touched since `since` → the most
 *    recently written one (the chat's first message carries the note; see withCodexNote).
 * 3. `current` is a top-level session in this folder with no other chat's note (one resumed from
 *    the picker, or started by typing straight into the TUI) → it.
 * 4. A top-level session started since `since` with no Qalatra note at all → the newest. This is
 *    a chat whose terminal was opened before any message, so its first message had no note.
 *
 * Sessions carrying another chat's note are never picked. `/new` inside the TUI is therefore not
 * followed once the chat is pinned; the resume picker covers that.
 */
export function codexSessionForConversation({ conversationId, cwd, current = null, since = Date.now() }, { homes = null } = {}) {
  const cur = current ? codexSessionInfo(current, { homes }) : null
  const curUsable = Boolean(cur && cur.topLevel && sameFolder(cur.cwd, cwd) && (!cur.conversationId || cur.conversationId === conversationId))
  if (curUsable && cur.conversationId === conversationId) return current
  let mine = null
  let fresh = null
  for (const file of rolloutFiles({ homes: homes ?? codexHomes(), days: 2 })) {
    let st
    try { st = fs.statSync(file) } catch { continue }
    if (st.mtimeMs < since - 5_000) continue
    const meta = sessionMeta(file)
    if (!meta || !sameFolder(meta.cwd, cwd) || !isTopLevelCodexSession(meta)) continue
    const id = meta.id ?? ROLLOUT_RE.exec(path.basename(file))?.[1]
    if (!id) continue
    const owner = rolloutConversationId(file)
    if (owner === conversationId) {
      if (!mine || st.mtimeMs > mine.at) mine = { id, file, at: st.mtimeMs }
    } else if (!owner && !curUsable) {
      const started = Date.parse(meta.timestamp ?? '') || st.birthtimeMs || st.ctimeMs
      if (started >= since - 5_000 && (!fresh || started > fresh.at)) fresh = { id, file, at: started }
    }
  }
  const pick = mine ?? (curUsable ? { id: current } : fresh)
  if (pick?.file) located.set(pick.id, pick.file)
  return pick?.id ?? null
}

/**
 * A chat's own Codex session, found from scratch: the most recently written top-level session in
 * the folder (last 30 days) carrying this chat's note, or null. Used before resuming when the
 * stored id is missing or not resumable (a subagent's, from before subagents were told apart).
 */
export function findCodexConversationSession(conversationId, cwd, { homes = null } = {}) {
  let best = null
  for (const file of rolloutFiles({ homes: homes ?? codexHomes(), days: 30 })) {
    const meta = sessionMeta(file)
    if (!meta || !sameFolder(meta.cwd, cwd) || !isTopLevelCodexSession(meta)) continue
    if (rolloutConversationId(file) !== conversationId) continue
    let st
    try { st = fs.statSync(file) } catch { continue }
    const id = meta.id ?? ROLLOUT_RE.exec(path.basename(file))?.[1]
    if (id && (!best || st.mtimeMs > best.at)) best = { id, file, at: st.mtimeMs }
  }
  if (best) located.set(best.id, best.file)
  return best?.id ?? null
}

/**
 * Whether a stored session id is one a chat can resume: a top-level session in the chat's folder
 * that is not another chat's.
 */
export function codexSessionResumable(sessionId, { conversationId, cwd, homes = null } = {}) {
  const info = sessionId ? codexSessionInfo(sessionId, { homes }) : null
  return Boolean(info && info.topLevel && sameFolder(info.cwd, cwd) && (!info.conversationId || info.conversationId === conversationId))
}

/**
 * The Codex process under a Live terminal's pane: { pid, sessionId, status }, or null when no
 * Codex is running there (it exited to the shell). sessionId is the chat's session as
 * codexSessionForConversation finds it; null before the first turn. Status is 'busy' mid-turn,
 * else 'idle'.
 */
export function codexSessionInPane(panePids, { conversationId = null, cwd = null, since = Date.now(), current = null, children = null } = {}) {
  if (!panePids?.length) return null
  const pids = descendants(panePids, children ?? processChildren())
  const names = processNames(pids)
  const pid = pids.find(p => /^codex/i.test(names.get(p) ?? ''))
  if (!pid) return null
  const sessionId = cwd ? codexSessionForConversation({ conversationId, cwd, current, since }) : null
  const file = sessionId ? findCodexTranscript(sessionId) : null
  return { pid, sessionId, cwd, status: file && readState(file)?.open ? 'busy' : 'idle' }
}

export function _resetCodexCache() { cache.clear(); located.clear(); noteCache.clear(); metaCache.clear() }
