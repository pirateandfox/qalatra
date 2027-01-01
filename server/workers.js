import fs from 'fs'
import { classifyFailure, scrub } from './incidents.js'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { v4 as uuidv4 } from 'uuid'
import { agentExcludeFolders, readAgentFolders, resolveAgentsRoot, scanAgentTree } from './agents.js'
import { syncPendingAttachments } from './attachments.js'
import { getRuntime, isKnownRuntime, inferRuntime, DEFAULT_RUNTIME, runtimeNames } from './agent-runtimes.js'
import { conversationSystemNote, conversationCommand } from './conversations.js'
import { createAgentWatchdog } from './agent-watchdog.js'
import { loadFolderRc } from './integrations/flightdesk/rc.js'
import { configBranchMismatches, ensureTaskWorktree, formatConfigBranchWarning, sweepIdleWorktrees } from './worktrees.js'
import { createJobScheduler } from './job-scheduler.js'
import { threadSettings, threadReplyProfile, threadReplyCommandError, threadReplyMeta } from './threads.js'
import { syncThreadPeers } from './thread-peers.js'
import { createScopeMemoryMonitor, formatOomNotice, isOomKill } from './agent-memory.js'
import { abandonedWork, EXITED_WITH_CHILDREN, formatAbandonedNotice } from './agent-leftovers.js'
import { promptArgError } from './agent-prompt.js'
import { commandProfileDir, profileDir, withoutConfigDir } from './claude-profiles.js'
import { sessionConfigDir } from './transcripts.js'
import {
  agentRunDir, prepareRunDir, runFiles, writeRunMeta, readRunMeta, readExitStatus, removeRunDir, sweepRunDirs,
  withExitRecorder, processStartTime, runProcessAlive, createFileTail, lastOutputAt,
} from './agent-runs.js'

/** stderr is stored verbatim in job results, so keep it bounded on a long or noisy run. */
const MAX_STDERR = 256 * 1024

/** Live agent runs, so a server shutdown can take their scopes/process groups down with it. */
const runningAgentProcs = new Set()

// Lifecycle hooks for integrations (server/integrations/). Deliberately generic: an outside
// orchestrator learns that a job started, finished, or died with the instance without the job
// pipeline knowing who is listening. Hooks are best-effort — one that throws is logged and never
// affects the job or the other hooks.
const jobHooks = { started: new Set(), finished: new Set() }
export function onJobStarted(fn) { jobHooks.started.add(fn); return () => jobHooks.started.delete(fn) }
export function onJobFinished(fn) { jobHooks.finished.add(fn); return () => jobHooks.finished.delete(fn) }
async function runJobHooks(kind, payload) {
  for (const fn of jobHooks[kind]) {
    try { await fn(payload) }
    catch (err) { console.error(`[workers] ${kind} hook failed for job ${payload?.job?.id}: ${err.message}`) }
  }
}
// Jobs that were 'running' when the previous instance stopped and whose work is really gone,
// resolved once boot-time reconciliation (recoverRunningJobs) has re-adopted the live ones, finished
// the ones that ended unwatched, and marked only the rest orphaned. Integrations await this to
// report them, so no orchestrator hears a terminal status for a run that is in fact still going.
let resolveOrphanedAtBoot
export const orphanedAtBoot = new Promise(resolve => { resolveOrphanedAtBoot = resolve })

/**
 * Names an orchestrator may not set through external_meta.env. The FlightDesk pair is the folder's
 * identity (flightdeskRcEnv); letting a dispatch payload carry them would re-identify the job from
 * outside the box.
 */
const RESERVED_EXTERNAL_ENV = new Set(['FLIGHTDESK_API_KEY', 'FLIGHTDESK_API_URL', 'FLIGHTDESK_ORGANIZATION_ID'])

/**
 * Environment an orchestrator asked to inject alongside the reserved QALATRA_* names, carried in
 * agent_jobs.external_meta.env. Only conventional variable names and string values are accepted,
 * and the reserved names are refused so an orchestrator cannot override a Qalatra-owned variable
 * or the folder's own credential.
 */
export function externalEnv(job) {
  let meta
  try { meta = job?.external_meta ? JSON.parse(job.external_meta) : null } catch { return {} }
  const env = meta?.env
  if (!env || typeof env !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || key.startsWith('QALATRA_') || RESERVED_EXTERNAL_ENV.has(key)) continue
    if (typeof value !== 'string' && typeof value !== 'number') continue
    out[key] = String(value).slice(0, 4096)
  }
  return out
}

/**
 * Kill an agent run and everything it started.
 *
 * SIGKILL to the tracked pid is not enough. The login shell execs through to the agent CLI, so that
 * pid really is the agent — but the agent's own children (a test run, a build, an MCP server it
 * spawned) are reparented and keep running. Measured directly: killing the pid alone left the tool
 * subprocess alive and holding resources. On Linux/systemd, the named per-job scope is the durable
 * boundary: it still contains descendants that call setsid or double-fork. Other POSIX hosts use a
 * detached process group as the best available boundary, and Windows uses taskkill's tree walk.
 */
function killProcessTree(run) {
  const proc = run?.proc ?? run
  const scopeUnit = run?.scopeUnit ?? null
  if (!proc?.pid) return
  if (process.platform === 'win32') {
    // Windows has no process groups to signal; taskkill /T walks the child tree instead.
    try { spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    return
  }

  if (scopeUnit) {
    const killed = spawnSync(
      'systemctl',
      ['--user', 'kill', '--kill-whom=all', '--signal=SIGKILL', scopeUnit],
      { encoding: 'utf8', timeout: 5_000 },
    )
    if (!killed.error && killed.status === 0) return
    const detail = killed.error?.message || String(killed.stderr || killed.stdout || '').trim() || `exit ${killed.status}`
    if (!/not loaded|not found|does not exist/i.test(detail)) {
      console.error(`[workers] scope kill failed for ${scopeUnit}: ${detail}; falling back to process-group kill`)
    }
  }

  try {
    process.kill(-proc.pid, 'SIGKILL')   // negative pid = the whole group from detached:true
    return
  } catch (err) {
    // ESRCH just means the group is already gone; anything else is worth a line before we fall back.
    if (err.code !== 'ESRCH') console.error(`[workers] group kill failed for pid ${proc.pid}: ${err.message}`)
  }
  try { proc.kill('SIGKILL') } catch {}
}

/**
 * Stop one running job (a conversation's Pause). The run ends as `cancelled` with whatever it wrote
 * so far; its session survives, so the next message resumes it. Returns false if it isn't running here.
 */
export function stopAgentJob(jobId) {
  for (const run of runningAgentProcs) {
    if (run.jobId !== jobId) continue
    run.stoppedByUser = true
    killProcessTree(run)
    return true
  }
  return false
}

/** Kill every live agent run. Also the explicit opt-out of surviving restarts (killAgentsOnShutdown). */
export function killRunningAgentProcesses() {
  for (const proc of runningAgentProcs) killProcessTree(proc)
  runningAgentProcs.clear()
}

/**
 * Shutdown default: leave adoptable runs running for the next instance to re-adopt
 * (recoverRunningJobs). They write to files and record their own exit status, so nothing about them
 * depends on this process; killing them is what used to turn every update, deploy or restart into
 * failed turns. Runs that cannot be re-adopted (Windows) are still taken down, since nothing would
 * ever supervise or finish them. Returns how many were left running.
 *
 * While no server is up, nothing enforces a run's timeout; the next instance re-arms it against the
 * original deadline and kills a run that is already past it.
 */
export function leaveAgentRunsForRestart() {
  let left = 0
  for (const run of runningAgentProcs) {
    if (run.adoptable) { left++; continue }
    killProcessTree(run)
  }
  runningAgentProcs.clear()
  return left
}

function defaultShell() {
  if (process.env.SHELL) return process.env.SHELL
  try {
    const userShell = os.userInfo().shell
    if (userShell) return userShell
  } catch {}
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

/**
 * Place agent runs in their own cgroup slice.
 *
 * Qalatra Server, its MCP child, tmux sessions and every agent otherwise share one cgroup, and
 * `memory.high` throttles reclaim across the whole group without distinguishing the hog from its
 * neighbours — so one runaway agent starves the MCP endpoint while the box still looks healthy.
 * Measured on a live box: the server cgroup held the server, the MCP child, an agent's `claude`,
 * and a tmux session, all under one 6 GB limit.
 *
 * Probed rather than detected by platform, following ensureTmuxServer() in terminal-sessions.js:
 * systemd-run needs a live *user* manager and XDG_RUNTIME_DIR, not merely Linux. macOS, non-systemd
 * Linux and no-user-manager all fall back to today's exact spawn. Cached because a long-running
 * agent cannot retry the way spawnSync can, and this cannot change without the server restarting.
 *
 * The slice must also be given limits (MemoryHigh/MemoryMax) by the fleet — an unknown --slice= is
 * auto-created as transient with *no* limits, which places correctly but contains nothing.
 */
const AGENT_SLICE = 'qalatra-agents.slice'
const PER_AGENT_MEMORY_HIGH = '1G'
const PER_AGENT_MEMORY_MAX = '2G'
export const DEFAULT_AGENT_MEMORY = Object.freeze({ high: PER_AGENT_MEMORY_HIGH, max: PER_AGENT_MEMORY_MAX })

const MEMORY_SIZE = /^\d+(\.\d+)?[KMGT]?$/
const MEMORY_UNITS = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }
function memoryBytes(value) {
  const unit = value.slice(-1)
  return unit in MEMORY_UNITS && unit !== ''
    ? Number(value.slice(0, -1)) * MEMORY_UNITS[unit]
    : Number(value)
}

/**
 * Per-scope MemoryHigh/MemoryMax for one job, lowest to highest precedence: the built-in 1G/2G,
 * the box-wide settings (agentMemoryHigh/agentMemoryMax, set once per host by the fleet), then the
 * folder's agent.config (memory_high/memory_max). A pnpm install plus an Nx/vite build in a large
 * monorepo goes past 2G, and OOMPolicy=kill with memory.oom.group then takes the whole agent down
 * mid-turn, so heavy folders need room the defaults can't give everyone.
 *
 * These strings become systemd-run arguments, so each one must match systemd size syntax exactly
 * and max must not sit below high. Anything else is logged and the layer falls back to the one
 * beneath it — never passed through.
 */
export function resolveAgentMemoryLimits(settings, cfg, { onWarn = console.error, label = 'agent' } = {}) {
  const layer = (base, high, max, source) => {
    const next = { ...base }
    for (const [key, value] of [['high', high], ['max', max]]) {
      if (value == null || value === '') continue
      const text = String(value).trim()
      if (MEMORY_SIZE.test(text)) next[key] = text
      else onWarn(`[workers] ${label}: ignoring invalid ${source} memory_${key} "${value}" (expected systemd size like 2G or 3072M)`)
    }
    if (memoryBytes(next.max) < memoryBytes(next.high)) {
      onWarn(`[workers] ${label}: ${source} memory_max ${next.max} is below memory_high ${next.high}; using ${base.high}/${base.max}`)
      return base
    }
    return next
  }
  const box = layer(DEFAULT_AGENT_MEMORY, settings?.agentMemoryHigh, settings?.agentMemoryMax, 'settings')
  return layer(box, cfg?.memory_high, cfg?.memory_max, 'agent.config')
}

let systemdRunProbe = null
function systemdRunAvailable() {
  if (systemdRunProbe === null) {
    systemdRunProbe = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { stdio: 'ignore' }).status === 0
  }
  return systemdRunProbe
}

/**
 * Is the slice a real unit with a finite ceiling?
 *
 * This is the safety interlock. systemd auto-creates an unknown --slice= with NO limits, so using
 * the launcher before the fleet has installed the slice would move agents OUT of the server's capped
 * cgroup and into an uncapped one — protecting the MCP endpoint but leaving a runaway agent
 * completely unbounded, which is a worse blast radius than not doing this at all. Placement without
 * limits is strictly worse than staying put, so refuse it.
 *
 * Deliberately NOT cached: the fleet installs the slice while the server is running, and this answer
 * must be free to change from no to yes without waiting for a restart. One `systemctl show` per job
 * launch, against a job that then runs for minutes.
 */
function agentSliceIsBounded() {
  const shown = spawnSync('systemctl', ['--user', 'show', AGENT_SLICE, '-p', 'MemoryMax', '--value'], { encoding: 'utf8' })
  if (shown.status !== 0) return false
  const value = String(shown.stdout ?? '').trim()
  return value !== '' && value !== 'infinity'
}

let lastLauncherState = null

const CGROUP_ROOT = '/sys/fs/cgroup'
let agentSliceCgroup = null
function agentSliceCgroupPath() {
  if (agentSliceCgroup) return agentSliceCgroup
  if (process.platform !== 'linux') return null
  const shown = spawnSync('systemctl', ['--user', 'show', AGENT_SLICE, '-p', 'ControlGroup', '--value'], { encoding: 'utf8', timeout: 5_000 })
  const cgroup = shown.status === 0 ? String(shown.stdout ?? '').trim() : ''
  if (cgroup) agentSliceCgroup = path.join(CGROUP_ROOT, cgroup)
  return agentSliceCgroup
}

function scopeCgroupPath(scopeUnit) {
  const sliceDir = agentSliceCgroupPath()
  return scopeUnit && sliceDir ? path.join(sliceDir, scopeUnit) : null
}

function monitorScopeMemory(scopeUnit, memory) {
  if (!scopeUnit) return null
  return createScopeMemoryMonitor({ scopeDir: scopeCgroupPath(scopeUnit), sliceDir: agentSliceCgroupPath(), memory })
}
function agentScopeUnit(jobId) {
  const safeId = String(jobId).replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 180)
  return `qalatra-agent-${safeId}.scope`
}

export function buildSystemdAgentLauncher(jobId, memory = DEFAULT_AGENT_MEMORY) {
  const scopeUnit = agentScopeUnit(jobId)
  return {
    scopeUnit,
    args: [
      'systemd-run',
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${scopeUnit}`,
      `--slice=${AGENT_SLICE}`,
      `--property=MemoryHigh=${memory.high}`,
      `--property=MemoryMax=${memory.max}`,
      '--property=OOMPolicy=kill',
    ],
  }
}

function agentLauncher(jobId, memory = DEFAULT_AGENT_MEMORY) {
  let reason = null
  if (!systemdRunAvailable()) reason = 'no systemd user manager'
  else if (!agentSliceIsBounded()) reason = `${AGENT_SLICE} has no memory ceiling — agents stay in the server cgroup, which is at least bounded`
  if (reason !== lastLauncherState) {
    console.error(reason ? `[workers] agent slice isolation off: ${reason}` : `[workers] agent slice isolation on: ${AGENT_SLICE}`)
    lastLauncherState = reason
  }
  if (reason) return { args: [], scopeUnit: null }

  return buildSystemdAgentLauncher(jobId, memory)
}

/**
 * Wrap a spawn in a deterministic per-job scope when the launcher is available. The name is known
 * before spawn, so the watchdog can kill the scope even after the tracked agent pid has disappeared.
 * A per-scope ceiling limits one run independently of its siblings in the shared agent slice.
 */
function withLauncher(command, args, jobId, memory) {
  const launcher = agentLauncher(jobId, memory)
  return launcher.args.length
    ? { command: launcher.args[0], args: [...launcher.args.slice(1), command, ...args], scopeUnit: launcher.scopeUnit }
    : { command, args, scopeUnit: null }
}

function shellQuote(value) {
  if (process.platform === 'win32') {
    return `"${String(value).replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`
  }
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function compactTemplateValue(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ')
}

const TEMPLATE_PLACEHOLDERS = ['spec_file', 'description', 'title']

/**
 * An agent.config `command` is either a shell string (run through the login shell, so `$(…)`,
 * `cd`, `&&` all work and quoting is the author's problem) or an argv array (spawned directly, no
 * shell, so there is no quoting to get wrong). Placeholders are recognised in both forms.
 */
export function isArgvCommand(command) {
  return Array.isArray(command)
}

/** Returns a reason string when an argv command cannot be spawned, else null. */
export function argvCommandError(command) {
  if (!Array.isArray(command)) return null
  if (command.length === 0) return 'agent.config "command" array is empty'
  const bad = command.findIndex(part => typeof part !== 'string' || part.length === 0)
  if (bad !== -1) return `agent.config "command" array element ${bad} must be a non-empty string`
  return null
}

function commandMentions(command, text) {
  const parts = Array.isArray(command) ? command : [String(command)]
  return parts.some(part => String(part).includes(text))
}

export function commandHasPlaceholder(command) {
  return TEMPLATE_PLACEHOLDERS.some(name => commandMentions(command, `{${name}}`))
}

/**
 * Substitute placeholders into an argv array. Each element is a single argument, so the value is
 * spliced in verbatim — no shell quoting, no newline flattening — and `--prompt={description}`
 * style embedding works the same as a bare `{description}` element.
 */
export function resolveArgvTemplate(argv, values, { onWarn = console.error } = {}) {
  return argv.map(part => {
    let out = part
    for (const name of TEMPLATE_PLACEHOLDERS) {
      const placeholder = `{${name}}`
      if (!out.includes(placeholder)) continue
      // A quote hugging the placeholder is almost always a shell-string config ported over
      // literally; in argv form the quotes are delivered to the agent as part of the value.
      if (out.includes(`'${placeholder}'`) || out.includes(`"${placeholder}"`)) {
        onWarn(`argv elements are not shell-parsed: the quotes around ${placeholder} will reach the command literally; use a bare ${placeholder} element instead`)
      }
      out = out.replaceAll(placeholder, String(values[name] ?? ''))
    }
    return out
  })
}

/**
 * Login-shell wrapper for an argv spawn. The shell only supplies the user's profile (PATH and
 * friends); the argv is handed through `"$0" "$@"` untouched, so nothing in it is re-parsed.
 */
function loginShellArgv(bin, args) {
  return ['-i', '-l', '-c', '"$0" "$@"', bin, ...args]
}

/**
 * Task values are exposed to every agent run as environment variables, so a shell-string command
 * can write `--description "$QALATRA_DESCRIPTION"` and keep its shell features without the value
 * ever entering the command text. Capped well under the per-string environment limit so a huge
 * task description cannot turn into an E2BIG spawn failure for an agent that never asked for it.
 */
const MAX_TEMPLATE_ENV_VALUE = 64 * 1024

function envValue(value) {
  const text = String(value ?? '')
  return text.length > MAX_TEMPLATE_ENV_VALUE
    ? `${text.slice(0, MAX_TEMPLATE_ENV_VALUE)}\n[… truncated to ${MAX_TEMPLATE_ENV_VALUE} characters]`
    : text
}

export function templateEnv({ job, values }) {
  const env = {
    QALATRA_JOB_ID: String(job.id),
    QALATRA_TITLE: envValue(values.title),
    QALATRA_DESCRIPTION: envValue(values.description),
  }
  if (job.task_id) env.QALATRA_TASK_ID = String(job.task_id)
  if (job.conversation_id) env.QALATRA_CONVERSATION_ID = String(job.conversation_id)
  if (values.spec_file) env.QALATRA_SPEC_FILE = values.spec_file
  return env
}

export function replaceShellPlaceholder(command, name, value, { onWarn = console.error } = {}) {
  const quoted = shellQuote(compactTemplateValue(value))
  const exactReplaced = command
    .replaceAll(`'{${name}}'`, quoted)
    .replaceAll(`"{${name}}"`, quoted)

  // Bare placeholders are supported for compatibility, but a quote immediately before one after
  // the exact quote-delimited forms have been consumed means the author almost certainly appended
  // text inside the quote. Inserting our already-shell-quoted value there closes that quote early
  // and can reduce a multi-word prompt to its first bare word.
  const placeholder = `{${name}}`
  let offset = exactReplaced.indexOf(placeholder)
  while (offset !== -1) {
    const openingQuote = exactReplaced[offset - 1]
    if ((openingQuote === "'" || openingQuote === '"') && exactReplaced[offset + placeholder.length] !== openingQuote) {
      onWarn(`unsafe quoted {${name}} placeholder: the opening ${openingQuote} is not immediately closed after the placeholder; keep ${openingQuote}{${name}}${openingQuote} exact and concatenate extra text outside it, reference "$QALATRA_${name.toUpperCase()}" instead, or switch "command" to an argv array`)
    }
    offset = exactReplaced.indexOf(placeholder, offset + placeholder.length)
  }

  return exactReplaced.replaceAll(placeholder, quoted)
}

function validEnvName(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
}

function expandEnvValue(value, env) {
  const home = env.HOME || os.homedir()
  return String(value)
    .replace(/^~(?=$|[\\/])/, home)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => env[key] ?? '')
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, key) => env[key] ?? '')
}

function envMap(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * The folder's FlightDesk credential is its identity (integrations/flightdesk/rc.js). The CLI
 * inside the job resolves a key by walking up from its cwd, which an agent that cds into its repo
 * root leaves behind — it then lands on ~/.flightdeskrc and runs as whoever that belongs to. So the
 * credential goes in as the CLI's own override variables, which it honours over every file lookup.
 * Folders without an rc get nothing: no fallback, same rule as the poller.
 */
export function flightdeskRcEnv(agentPath) {
  if (!agentPath) return {}
  const rc = loadFolderRc(agentPath)
  if (!rc) return {}
  const env = { FLIGHTDESK_API_KEY: rc.apiKey, FLIGHTDESK_API_URL: rc.apiUrl }
  // Once the key comes from the environment the CLI never opens the folder file, so the org
  // scope has to travel the same way or it is lost.
  if (rc.organizationId) env.FLIGHTDESK_ORGANIZATION_ID = rc.organizationId
  return env
}

/**
 * Job environment, lowest to highest precedence: server process.env (minus SERVER_ONLY_ENV), settings.agentEnv,
 * agent.config.env, then the folder's .flightdeskrc. The rc wins over the configured layers on
 * purpose — the file is the binding, and a stale agent.config on a client repo must not be able to
 * re-identify a folder. It is also applied *before* the configured layers expand, so an
 * agent.config entry can reference it ("Bearer ${FLIGHTDESK_API_KEY}" for an MCP header) without
 * being able to replace it. The launch loop layers the reserved QALATRA_* names and externalEnv on top.
 */
// How the server itself runs, not how a job should: the service units set NODE_ENV=production (an
// agent's `npm install` then skips devDependencies) and the desktop app sets ELECTRON_RUN_AS_NODE (an
// Electron app the agent starts then runs as plain Node). A folder that wants either sets it in env.
const SERVER_ONLY_ENV = ['NODE_ENV', 'ELECTRON_RUN_AS_NODE', 'QALATRA_ALERT_WEBHOOK_SECRET','QALATRA_ALERT_WEBHOOK_URL','QALATRA_ALERT_EXPO_TOKENS']

export function buildAgentEnv(settings, cfg, shellBin, agentPath = null) {
  const env = { ...process.env }
  for (const key of SERVER_ONLY_ENV) delete env[key]
  if (!env.HOME) env.HOME = os.homedir()
  try {
    const user = os.userInfo()
    if (!env.USER && user.username) env.USER = user.username
    if (!env.LOGNAME && user.username) env.LOGNAME = user.username
  } catch {}
  if (!env.SHELL && shellBin) env.SHELL = shellBin

  const rcEnv = flightdeskRcEnv(agentPath)
  Object.assign(env, rcEnv) // referenceable by the configured layers
  const configured = { ...envMap(settings.agentEnv), ...envMap(cfg?.env) }
  for (const [key, value] of Object.entries(configured)) {
    if (!validEnvName(key)) continue
    if (value === null) {
      delete env[key]
    } else {
      env[key] = expandEnvValue(value, env)
    }
  }
  Object.assign(env, rcEnv) // and still authoritative after them
  const token = settings.agentEnv?.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN
  if (typeof token === 'string') env.CLAUDE_CODE_OAUTH_TOKEN = expandEnvValue(token, process.env)
  return env
}

function pathState(target) {
  try {
    const stat = fs.statSync(target)
    if (stat.isDirectory()) return 'directory'
    if (stat.isFile()) return 'file'
    return 'exists'
  } catch {
    return 'missing'
  }
}

function presentEnvMarkers(env) {
  return [
    'CLAUDECODE',
    'AI_AGENT',
    'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'CODEX_HOME',
    'CODEX_API_KEY',
    'OPENAI_API_KEY',
  ].filter(key => env[key] !== undefined)
}

/** Render an argv command the way a shell user would read it, so the sanitizer's flag patterns still apply. */
function describeCommand(command) {
  if (!Array.isArray(command)) return String(command)
  return command.map(part => (/[\s"'\\]/.test(part) ? JSON.stringify(part) : part)).join(' ')
}

function sanitizeCommand(command) {
  return describeCommand(command)
    .replace(/([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)[A-Za-z0-9_]*=)([^ \t]+)/gi, '$1[redacted]')
    .replace(/(--(?:api-?key|token|secret|password|pass)\s+)([^ \t]+)/gi, '$1[redacted]')
    .replace(/(https?:\/\/[^:\s/]+:)[^@\s/]+@/gi, '$1[redacted]@')
}

export function commandDiagnosticLines(agentCommand, resolvedCommand = null) {
  const lines = [`- command template: ${sanitizeCommand(agentCommand)}`]
  if (resolvedCommand != null) lines.push(`- resolved command: ${sanitizeCommand(resolvedCommand)}`)
  return lines
}

/**
 * A resumed CLI session already contains the prompt and conversation from its earlier turns.
 * Re-sending job.prompt duplicates that history in one argv entry; task notes make it grow without
 * bound and can eventually exceed the operating system's per-argument limit before the CLI starts.
 * Explicit human feedback is the next turn. Scheduled/manual re-runs without feedback get only a
 * compact instruction to inspect the live task, whose id is already part of the resumed session.
 */
export function resumeMessageForJob(job) {
  if (typeof job?.user_message === 'string' && job.user_message.trim()) return job.user_message
  if (job?.task_id) {
    return `Continue working on Qalatra task ${job.task_id} from the existing session. Check the task and its notes in Qalatra for updates since your previous run, then act on the current instructions.`
  }
  return 'Continue from the existing session and carry out the current run.'
}

function commandLookup(shellBin, env, cwd) {
  if (process.platform === 'win32') return null
  const script = [
    'printf "login_user=%s\\n" "$(id -un 2>/dev/null || whoami 2>/dev/null || true)"',
    'printf "login_home=%s\\n" "$HOME"',
    'printf "login_shell=%s\\n" "$SHELL"',
    'printf "claude_path=%s\\n" "$(command -v claude 2>/dev/null || true)"',
    'printf "flightdesk_path=%s\\n" "$(command -v flightdesk 2>/dev/null || true)"',
    'printf "script_path=%s\\n" "$(command -v script 2>/dev/null || true)"',
    'printf "claude_version=%s\\n" "$(claude --version 2>/dev/null | head -n 1 || true)"',
  ].join('; ')
  try {
    const result = spawnSync(shellBin, ['-i', '-l', '-c', script], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    })
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim()
    return output ? output.slice(0, 4000) : null
  } catch (err) {
    return `lookup_error=${err.message}`
  }
}

function launchDiagnostics({ cwd, shellBin, env, agentCommand, resolvedCommand, commandMode, runtimeName, memory, agentPath }) {
  const home = env.HOME || os.homedir()
  const markers = presentEnvMarkers(env)
  const lines = [
    'Launch diagnostics (sanitized):',
    `- cwd: ${cwd}`,
    ...(agentPath && agentPath !== cwd ? [`- agent folder: ${agentPath}`] : []),
    `- user: ${env.USER || env.LOGNAME || '(unset)'}`,
    `- uid: ${process.getuid ? process.getuid() : '(n/a)'}`,
    `- home: ${home}`,
    `- shell: ${shellBin}`,
    `- command mode: ${commandMode}`,
    `- runtime: ${runtimeName || DEFAULT_RUNTIME}`,
    // Whether the run was placed in its own cgroup slice. If this says "none", agents share the
    // server's cgroup and one runaway can still throttle the MCP endpoint.
    `- launcher: ${launcherDescription(memory)}`,
    `- memory per run: MemoryHigh=${memory?.high ?? PER_AGENT_MEMORY_HIGH} MemoryMax=${memory?.max ?? PER_AGENT_MEMORY_MAX} (memory_high/memory_max in agent.config)`,
    ...commandDiagnosticLines(agentCommand, resolvedCommand),
    `- PATH: ${env.PATH || '(unset)'}`,
  ]
  // Only surface the config paths that belong to the runtime that actually failed; dumping Claude's
  // paths for a broken Codex agent sends you looking in the wrong place.
  if (runtimeName === 'codex') {
    const codexHome = env.CODEX_HOME || path.join(home, '.codex')
    lines.push(`- CODEX_HOME: ${env.CODEX_HOME || `(unset; default ${codexHome})`}`)
    lines.push(`- Codex config dir: ${pathState(codexHome)} (${codexHome})`)
    lines.push(`- codex config.toml: ${pathState(path.join(codexHome, 'config.toml'))}`)
  } else {
    const anthropicConfigDir = env.ANTHROPIC_CONFIG_DIR || path.join(home, '.claude')
    lines.push(`- ANTHROPIC_CONFIG_DIR: ${env.ANTHROPIC_CONFIG_DIR || `(unset; default ${anthropicConfigDir})`}`)
    lines.push(`- Claude config dir: ${pathState(anthropicConfigDir)} (${anthropicConfigDir})`)
    lines.push(`- ~/.claude.json: ${pathState(path.join(home, '.claude.json'))}`)
  }
  lines.push(`- token/env markers present: ${markers.length ? markers.join(', ') : 'none'}`)
  const lookup = commandLookup(shellBin, env, cwd)
  if (lookup) lines.push(`- login-shell lookup:\n${lookup}`)
  return lines.join('\n')
}

function launcherDescription(memory) {
  const launcher = agentLauncher('<job-id>', memory)
  return launcher.args.length ? launcher.args.join(' ') : `none (agents share the server cgroup; ${AGENT_SLICE} not installed or unbounded)`
}

function appendLaunchDiagnostics(result, context) {
  const diagnostics = launchDiagnostics(context)
  return `${result || ''}\n\n${diagnostics}`.trim()
}

export function findLastOutputRuleMatch(output, pattern) {
  const regex = new RegExp(pattern, 'g')
  let lastMatch = null
  for (const match of String(output ?? '').matchAll(regex)) lastMatch = match
  return lastMatch
}

export async function applyOutputRules({ dbCall, jobId, taskId, rules, output, logger = console }) {
  if (!taskId || !Array.isArray(rules) || rules.length === 0) return

  for (const [index, rule] of rules.entries()) {
    try {
      if (!rule?.pattern) continue
      const match = findLastOutputRuleMatch(output, rule.pattern)
      if (!match) continue

      if (rule.action === 'add_link' && rule.url) {
        const url = rule.url.replace(/\{(\d+)\}/g, (_, group) => match[Number(group)] ?? '')
        if (url) await dbCall('addTaskLink', taskId, url)
      } else if (rule.action === 'set_field' && rule.field) {
        const value = match[rule.group ?? 1] ?? match[0]
        if (value) await dbCall('updateTask', taskId, { [rule.field]: value })
      }
    } catch (err) {
      logger.error(`[workers] output rule ${index + 1} failed for job ${jobId}: ${err.message}`)
    }
  }
}

export function startBackgroundWorkers(ctx) {
  const { dbCall, loadSettings, notify = () => {}, startedAt = null } = ctx
  workerCtx = ctx
  // This instance's start time is the orphan "restart boundary": a job orphaned below died around
  // the previous instance's stop, and the consumer can compare a late cloud reply's timestamp
  // against it to tell whether the job's work landed before or after death.
  recoverRunningJobs(ctx)
    .then(resolveOrphanedAtBoot)
    .catch(err => {
      console.error(`[workers] boot reconciliation failed: ${err.message}`)
      resolveOrphanedAtBoot([])
    })
  syncPendingAttachments(ctx).catch(() => {})
  runAgentScan({ dbCall, loadSettings }).catch(err => console.error(`[agents] agent scan failed: ${err.message}`))
  setInterval(() => syncPendingAttachments(ctx).catch(() => {}), 5 * 60 * 1000)
  setInterval(() => orphanedAtBoot
    .then(() => refreshQueuedAgents({ dbCall, loadSettings }).catch(err => console.error(`[agents] queued agent refresh failed: ${err.message}`)))
    .then(() => processAgentJobs({ dbCall, loadSettings, notify, dataDir: ctx.dataDir }))
    .catch(err => console.error(`[workers] admission pass failed: ${err.message}`)), 30_000)
  setInterval(() => autoRunAgents({ dbCall }).catch(() => {}), 5 * 60_000)
  // Per-task worktrees (agent.config `worktrees: true`): a finished task's goes on the next pass
  // (the FlightDesk integration also removes it when it closes the task), and one that ran nothing
  // for worktreeIdleDays goes, so an abandoned task does not hold a checkout forever.
  const sweepWorktrees = () => sweepIdleWorktrees({ dbCall, idleDays: Number(loadSettings().worktreeIdleDays) || 7 })
    .then(r => { if (r.removed) console.error(`[workers] removed ${r.removed} worktree(s): ${r.finished} finished, ${r.removed - r.finished} idle`) })
    .catch(err => console.error(`[workers] worktree sweep failed: ${err.message}`))
  setTimeout(sweepWorktrees, 10 * 60_000)
  setInterval(sweepWorktrees, 60 * 60_000)
  // Threads with no message for threads.abandonAfterDays close as 'abandoned'; expired ones close too.
  const sweepThreads = () => dbCall('sweepThreadsDb', { days: threadSettings(loadSettings()).abandonAfterDays })
    .then(r => { if (r.abandoned || r.expired) console.error(`[threads] closed ${r.abandoned} abandoned, ${r.expired} expired thread(s)`) })
    .catch(err => console.error(`[threads] sweep failed: ${err.message}`))
  setTimeout(sweepThreads, 2 * 60_000)
  setInterval(sweepThreads, 60 * 60_000)
  // Thread reply turns: one job per (thread, participant) with unread messages, for folders listed in
  // threads.autoReplyAgents that declare a thread_reply profile. Queued here, admitted by the normal
  // scheduler with its concurrency, timeout and cgroup limits.
  setInterval(() => queueThreadReplies({ dbCall, loadSettings })
    .catch(err => console.error(`[threads] reply queueing failed: ${err.message}`)), Number(process.env.QALATRA_THREAD_REPLY_MS) || 30_000)
  // Cross-box threads: pull from every configured peer and push this box's outbox (server/thread-peers.js).
  // A pass that is still running (a slow peer) makes the next tick a no-op instead of overlapping.
  let peerSyncRunning = false
  const peerSync = () => {
    if (peerSyncRunning) return
    peerSyncRunning = true
    syncThreadPeers({ dbCall, loadSettings, notify })
      .catch(err => console.error(`[threads] peer sync failed: ${err.message}`))
      .finally(() => { peerSyncRunning = false })
  }
  setTimeout(peerSync, 10_000)
  setInterval(peerSync, Number(process.env.QALATRA_THREAD_SYNC_MS) || 15_000)
  // A card addressed to another agent and still open after four hours comes back to the person's
  // inbox (server/questions.js returnOverdueQuestions). One event per card, the pass it returns.
  const returnQuestions = () => dbCall('returnOverdueQuestionsDb')
    .then(ids => { for (const id of ids ?? []) notify({ type: 'question:changed', questionId: id, returned: true }) })
    .catch(err => console.error(`[questions] return sweep failed: ${err.message}`))
  setTimeout(returnQuestions, 15_000)
  setInterval(returnQuestions, 60_000)
  setTimeout(() => runDueHeartbeats({ dbCall }).catch(() => {}), 5_000)
  setInterval(() => runDueHeartbeats({ dbCall }).catch(() => {}), 60_000)
}

// Folders in threads.autoReplyAgents whose agent.config declares a usable thread_reply profile. A
// folder without one is skipped with a log line: its messages wait to be read, unanswered.
export function threadReplyFolders(settings, { readConfig = p => JSON.parse(fs.readFileSync(path.join(p, 'agent.config'), 'utf8')), onWarn = console.error } = {}) {
  const cfg = threadSettings(settings)
  if (!cfg.enabled) return []
  const folders = []
  for (const folder of cfg.autoReplyAgents) {
    let agentCfg = null
    try { agentCfg = readConfig(folder) } catch (err) {
      onWarn(`[threads] ${folder} is in threads.autoReplyAgents but its agent.config could not be read (${err.code ?? err.message}); no reply turns`)
      continue
    }
    const profile = threadReplyProfile(agentCfg)
    if (!profile) { onWarn(`[threads] ${folder} is in threads.autoReplyAgents but declares no thread_reply profile; no reply turns`); continue }
    const refusal = threadReplyCommandError(profile.command)
    if (refusal) { onWarn(`[threads] ${folder}: ${refusal}; no reply turns`); continue }
    folders.push(folder)
  }
  return folders
}

const warnedThreadFolders = new Set()
async function queueThreadReplies({ dbCall, loadSettings }) {
  const settings = loadSettings()
  const folders = threadReplyFolders(settings, {
    onWarn: message => { if (!warnedThreadFolders.has(message)) { warnedThreadFolders.add(message); console.error(message) } },
  })
  if (!folders.length) return []
  const queued = await dbCall('queueThreadRepliesDb', folders, { maxAutoReplies: threadSettings(settings).maxAutoReplies })
  const fresh = queued.filter(j => !j.existing)
  if (fresh.length) console.error(`[threads] queued ${fresh.length} reply turn(s)`)
  return queued
}

// getQueuedJobs decides worktree vs. folder and the concurrency key from the agents table, which a
// full scan only refreshes at boot or from the UI. A folder that turned on `worktrees` therefore
// kept running tasks in its main checkout until the next restart, and the first such run pinned
// that task to the folder for good (its session lives there). Re-reading the agent.config of
// folders with queued jobs before each admission pass keeps that decision current, cheaply.
export async function refreshQueuedAgents({ dbCall, loadSettings }) {
  const root = resolveAgentsRoot(loadSettings())?.root
  if (!root) return
  const dirs = await dbCall('queuedAgentPaths')
  if (!dirs.length) return
  const agents = await readAgentFolders(root, dirs)
  if (agents.length) await dbCall('upsertAgents', agents)
}

let warnedNoAgentsRoot = false
let scanInFlight = null

/**
 * Scan the configured root and sync the registry. Every agents list request used to start its own
 * full walk, so a slow one piled up; callers with the same root and excludes now share one walk.
 * With no root configured nothing is scanned or pruned. Returns `{ agents, root, truncated }`.
 */
export function scanConfiguredAgents({ dbCall, loadSettings }) {
  const settings = loadSettings()
  const resolved = resolveAgentsRoot(settings)
  if (!resolved) {
    if (!warnedNoAgentsRoot) {
      warnedNoAgentsRoot = true
      console.warn('[agents] no agent scan root is set (agentsRoot, workspaceRoot or terminalCwd); skipping the agent scan')
    }
    return Promise.resolve({ agents: [], root: null, truncated: null })
  }
  warnedNoAgentsRoot = false
  const { root } = resolved
  const excludeFolders = agentExcludeFolders(settings)
  const key = `${root}\0${excludeFolders.join(',')}`
  if (scanInFlight?.key === key) return scanInFlight.promise
  const promise = (async () => {
    const { agents, truncated } = await scanAgentTree(root, excludeFolders)
    // A walk cut short never saw part of the tree, so it only adds and updates.
    await dbCall('upsertAgents', agents, truncated ? {} : { root, pruneOutsideRoot: true })
    return { agents, root, truncated }
  })().finally(() => { if (scanInFlight?.promise === promise) scanInFlight = null })
  scanInFlight = { key, promise }
  return promise
}

export async function runAgentScan(ctx) {
  const { agents } = await scanConfiguredAgents(ctx)
  // A main tree left on a task branch runs that branch's agent.config. Warn on every scan.
  configBranchMismatches(agents.map(a => a.path))
    .then(found => { for (const m of found) console.warn(formatConfigBranchWarning(m)) })
    .catch(err => console.error(`[agents] agent.config branch check failed: ${err.message}`))
  return agents
}

// Why a job did not end 'done', in terms an orchestrator can act on. `error` is the agent's own
// failure; the others are Qalatra's limits or infrastructure and should not count against the agent.
export function diagnosticsKindFor({ status, failureKind = null }) {
  if (status === 'done') return null
  if (status === 'timed_out') return 'timed_out'
  if (status === 'orphaned') return 'orphaned'
  return failureKind || 'error'
}

export async function finishAgentJobSafely({ dbCall, notify, job, status, result, sessionId, terminatedBy = null, usage = null, mcpToolCalls = null, outputRules = [], failureKind = null, memoryDiagnostics = null, failureInfo = null }) {
  let finished = null
  try {
    const alert = status === 'done' ? {} : {
      failure_class: classifyFailure({status,terminatedBy,failureKind,error:String(result).split('Launch diagnostics (sanitized):')[0],output:failureInfo?.output,exitCode:failureInfo?.code}),
      error: scrub(result, failureInfo?.env),
    }
    finished = await dbCall('finishAgentJob', job.id, status, result, sessionId, terminatedBy, usage, mcpToolCalls, alert)
  } catch (err) {
    console.error(`[workers] failed to persist agent job ${job.id}: ${err.message}`)
    return false
  }

  await runJobHooks('finished', {
    job, status, result, sessionId, terminatedBy,
    diagnostics: { kind: diagnosticsKindFor({ status, failureKind }), resumable: Boolean(sessionId),
      ...(memoryDiagnostics ? { memory: memoryDiagnostics } : {}) },
  })

  if (status === 'done' && job.task_id) {
    try {
      const noteResult = await dbCall('insertAgentNote', uuidv4(), job.task_id, result, job.id)
      if (noteResult?.auto_attach_error) {
        console.error(`[workers] auto-attach failed for job ${job.id}: ${noteResult.auto_attach_error}`)
      }
    } catch (err) {
      console.error(`[workers] failed to insert agent note for job ${job.id}: ${err.message}`)
    }

    await applyOutputRules({
      dbCall,
      jobId: job.id,
      taskId: job.task_id,
      rules: outputRules,
      output: result,
    })
  }

  try {
    notify({ type: 'agent-job:complete', taskId: job.task_id, jobId: job.id })
    if (job.conversation_id) {
      notify({ type: 'conversation:changed', conversationId: job.conversation_id, closed: Boolean(finished?.conversation?.closed) })
      // The conversation's next queued turn (or an answer just delivered) starts now, not at the next tick.
      setTimeout(() => void wakeAgentJobs(), 0)
    }
  } catch (err) {
    console.error(`[workers] failed to publish agent completion for job ${job.id}: ${err.message}`)
  }
  return true
}

const jobScheduler = createJobScheduler({
  launchJob: launchAgentJob,
  failJob: (ctx, job, err) => finishAgentJobSafely({
    ...ctx, job, status: 'failed', result: `Failed to prepare agent: ${err.message}`,
    sessionId: null, failureKind: 'launch_failed',
  }),
})
export const agentWorkerStatus = settings => jobScheduler.status(settings)
export const processAgentJobs = ctx => Promise.all([jobScheduler.process(ctx), jobScheduler.processConversations(ctx)])

/**
 * Run an admission pass now instead of at the next 30-second tick — for work someone is watching
 * (a conversation turn). Waits for boot reconciliation like the tick does.
 */
let workerCtx = null
export function wakeAgentJobs(ctx = workerCtx) {
  if (!ctx) return Promise.resolve()
  return orphanedAtBoot
    .then(() => processAgentJobs({ dbCall: ctx.dbCall, loadSettings: ctx.loadSettings, notify: ctx.notify, dataDir: ctx.dataDir }))
    .catch(err => console.error(`[workers] admission pass failed: ${err.message}`))
}

async function launchAgentJob({ dbCall, notify, job, settings, release, dataDir = null }) {
  if (!fs.existsSync(job.agent_path)) {
    release()
    await finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result: `Agent path does not exist: ${job.agent_path}`, sessionId: null, failureKind: 'launch_failed' })
    return false
  }

  let agentCommand = settings.defaultAgentCommand || 'claude --dangerously-skip-permissions'
  let cfg = null
  const configPath = path.join(job.agent_path, 'agent.config')
  try {
    cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (cfg?.command) agentCommand = cfg.command
  } catch (err) {
    // A folder without agent.config is supported and runs on the default command. Anything else
    // (invalid JSON, EACCES) used to vanish silently while every setting in the file was ignored.
    cfg = null
    if (err?.code !== 'ENOENT') {
      console.error(`[workers] could not read ${configPath} for job ${job.id}: ${err.message} — continuing with defaults; all agent.config settings (command, runtime, timeouts, memory, worktrees, concurrency_key) are ignored for this run`)
    }
  }

  // A thread reply runs under the folder's declared thread_reply profile or not at all — never the
  // folder's normal command or the defaultAgentCommand fallback (docs/agent-to-agent-threads.md §5b).
  const threadReply = threadReplyMeta(job)
  if (threadReply) {
    const profile = threadReplyProfile(cfg)
    const refusal = !profile
      ? `This folder declares no thread_reply profile in agent.config, so it cannot take thread reply turns (${job.agent_path})`
      : threadReplyCommandError(profile.command)
    if (refusal) {
      release()
      await finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result: `${refusal} (${job.agent_path})`, sessionId: null, failureKind: 'launch_failed' })
      return false
    }
    agentCommand = profile.command
    cfg = { ...cfg, command: profile.command, runtime: profile.runtime ?? undefined }
    if (cfg.runtime === undefined) delete cfg.runtime
  }

  // A conversation turn always runs as a prompt-mode CLI (it resumes one session turn by turn), so a
  // folder whose `command` is a template (a wrapper script, a dispatch command) talks through
  // `conversation_command`, or the default command when it declares none.
  if (job.conversation_id) {
    let conv = null
    try { conv = await dbCall('getConversationDb', job.conversation_id) } catch { /* deleted mid-queue: folder commands */ }
    const { command: chosen, source, declaredRuntime } = conversationCommand(cfg, conv, settings, commandHasPlaceholder)
    if (commandHasPlaceholder(chosen)) {
      release()
      await finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result: `${source} in agent.config must be a plain CLI command (no {placeholders}) to chat (${job.agent_path})`, sessionId: null, failureKind: 'launch_failed' })
      return false
    }
    if (cfg) {
      cfg = { ...cfg, command: chosen }
      if (declaredRuntime) cfg.runtime = declaredRuntime
      else delete cfg.runtime
    }
    agentCommand = chosen
  }

  if (cfg?.coding && job.task_id) {
    // Non-fatal + guarded (bug C21): a rejection here must not escape the loop and leak the
    // slot; the job can still run without the coding-type update.
    try { await dbCall('updateTask', job.task_id, { task_type: 'coding' }) }
    catch (err) { console.error(`[workers] failed to set coding type for job ${job.id}: ${err.message}`) }
  }

  const argvError = argvCommandError(agentCommand)
  if (argvError) {
    release()
    await finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result: `${argvError} (${job.agent_path})`, sessionId: null, failureKind: 'launch_failed' })
    return false
  }

  // Where the agent actually runs. getQueuedJobs decided whether this job gets its task's own
  // worktree (and keyed it per task accordingly), so that decision is followed here even if
  // agent.config changed since the last scan — the key and the checkout must agree. Everything
  // that identifies the job (agent.config, .flightdeskrc, agent_path) still comes from the folder.
  let runCwd = job.agent_path
  let worktree = null
  if (job.worktreeTaskRef) {
    try {
      let meta = null
      try { meta = job.external_meta ? JSON.parse(job.external_meta) : null } catch {}
      worktree = await ensureTaskWorktree({ agentPath: job.agent_path, taskRef: job.worktreeTaskRef, cfg, meta })
      runCwd = worktree.cwd
    } catch (err) {
      // Never fall back to the shared folder: another task may be running there right now.
      release()
      await finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result: `Could not prepare the worktree for task ${job.worktreeTaskRef}: ${err.message} (${job.agent_path})`, sessionId: null, failureKind: 'launch_failed' })
      return false
    }
  }
  // Recorded for every job, not only worktree ones: a task with a session from a folder run keeps
  // running in the folder (getQueuedJobs), and this is how that is told apart.
  try { await dbCall('setAgentJobRunCwd', job.id, runCwd) }
  catch (err) { console.error(`[workers] failed to record cwd for job ${job.id}: ${err.message}`) }

  const shellBin = defaultShell()
  const agentEnv = buildAgentEnv(settings, cfg, shellBin, job.agent_path)
  const memory = resolveAgentMemoryLimits(settings, cfg, { label: job.agent_path })
  const argvCommand = isArgvCommand(agentCommand)
  const isTemplateCommand = commandHasPlaceholder(agentCommand)
  const commandMode = isTemplateCommand ? (argvCommand ? 'template (argv)' : 'template (shell)') : 'prompt'

  if (cfg?.runtime != null && !isKnownRuntime(cfg.runtime)) {
    console.error(`[workers] agent ${job.agent_path} declares unknown runtime "${cfg.runtime}"; falling back to ${DEFAULT_RUNTIME} (known: ${runtimeNames().join(', ')})`)
  }
  // Template commands run verbatim, so no runtime owns their argv. Their output still goes through
  // the claude adapter's non-streaming parser, which is the lenient one (structured result if the
  // command happens to emit Claude JSON, raw stdout otherwise) — exactly what they relied on before.
  // An explicit agent.config runtime always wins (an unknown value falls back to claude, above);
  // without one, the command's binary decides, so `codex …` never gets Claude's prompt flags.
  const runtimeName = isTemplateCommand
    ? DEFAULT_RUNTIME
    : (cfg?.runtime != null
      ? cfg.runtime
      : inferRuntime(agentCommand, { onWarn: message => console.warn(`[workers] agent ${job.agent_path}: ${message}`) }))
  const runtime = getRuntime(runtimeName)
  // Recorded for display. A template command isn't driven by a CLI adapter at all, so it reports
  // 'raw' rather than claiming to be a Claude job just because it borrows that parser.
  const resolvedRuntime = isTemplateCommand ? 'raw' : (isKnownRuntime(runtimeName) ? runtimeName : DEFAULT_RUNTIME)
  // Best-effort: surfacing which CLI ran a job is useful but never worth failing the job over.
  try { await dbCall('setAgentJobRuntime', job.id, resolvedRuntime) }
  catch (err) { console.error(`[workers] failed to record runtime for job ${job.id}: ${err.message}`) }
  // Template commands emit whatever they emit, so they can't be stream-parsed.
  const stream = isTemplateCommand ? false : cfg?.stream !== false
  let proc
  let scopeUnit = null
  let memoryMonitor = null
  let promptFile = null
  let specFile = null
  let resolvedCommand = null
  let bin = ''
  let spawnArgs = []
  let run = null

  try {
    // Output goes to files, not pipes, so the run survives this server process (agent-runs.js).
    run = prepareRunDir(dataDir, job.id)
    const stdio = ['ignore', run.stdoutFd, run.stderrFd]
    const onTemplateWarn = message => console.error(`[workers] job ${job.id} template warning: ${message}`)
    const task = job.task_id ? await dbCall('getTask', job.task_id) : null
    const values = {
      title: task?.title ?? '',
      description: task?.description ?? job.user_message ?? '',
    }
    if (commandMentions(agentCommand, '{spec_file}') || commandMentions(agentCommand, 'QALATRA_SPEC_FILE')) {
      // Per-job spec filename (bug C13): a fixed spec.md is clobbered when two jobs for the
      // same agent land in one batch (they spawn back-to-back without awaiting), so job 1's
      // shell reads job 2's spec. A unique name per job keeps them isolated.
      const specName = `spec-${job.id}.md`
      const specPath = path.join(runCwd, specName)
      fs.writeFileSync(specPath, job.prompt, 'utf8')
      specFile = specPath
      values.spec_file = `./${specName}`
    }
    // Reserved names: set after buildAgentEnv so an agent.config `env` entry cannot shadow them.
    Object.assign(agentEnv, templateEnv({ job, values }))
    if (worktree) agentEnv.QALATRA_WORKTREE = worktree.worktree
    Object.assign(agentEnv, externalEnv(job))
    agentEnv.QALATRA_EXIT_FILE = run.files.exit
    // An explicit selection is authoritative on the first turn and every resume. Automatic
    // chats can continue an existing terminal session under the account that holds it.
    let profile = profileDir(job.claude_profile, resolvedRuntime)
    if (!profile && resolvedRuntime === 'claude') {
      profile = commandProfileDir(agentCommand)
      if (job.prevSessionId) {
        const currentDir = profile || agentEnv.CLAUDE_CONFIG_DIR
        profile = sessionConfigDir(job.prevSessionId, { cwd: runCwd, currentDir }) || profile
      }
    }
    if (profile) {
      agentEnv.CLAUDE_CONFIG_DIR = profile
      agentCommand = withoutConfigDir(agentCommand)
    }

    // POSIX spawn shared by every command form: the exit recorder runs inside the per-job scope (so
    // it is killed with the run and is the tracked pid), and the scope wraps the whole invocation.
    const spawnPosix = (command, args) => {
      const recorded = withExitRecorder(command, args)
      const launched = withLauncher(recorded.command, recorded.args, job.id, memory)
      scopeUnit = launched.scopeUnit
      memoryMonitor = monitorScopeMemory(scopeUnit, memory)
      return spawn(launched.command, launched.args, { cwd: runCwd, stdio, env: agentEnv, detached: true })
    }

    if (isTemplateCommand && argvCommand) {
      // Argv form: every element is one argument, spawned without a shell. Placeholder values
      // land as (parts of) argv entries, so there is no quoting for an author to get wrong.
      const argv = resolveArgvTemplate(agentCommand, values, { onWarn: onTemplateWarn })
      resolvedCommand = argv
      bin = argv[0]
      spawnArgs = argv.slice(1)
      proc = process.platform === 'win32'
        ? spawn(bin, spawnArgs, { cwd: runCwd, stdio, env: agentEnv })
        : spawnPosix(shellBin, loginShellArgv(bin, spawnArgs))
    } else if (isTemplateCommand) {
      resolvedCommand = agentCommand
      if (values.spec_file) resolvedCommand = resolvedCommand.replace(/\{spec_file\}/g, values.spec_file)
      for (const name of ['description', 'title']) {
        if (!agentCommand.includes(`{${name}}`)) continue
        resolvedCommand = replaceShellPlaceholder(resolvedCommand, name, values[name], { onWarn: onTemplateWarn })
      }
      bin = shellBin
      spawnArgs = ['-i', '-l', '-c', resolvedCommand]
      proc = process.platform === 'win32'
        ? spawn('cmd.exe', ['/c', resolvedCommand], { cwd: runCwd, stdio, env: agentEnv })
        : spawnPosix(shellBin, spawnArgs)
    } else {
      const parts = argvCommand ? agentCommand : agentCommand.trim().split(/\s+/)
      bin = parts[0]
      const baseArgs = parts.slice(1)
      // Conversation turns tell Claude which conversation it is in, so tasks it creates link back.
      if (job.conversation_id && (runtimeName || DEFAULT_RUNTIME) === 'claude') {
        baseArgs.push('--append-system-prompt', conversationSystemNote(job.conversation_id))
      }
      let promptArg = job.prompt
      if (process.platform === 'win32' && !job.prevSessionId) {
        promptFile = path.join(os.tmpdir(), `qalatra-prompt-${job.id}.txt`)
        fs.writeFileSync(promptFile, job.prompt, 'utf8')
        promptArg = `"Read and follow the instructions in the file: ${promptFile}"`
      }
      // Only one of these reaches argv: the new turn on a resumed session, the full prompt otherwise.
      const promptTooLarge = promptArgError(job.prevSessionId ? resumeMessageForJob(job) : promptArg)
      if (promptTooLarge) throw new Error(promptTooLarge)
      spawnArgs = runtime.buildArgs({
        baseArgs,
        prompt: promptArg,
        // --resume restores the prior transcript provider-side. Only the new turn belongs here;
        // job.prompt contains the complete task-note history and must never be replayed.
        resumeMessage: resumeMessageForJob(job),
        resumeId: job.prevSessionId || null,
        // A conversation's first turn creates its session under the id reserved for it.
        newSessionId: job.newSessionId || null,
        stream,
        onWarn: message => console.error(`[workers] job ${job.id} (${runtimeName || DEFAULT_RUNTIME}): ${message}`),
      })
      // The -c '"$0" "$@"' bin ...args structure must survive intact — the args are deliberately
      // not re-parsed by the shell — so the recorder and launcher wrap the whole shell invocation
      // rather than being folded into the -c payload. bin/spawnArgs stay the agent's own, so
      // launch diagnostics keep reporting the agent, not systemd-run.
      proc = process.platform === 'win32'
        ? spawn(bin, spawnArgs, { cwd: runCwd, stdio, shell: true, env: agentEnv })
        // Set it after login startup files too. A shell's default account must not win.
        : spawnPosix(shellBin, profile
            ? loginShellArgv('env', [`CLAUDE_CONFIG_DIR=${profile}`, bin, ...spawnArgs])
            : loginShellArgv(bin, spawnArgs))
    }
  } catch (spawnErr) {
    memoryMonitor?.cancel()
    release()
    closeRunFds(run)
    if (run) removeRunDir(run.runDir)
    if (promptFile) { try { fs.unlinkSync(promptFile) } catch {} }
    if (specFile) { try { fs.unlinkSync(specFile) } catch {} }
    const result = appendLaunchDiagnostics(
      `Failed to start agent: ${spawnErr.message}\n\nCommand: ${bin} ${spawnArgs.slice(0, 2).join(' ')}`,
      { cwd: runCwd, agentPath: job.agent_path, shellBin, env: agentEnv, agentCommand, resolvedCommand, commandMode, runtimeName, memory },
    )
    await finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result, sessionId: null, failureKind: 'launch_failed' })
    return false
  }
  // The child holds its own copies; the server reads the files back through tails.
  closeRunFds(run)

  // A hung job holds an admission slot for the whole window, so keep this bounded. 60 sits above the
  // 45 that every deliberately-configured agent here settled on. Override with timeout_minutes.
  const timeoutMinutes = cfg?.timeout_minutes ?? 60
  // Opt-in second limit: a wall clock can't tell a productive 50-minute run from one wedged after
  // 90 seconds, but streamed output can. Left off by default because a single long tool call
  // (a full test suite, a big build) legitimately emits nothing for a while.
  const idleMinutes = Number(cfg?.idle_timeout_minutes) || 0
  const meta = {
    version: 1,
    jobId: job.id,
    pid: proc.pid ?? null,
    pidStart: processStartTime(proc.pid),
    scopeUnit,
    // Windows has neither the exit recorder nor a process identity check, so its runs still end
    // with the server that launched them.
    adoptable: process.platform !== 'win32',
    launchedAt: Date.now(),
    deadlineAt: Date.now() + timeoutMinutes * 60 * 1000,
    timeoutMinutes,
    idleMinutes,
    runtimeName,
    stream,
    outputRules: Array.isArray(cfg?.output_rules) ? cfg.output_rules : [],
    runCwd,
    agentPath: job.agent_path,
    shellBin,
    agentCommand,
    resolvedCommand,
    commandMode,
    memory,
    promptFile,
    specFile,
  }
  if (meta.adoptable && (!meta.pid || !meta.pidStart)) meta.adoptable = false
  try { writeRunMeta(run.runDir, meta) }
  catch (err) {
    meta.adoptable = false
    console.error(`[workers] could not record run metadata for job ${job.id}: ${err.message} — this run will not survive a server restart`)
  }

  superviseAgentRun({ dbCall, notify, job, meta, runDir: run.runDir, proc, release, memoryMonitor, diagnosticsEnv: () => agentEnv })
  if (job.conversation_id) {
    try { notify({ type: 'conversation:changed', conversationId: job.conversation_id }) } catch {}
  }
  // The process is up: this is the moment an orchestrator should see RUNNING.
  void runJobHooks('started', { job })
  return true
}

function closeRunFds(run) {
  for (const key of ['stdoutFd', 'stderrFd']) {
    if (run?.[key] == null) continue
    try { fs.closeSync(run[key]) } catch {}
    run[key] = null
  }
}

function readAgentConfig(agentPath) {
  try { return JSON.parse(fs.readFileSync(path.join(agentPath, 'agent.config'), 'utf8')) } catch { return null }
}

/** Cheap liveness for a run this process did not spawn (no 'exit' event to wait for). */
function pidExists(pid) {
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

/**
 * Watch one agent run to its terminal state and persist it. Shared by a run this instance just
 * launched (`proc` set: its 'close' event is the end) and one re-adopted after a restart (`proc`
 * null: the exit recorder's file, or the tracked pid disappearing, is the end). `knownExit` is a run
 * that already ended while no server was watching; it is read back and finished at once.
 */
function superviseAgentRun({ dbCall, notify, job, meta, runDir, proc = null, release, memoryMonitor = null, diagnosticsEnv, lastActivityAt = null, knownExit = null }) {
  const runtime = getRuntime(meta.runtimeName)
  const consumer = runtime.createConsumer({ stream: meta.stream })
  const { timeoutMinutes, idleMinutes, scopeUnit } = meta
  let stderr = ''
  let watchdog = null
  let watchdogArmError = null
  let bumpIdle = () => {}
  let settled = false
  let pollTimer = null

  // stderr stays whole-buffered (it is small and used verbatim in failure messages) but is
  // capped so a runaway agent logging to stderr for an hour can't exhaust the worker.
  const appendStderr = d => {
    if (stderr.length >= MAX_STDERR) return
    stderr = (stderr + d).slice(0, MAX_STDERR)
  }
  const files = runFiles(runDir)
  const outTail = createFileTail(files.stdout, d => consumer.push(d))
  const errTail = createFileTail(files.stderr, d => appendStderr(d))
  const pump = opts => {
    if (outTail.read(opts) + errTail.read(opts) > 0) bumpIdle()
  }
  // A re-adopted run has everything it wrote before the restart waiting in the files.
  if (!proc) pump({ all: true })

  const runHandle = { jobId: job.id, proc: proc ?? { pid: meta.pid }, scopeUnit, adoptable: meta.adoptable, stoppedByUser: false }
  runningAgentProcs.add(runHandle)

  const diagnosticsContext = () => ({
    cwd: meta.runCwd, agentPath: job.agent_path, shellBin: meta.shellBin, env: diagnosticsEnv(),
    agentCommand: meta.agentCommand, resolvedCommand: meta.resolvedCommand, commandMode: meta.commandMode,
    runtimeName: meta.runtimeName, memory: meta.memory,
  })
  const cleanupFiles = () => {
    if (meta.promptFile) { try { fs.unlinkSync(meta.promptFile) } catch {} }
    if (meta.specFile) { try { fs.unlinkSync(meta.specFile) } catch {} }
  }

  const complete = async (code, signal) => {
    if (settled) return
    settled = true
    clearInterval(pollTimer)
    pump({ all: true })
    outTail.close()
    errTail.close()
    const timeoutKind = watchdog?.timeoutKind ?? null
    watchdog?.cancel()
    // Before the reap below: the scope's own memory.events is only readable while it exists.
    let memoryDiagnostics = null
    try {
      if (!timeoutKind && !watchdogArmError) memoryDiagnostics = await memoryMonitor?.finish({ code, signal })
    } catch (err) {
      console.error(`[workers] memory evidence unavailable for job ${job.id}: ${err.message}`)
    } finally {
      memoryMonitor?.cancel()
    }
    const oomKilled = isOomKill(memoryDiagnostics)
    // A clean exit that leaves work in the scope: the agent ended its turn on a backgrounded
    // command. Look before the reap below, which is what kills that work.
    let abandoned = []
    if (scopeUnit && code === 0 && !timeoutKind && !watchdogArmError && !oomKilled) {
      try { abandoned = await abandonedWork(scopeCgroupPath(scopeUnit)) } catch {}
    }
    // The tracked command can exit while a daemonized tool remains in the scope with closed
    // stdio. Reap any such remainder on every terminal path, not only when the watchdog fired.
    if (scopeUnit) killProcessTree(runHandle)
    runningAgentProcs.delete(runHandle)
    release()
    cleanupFiles()

    let { result, sessionId, usage, mcpToolCalls } = consumer.finish()
    const hadOutput = Boolean(result || usage)

    // A timeout is Qalatra's own limit cutting off an agent that was still working — a resource
    // event, not an agent failure — so it gets its own terminal status alongside `orphaned`
    // rather than polluting failure counts. Streaming means sessionId survives the kill, so
    // these stay resumable (see the resume lookup in db-worker.js).
    const stopped = runHandle.stoppedByUser && !timeoutKind && !oomKilled
    const status = stopped ? 'cancelled' : watchdogArmError ? 'failed' : (timeoutKind ? 'timed_out' : (code === 0 && !oomKilled && !abandoned.length ? 'done' : 'failed'))
    const timeoutNotice = timeoutKind === 'idle'
      ? `Agent killed after ${idleMinutes} minutes with no output (idle_timeout_minutes).`
      : `Agent timed out after ${timeoutMinutes} minutes (set timeout_minutes in agent.config to raise it).`
    if (stopped) {
      result = `Stopped by you.${result ? `\n\nPartial output before it stopped:\n${result}` : ''}`
    } else if (watchdogArmError) {
      result = `${watchdogArmError}\n\nThe agent was stopped rather than allowed to run without its configured timeout.${stderr.trim() ? '\n\nStderr:\n' + stderr.trim() : ''}`
    } else if (oomKilled || memoryDiagnostics?.unconfirmed) {
      const partial = result ? `\n\nPartial output before the kill:\n${result}` : ''
      const resumable = sessionId ? `\n\nSession ${sessionId} is resumable — send a follow-up message on this task to continue it.` : ''
      result = `${formatOomNotice(memoryDiagnostics)}${resumable}${partial}${stderr.trim() ? '\n\nStderr:\n' + stderr.trim() : ''}`
    } else if (timeoutKind) {
      const partial = result ? `\n\nPartial output before the kill:\n${result}` : ''
      const resumable = sessionId ? `\n\nSession ${sessionId} is resumable — send a follow-up message on this task to continue it.` : ''
      result = `${timeoutNotice}${resumable}${partial}${stderr.trim() ? '\n\nStderr:\n' + stderr.trim() : ''}`
    } else if (code == null && !proc) {
      // Re-adopted, and its process ended without the exit recorder running: it was killed by
      // something other than Qalatra's watchdog (an OOM outside our scope, a manual kill, reboot).
      const partial = result ? `\n\nPartial output before it stopped:\n${result}` : ''
      result = `The agent process ended without recording an exit status (killed while re-adopted after a Qalatra Server restart).${partial}${stderr.trim() ? '\n\nStderr:\n' + stderr.trim() : ''}`
    } else if (abandoned.length) {
      // The notice goes last, so the tail an orchestrator keeps still says why the turn failed.
      result = `${result ? `${result}\n\n` : ''}${formatAbandonedNotice(abandoned)}`
    } else if (!result) {
      result = stderr.trim() || `No output (exit code ${code})`
    } else if (status === 'failed' && stderr.trim()) {
      result += `\n\nStderr:\n${stderr.trim()}`
    }
    if (status === 'failed' && !abandoned.length) result = appendLaunchDiagnostics(result, diagnosticsContext())

    try {
      const persisted = await finishAgentJobSafely({
        dbCall, notify, job, status, result, sessionId,
        terminatedBy: stopped ? 'user' : timeoutKind ? 'timeout' : (oomKilled ? 'oom' : (abandoned.length ? EXITED_WITH_CHILDREN : null)),
        usage, mcpToolCalls, outputRules: meta.outputRules,
        failureInfo: status === 'failed' || timeoutKind ? { output:hadOutput, code, env:diagnosticsEnv() } : null,
        failureKind: oomKilled ? 'oom' : (abandoned.length ? EXITED_WITH_CHILDREN : null), memoryDiagnostics,
      })
      // Kept when the terminal state did not land, so the next boot can still finish the job.
      if (persisted) removeRunDir(runDir)
    } catch (err) {
      console.error(`[workers] agent completion handler failed for job ${job.id}: ${err.message}`)
    }
  }

  if (knownExit != null) {
    void complete(knownExit, null)
    return
  }

  if (meta.pid) {
    try {
      watchdog = createAgentWatchdog({
        pid: meta.pid,
        scopeUnit,
        // Measured from the original launch, so a restart never extends a run's allowance.
        wallClockMs: Math.max(0, meta.deadlineAt - Date.now()),
        idleTimeoutMs: idleMinutes * 60 * 1000,
        label: job.id,
        lastActivityAt,
      })
    } catch (err) {
      // Running without the configured safety boundary is worse than failing this one job visibly.
      watchdogArmError = err.message
      killProcessTree(runHandle)
      console.error(`[workers] ${err.message}`)
    }
  }
  bumpIdle = () => watchdog?.activity()

  pollTimer = setInterval(() => {
    pump()
    if (proc) return
    // Re-adopted: no 'exit' event will come, so the recorder's file or the pid vanishing is the end.
    const code = readExitStatus(runDir)
    if (code != null) { void complete(code, null); return }
    if (!pidExists(meta.pid)) void complete(readExitStatus(runDir), null)
  }, proc ? 250 : 1000)

  if (!proc) return

  proc.on('close', (code, signal) => { void complete(code, signal) })

  proc.on('error', err => {
    if (settled) return
    settled = true
    clearInterval(pollTimer)
    outTail.close()
    errTail.close()
    memoryMonitor?.cancel()
    watchdog?.cancel()
    if (scopeUnit) killProcessTree(runHandle)
    runningAgentProcs.delete(runHandle)
    release()
    cleanupFiles()
    removeRunDir(runDir)
    const result = appendLaunchDiagnostics(
      `Failed to start agent: ${err.message}\n\nCommand: ${sanitizeCommand(meta.agentCommand)}`,
      diagnosticsContext(),
    )
    finishAgentJobSafely({ dbCall, notify, job, status: 'failed', result, sessionId: null, failureKind: 'launch_failed' })
      .catch(err => console.error(`[workers] agent error handler failed for job ${job.id}: ${err.message}`))
  })
}

/** Kill a run's systemd scope by name only — never by pid, which may belong to someone else by now. */
function killScopeOnly(scopeUnit) {
  if (!scopeUnit || process.platform !== 'linux') return
  spawnSync('systemctl', ['--user', 'kill', '--kill-whom=all', '--signal=SIGKILL', scopeUnit], { stdio: 'ignore', timeout: 5_000 })
}

/** Session id and partial output from a run whose process is gone, so the orphan stays resumable. */
function salvageRun(meta, runDir) {
  const consumer = getRuntime(meta.runtimeName).createConsumer({ stream: meta.stream })
  let stderr = ''
  createFileTail(runFiles(runDir).stdout, d => consumer.push(d)).read({ all: true })
  createFileTail(runFiles(runDir).stderr, d => { if (stderr.length < MAX_STDERR) stderr = (stderr + d).slice(0, MAX_STDERR) }).read({ all: true })
  let parsed = {}
  try { parsed = consumer.finish() ?? {} } catch {}
  const sessionId = parsed.sessionId ?? null
  const lines = ['Job orphaned: the app instance running it stopped (restart or crash), and its agent process was no longer running when the next instance started. This is an infrastructure event, not an agent failure; partial work may still have landed.']
  if (sessionId) lines.push(`Session ${sessionId} is resumable — send a follow-up message on this task to continue it.`)
  if (parsed.result) lines.push(`Partial output before it stopped:\n${parsed.result}`)
  if (stderr.trim()) lines.push(`Stderr:\n${tail(stderr.trim(), 8192)}`)
  return { sessionId, result: lines.join('\n\n') }
}

function tail(text, chars) {
  return text.length > chars ? text.slice(-chars) : text
}

/**
 * Boot-time reconciliation, before anything is reported to an orchestrator. Each job the previous
 * instance left 'running' is, in order of preference:
 *   - finished, when its exit recorder wrote a status while no server was watching (done/failed as usual);
 *   - re-adopted, when its tracked process is still the one that was launched (it keeps its slot,
 *     its original deadline and its scope, and finishes through the normal path);
 *   - orphaned, only when the work really is gone — with the session id and partial output its
 *     files still hold, so the orchestrator sees an infrastructure interruption that is resumable.
 * Returns the orphaned jobs, which is what `orphanedAtBoot` resolves with.
 */
export async function recoverRunningJobs(ctx) {
  const { dbCall, loadSettings, notify = () => {}, startedAt = null, dataDir } = ctx
  const running = await dbCall('getRunningAgentJobs')
  const lost = []
  const details = {}
  const kept = []
  for (const job of running ?? []) {
    try {
      const runDir = agentRunDir(dataDir, job.id)
      const meta = readRunMeta(runDir)
      if (!meta) { lost.push(job.id); continue }
      const diagnosticsEnv = () => buildAgentEnv(loadSettings(), readAgentConfig(job.agent_path), meta.shellBin, job.agent_path)
      const knownExit = readExitStatus(runDir)
      if (knownExit != null) {
        kept.push(job.id)
        console.error(`[workers] job ${job.id} ended (exit ${knownExit}) while no server was watching; finishing it`)
        superviseAgentRun({ dbCall, notify, job, meta, runDir, release: () => {}, diagnosticsEnv, knownExit })
        continue
      }
      if (meta.adoptable && runProcessAlive(meta)) {
        kept.push(job.id)
        console.error(`[workers] re-adopted running job ${job.id} (pid ${meta.pid}${meta.scopeUnit ? `, ${meta.scopeUnit}` : ''})`)
        superviseAgentRun({
          dbCall, notify, job, meta, runDir,
          // A conversation turn never held a slot, so a re-adopted one does not take one either.
          release: job.conversation_id ? () => {} : jobScheduler.adopt(),
          memoryMonitor: monitorScopeMemory(meta.scopeUnit, meta.memory),
          diagnosticsEnv,
          lastActivityAt: lastOutputAt(runDir),
        })
        continue
      }
      // The agent is gone. Reap anything left in its scope, and keep what it said.
      killScopeOnly(meta.scopeUnit)
      lost.push(job.id)
      details[job.id] = salvageRun(meta, runDir)
    } catch (err) {
      console.error(`[workers] could not reconcile running job ${job.id}: ${err.message}`)
      lost.push(job.id)
    }
  }
  const reset = await dbCall('resetStuckJobs', startedAt, { ids: lost, details })
  try { sweepRunDirs(dataDir, kept) } catch {}
  return Array.isArray(reset?.orphaned) ? reset.orphaned : []
}

async function autoRunAgents({ dbCall }) {
  const tasks = await dbCall('getAutorunTasks')
  for (const task of tasks) {
    // One unavailable account must not block all the other scheduled tasks.
    try { await dbCall('createAgentJob', task.id, null) }
    catch (err) { console.error(`[workers] cannot queue scheduled task ${task.id}: ${err.message}`) }
  }
}

async function runDueHeartbeats({ dbCall }) {
  const due = await dbCall('getDueHeartbeats')
  // fireHeartbeat queues the job and advances next_run_at atomically, so a restart mid-pass cannot
  // fire the same slot twice.
  for (const hb of due) await dbCall('fireHeartbeat', hb.id)
}
