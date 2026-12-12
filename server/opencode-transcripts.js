// OpenCode sessions as chat items, the same shape transcripts.js gives for Claude:
//
//   { kind: 'user' | 'assistant', text, at }
//   { kind: 'tools', calls: [{ name, summary, ok }], at }
//
// OpenCode keeps its sessions in a SQLite database of its own, so they are read with its own
// `opencode export <session>` (JSON: { info, messages: [{ info, parts }] }) rather than by opening
// that database. The export is re-run only when the database changed since the last read.

import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { stripQalatraNotes, stripPasteMarkers } from './transcripts.js'
import { cliPath } from './cli-runtimes.js'

const SESSION_RE = /^ses_[a-zA-Z0-9]{8,76}$/
const MAX_TEXT = 60_000
const cache = new Map() // session id → { stamp, state }

/** An OpenCode session id is one OpenCode minted; the chat's placeholder (a UUID) is not. */
export function opencodeSessionExists(sessionId) {
  return SESSION_RE.test(String(sessionId ?? ''))
}

function dataDir() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode')
}

/** Changes whenever OpenCode writes: its database and write-ahead log's sizes and mtimes. */
function dbStamp() {
  return ['opencode.db', 'opencode.db-wal'].map(name => {
    try { const st = fs.statSync(path.join(dataDir(), name)); return `${st.size}:${st.mtimeMs}` } catch { return '-' }
  }).join('|')
}

const clip = s => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n\n[… ${s.length - MAX_TEXT} more characters]` : s)
const short = (value, n = 90) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

function toolSummary(part) {
  const input = part.state?.input ?? {}
  const tool = String(part.tool ?? 'tool')
  if (tool === 'bash') return `Ran ${short(input.command, 70)}`
  if (tool === 'read') return `Read ${path.basename(String(input.filePath ?? input.path ?? 'a file'))}`
  if (tool === 'edit' || tool === 'write' || tool === 'patch') return `Edited ${path.basename(String(input.filePath ?? input.path ?? 'a file'))}`
  if (tool === 'grep' || tool === 'glob') return `Searched for “${short(input.pattern, 50)}”`
  if (tool === 'list') return `Listed ${input.path ? path.basename(String(input.path)) : 'files'}`
  if (tool === 'webfetch') return `Fetched ${short(input.url, 60)}`
  return short(part.state?.title || `Called ${tool}`, 80)
}

/** A message sent with `opencode run` is stored wrapped in double quotes when it has spaces. */
function userText(raw) {
  let text = String(raw ?? '')
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1)
  return stripPasteMarkers(stripQalatraNotes(text)).trim()
}

/** `opencode export` output → { items, title, lastAt, lastUserAt, open }. Exported for tests. */
export function parseOpencodeExport(data) {
  const state = { items: [], title: null, lastAt: null, lastUserAt: null, open: false }
  const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)
  const messages = Array.isArray(data?.messages) ? data.messages : []
  for (const m of messages) {
    const role = m?.info?.role
    const at = iso(m?.info?.time?.created) ?? state.lastAt
    for (const part of Array.isArray(m?.parts) ? m.parts : []) {
      if (part?.type === 'text' && !part.synthetic) {
        const text = role === 'user' ? userText(part.text) : String(part.text ?? '').trim()
        if (!text) continue
        state.items.push({ kind: role === 'user' ? 'user' : 'assistant', text: clip(text), at })
        if (role === 'user') { state.lastUserAt = at; if (!state.title) state.title = short(text, 120) }
      } else if (part?.type === 'tool') {
        const status = part.state?.status
        const call = { name: String(part.tool ?? 'tool'), summary: toolSummary(part), ok: status === 'completed' ? true : status === 'error' ? false : null }
        const last = state.items[state.items.length - 1]
        if (last?.kind === 'tools') { last.calls.push(call); last.at_end = at } else state.items.push({ kind: 'tools', calls: [call], at, at_end: at })
      }
    }
    if (at) state.lastAt = at
  }
  const last = messages[messages.length - 1]
  // A turn is running while the last message is the user's, or an assistant's that hasn't finished.
  state.open = !!last && (last.info?.role === 'user' || !last.info?.time?.completed)
  if (data?.info?.title && !state.title) state.title = short(data.info.title, 120)
  return state
}

function readState(sessionId) {
  const stamp = dbStamp()
  const hit = cache.get(sessionId)
  if (hit && hit.stamp === stamp) return hit.state
  const run = spawnSync(cliPath('opencode'), ['export', sessionId], { encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  if (run.status !== 0 || !run.stdout) return hit?.state ?? null
  let state
  // The JSON may follow a line or two of CLI chatter.
  try { state = parseOpencodeExport(JSON.parse(run.stdout.slice(run.stdout.indexOf('{')))) } catch { return hit?.state ?? null }
  state.readAt = Date.now()
  cache.set(sessionId, { stamp, state })
  if (cache.size > 50) cache.delete(cache.keys().next().value)
  return state
}

/** Same result shape as readTranscript/readCodexTranscript; null when there is no such session. */
export function readOpencodeTranscript(sessionId, { limit = 150, before = null, after = null } = {}) {
  if (!opencodeSessionExists(sessionId)) return null
  const state = readState(sessionId)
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
    modified_at: state.lastAt ?? new Date(state.readAt).toISOString(),
  }
}
