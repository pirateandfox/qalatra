// Which agents this machine can run, so the app offers Claude, Codex and OpenCode only where a chat
// or terminal could actually start one. "Can run" is more than installed: a CLI that isn't signed
// in is reported as such, and OpenCode comes with the models it can launch (`opencode models`,
// which lists only the providers it has credentials for, plus its free ones).
//
// Looked up the way agents are launched (an interactive login shell, so PATH additions from the
// user's profile count) and cached briefly: installing or signing in shows up within a minute.
// Detection is a default, not the last word: settings can hide an agent, force one on when the
// check is wrong for this box, narrow OpenCode's model list, and add terminal commands.

import { execFile } from 'node:child_process'
import os from 'node:os'
import { claudeProfiles } from './claude-profiles.js'

const NAMES = ['claude', 'codex', 'opencode']
const LABELS = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode' }
const TTL_MS = 60_000
const MODEL_RE = /^[\w.@:/-]{1,120}$/
let cached = null
const paths = {}

function shell() {
  if (process.env.SHELL) return process.env.SHELL
  try { const s = os.userInfo().shell; if (s) return s } catch { /* fall through */ }
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

/** The CLI's full path from the last probe (the server's own PATH may not have it), else its name. */
export function cliPath(name) {
  return paths[name] || name
}

/**
 * Parses the probe's output. Lines: `qalatra-cli:<name>=<path>`, `qalatra-auth:<name>=<0|1>`,
 * `qalatra-model:<provider/model>`. Anything else (shell noise) is ignored.
 * → { claude: { path, signedIn }, codex: {…}, opencode: { path, models } }; signedIn null = unknown.
 */
export function parseProbe(stdout) {
  const found = Object.fromEntries(NAMES.map(n => [n, { path: null, signedIn: null }]))
  found.opencode.models = []
  for (const raw of String(stdout ?? '').split('\n')) {
    const line = raw.trim()
    let m = line.match(/^qalatra-cli:(\w+)=(.+)$/)
    if (m && found[m[1]]) { found[m[1]].path = m[2].trim(); continue }
    m = line.match(/^qalatra-auth:(\w+)=([01])$/)
    if (m && found[m[1]]) { found[m[1]].signedIn = m[2] === '1'; continue }
    m = line.match(/^qalatra-model:(\S+)$/)
    if (m && MODEL_RE.test(m[1]) && m[1].includes('/') && !found.opencode.models.includes(m[1])) found.opencode.models.push(m[1])
  }
  return found
}

const PROBE = [
  ...NAMES.map(n => `p=$(command -v ${n} 2>/dev/null) && echo "qalatra-cli:${n}=$p"`),
  // Each CLI's own "am I signed in" check; a CLI without one stays unknown.
  'if command -v codex >/dev/null 2>&1; then if codex login status >/dev/null 2>&1; then echo qalatra-auth:codex=1; else echo qalatra-auth:codex=0; fi; fi',
  'if command -v claude >/dev/null 2>&1; then s=$(claude auth status 2>/dev/null); case "$s" in *\'"loggedIn": true\'*|*\'"loggedIn":true\'*) echo qalatra-auth:claude=1;; *\'"loggedIn"\'*) echo qalatra-auth:claude=0;; esac; fi',
  'if command -v opencode >/dev/null 2>&1; then opencode models 2>/dev/null | sed -n \'s/^\\([A-Za-z0-9._@:-]*\\/[A-Za-z0-9._@:\\/-]*\\)$/qalatra-model:\\1/p\'; fi',
  'true',
].join('\n')

function probe() {
  if (process.platform === 'win32') {
    return new Promise(resolve => execFile('where', NAMES, { timeout: 5000 }, (_e, out) => {
      const text = String(out ?? '')
      resolve(parseProbe(NAMES.map(n => {
        const hit = text.split(/\r?\n/).find(l => new RegExp(`\\\\${n}(\\.\\w+)?\\s*$`, 'i').test(l))
        return hit ? `qalatra-cli:${n}=${hit.trim()}` : ''
      }).join('\n')))
    }))
  }
  return new Promise(resolve => execFile(shell(), ['-i', '-l', '-c', PROBE], { timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }, (_e, out) => resolve(parseProbe(out))))
}

async function detected({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cached.at < TTL_MS) return cached.value
  const value = await probe()
  for (const n of NAMES) if (value[n].path) paths[n] = value[n].path
  cached = { at: Date.now(), value }
  return value
}

/** A settings list written as an array or as text (commas or new lines) → trimmed entries. */
function listSetting(value) {
  const parts = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,]/) : []
  return parts.map(v => (typeof v === 'string' ? v.trim() : v)).filter(Boolean)
}

/**
 * Terminal commands a person added in settings → clean entries. Either [{ name, command }] or text
 * with one `Name = command` per line (how the Settings screen saves it).
 */
function terminalCommands(settings) {
  const raw = settings?.terminalCommands
  const list = Array.isArray(raw) ? raw : typeof raw === 'string'
    ? raw.split('\n').map(line => { const i = line.indexOf('='); return i > 0 ? { name: line.slice(0, i), command: line.slice(i + 1) } : null })
    : []
  return list
    .filter(e => e && typeof e.name === 'string' && e.name.trim() && typeof e.command === 'string' && e.command.trim() && !/[\r\n\0]/.test(e.command))
    .slice(0, 20)
    .map((e, i) => ({ id: `custom:${i}`, name: e.name.trim().slice(0, 40), command: e.command.trim() }))
}

/** The command a `custom:<n>` terminal start runs, or null. */
export function terminalCommandFor(settings, id) {
  return terminalCommands(settings).find(e => e.id === id)?.command ?? null
}

/**
 * What this machine offers, pure given the probe result (exported for tests):
 *   [{ id, name, chat, live, terminal, available, reason, models? }]
 * `settings.hiddenAgents` lists ids never to offer; `settings.alwaysOfferAgents` lists ids to offer
 * whatever the check said (a login the check can't see). `settings.opencodeModels`: when it lists
 * any, only those models are offered. Each is an array or comma/new-line separated text.
 */
export function agentsFrom(found, settings = {}) {
  const hidden = listSetting(settings?.hiddenAgents).map(v => String(v).toLowerCase())
  const always = listSetting(settings?.alwaysOfferAgents).map(v => String(v).toLowerCase())
  const agents = []
  for (const id of NAMES) {
    if (hidden.includes(id)) continue
    const d = found[id] ?? {}
    const forced = always.includes(id)
    let reason = null
    if (!forced) {
      if (!d.path) reason = `${LABELS[id]} isn't installed on this server`
      // Claude is never held back by its sign-in check: folders run it under other accounts
      // (CLAUDE_CONFIG_DIR in the command, an API key), which a check of the default account misses.
      else if (d.signedIn === false && id !== 'claude') reason = `${LABELS[id]} isn't signed in on this server`
    }
    const entry = { id, name: LABELS[id], chat: true, live: id !== 'opencode', terminal: true, available: !reason, reason }
    if (id === 'opencode') {
      const wanted = listSetting(settings?.opencodeModels).filter(m => typeof m === 'string' && MODEL_RE.test(m))
      entry.models = wanted.length ? wanted : (d.models ?? [])
      if (!reason && !entry.models.length && !forced) { entry.available = false; entry.reason = 'OpenCode has no models set up on this server' }
    }
    // Not installed and not asked for: leave it out, so a box without OpenCode shows no dead option.
    if (!d.path && !forced && id === 'opencode') continue
    agents.push(entry)
  }
  for (const c of terminalCommands(settings)) agents.push({ id: c.id, name: c.name, chat: false, live: false, terminal: true, available: true, reason: null })
  return agents
}

/** The agents this machine offers for chats and terminals. */
export async function availableAgents(settings = {}, opts = {}) {
  const agents = agentsFrom(await detected(opts), settings)
  const claude = agents.find(a => a.id === 'claude')
  if (claude) claude.profiles = claudeProfiles()
  return agents
}
