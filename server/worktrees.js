import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'

/**
 * Per-task git worktrees for agent folders that opt in with agent.config `worktrees: true`.
 *
 * Jobs in one agent folder share its checkout, so they run one at a time (getQueuedJobs). A repo's
 * whole FlightDesk workload then queues behind itself — on drift, four dispatches queued together
 * started after 90, 128, 209 and 303 minutes. Giving each task its own checkout lets different
 * tasks run side by side while one task's jobs still serialize.
 *
 * Layout: <repo-root>/.qalatra-worktrees/<task-ref>/, and the agent runs in the same subfolder of
 * that worktree as the bound folder occupies in the main tree, so agent.config, CLAUDE.md/AGENTS.md
 * and relative paths resolve as they always have. The path is stable per task on purpose: Claude
 * keys sessions by cwd, so a task resumes only if every one of its jobs launches in one directory.
 *
 * Only the spawn cwd moves. job.agent_path stays the bound folder, and identity (.flightdeskrc,
 * which is untracked and never exists in a worktree) and agent.config are read from there.
 */

export const WORKTREES_DIR = '.qalatra-worktrees'
const GIT_TIMEOUT_MS = 5 * 60_000
const LOCK_RETRIES = 4

export class WorktreeError extends Error {}

function git(args, { cwd, timeout = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim() || err.message
        reject(Object.assign(new Error(detail), { gitArgs: args }))
      } else {
        resolve(String(stdout).trim())
      }
    })
  })
}

const LOCK_ERROR = /index\.lock|\.lock'?:? File exists|cannot lock ref|Unable to create .*\.lock|could not lock/i

/**
 * Parallel fetches and worktree adds from sibling worktrees share one .git, so an occasional
 * index.lock or ref-lock collision is expected. Retry those briefly; anything else is real.
 */
async function gitRetryingLocks(args, opts) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await git(args, opts)
    } catch (err) {
      if (attempt >= LOCK_RETRIES || !LOCK_ERROR.test(err.message)) throw err
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt))
    }
  }
}

/** A task ref becomes one directory name: no separators, no dot-names, bounded length. */
export function worktreeDirName(taskRef) {
  const name = String(taskRef ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '').slice(0, 120)
  return name || null
}

const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._\/-]+(?<!\.lock)(?<![./])$/

/** `base_branch` from the repo's agents/pipeline-config.md table row, if it has one. */
export function baseBranchFromPipelineConfig(text) {
  const match = /^\|\s*`?base_branch`?\s*\|\s*`?([^`|\s]+)`?\s*\|/m.exec(String(text ?? ''))
  return match ? match[1] : null
}

/**
 * The branch a new task worktree starts from, first match wins: the dispatch's own base_branch
 * (external_meta), agent.config `worktree_base`, the repo's agents/pipeline-config.md, then
 * origin's default branch. Never a hardcoded name.
 */
export async function resolveBaseBranch({ repoRoot, cfg, meta }) {
  const candidates = [
    meta?.base_branch,
    cfg?.worktree_base,
    (() => {
      try { return baseBranchFromPipelineConfig(fs.readFileSync(path.join(repoRoot, 'agents', 'pipeline-config.md'), 'utf8')) }
      catch { return null }
    })(),
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue
    const branch = candidate.trim()
    if (!BRANCH_NAME.test(branch)) throw new WorktreeError(`invalid base branch "${branch}"`)
    return branch
  }
  try {
    const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: repoRoot, timeout: 10_000 })
    if (head.startsWith('origin/')) return head.slice('origin/'.length)
  } catch {}
  throw new WorktreeError('no base branch: set base_branch in agents/pipeline-config.md or worktree_base in agent.config')
}

/**
 * Agent folders whose tracked agent.config is read from a checkout that is not on the repo's base
 * branch (resolveBaseBranch without a dispatch or config override), e.g. a main tree left on a task
 * branch or detached. Jobs then run whatever config that branch has. One entry per repo; linked
 * worktrees, an untracked agent.config, a non-repo folder or an unresolvable base are skipped.
 */
export async function configBranchMismatches(agentPaths) {
  const byRepo = new Map()
  await Promise.all(agentPaths.map(async agentPath => {
    try {
      await git(['ls-files', '--error-unmatch', '--', 'agent.config'], { cwd: agentPath, timeout: 10_000 })
      const repoRoot = fs.realpathSync(await git(['rev-parse', '--show-toplevel'], { cwd: agentPath, timeout: 10_000 }))
      // A linked worktree (a task worktree, a sibling checkout) is on its own branch by design.
      const [gitDir, commonDir] = (await git(['rev-parse', '--git-dir', '--git-common-dir'], { cwd: repoRoot, timeout: 10_000 }))
        .split('\n').map(d => fs.realpathSync(path.resolve(repoRoot, d)))
      if (gitDir !== commonDir) return
      if (!byRepo.has(repoRoot)) byRepo.set(repoRoot, [])
      byRepo.get(repoRoot).push(agentPath)
    } catch {}
  }))
  const mismatches = []
  for (const [repoRoot, agents] of byRepo) {
    let base
    try { base = await resolveBaseBranch({ repoRoot }) } catch { continue }
    let branch = null
    try { branch = await git(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repoRoot, timeout: 10_000 }) } catch {}
    if (branch === base) continue
    let head = branch
    if (!head) {
      try { head = `detached HEAD at ${await git(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, timeout: 10_000 })}` } catch { head = 'detached HEAD' }
    }
    mismatches.push({ repoRoot, base, branch, head, agents: agents.sort() })
  }
  return mismatches.sort((a, b) => a.repoRoot.localeCompare(b.repoRoot))
}

export function formatConfigBranchWarning({ repoRoot, base, head, agents }) {
  return `[agents] WARNING: ${repoRoot} is on ${head}, not ${base}. Jobs for ${agents.join(', ')} run with ` +
    `the agent.config on that checkout, not the one on ${base}. Park it with: git -C ${repoRoot} switch ${base}`
}

export async function repoRootFor(agentPath) {
  try {
    return fs.realpathSync(await git(['rev-parse', '--show-toplevel'], { cwd: agentPath, timeout: 10_000 }))
  } catch (err) {
    throw new WorktreeError(`${agentPath} is not inside a git repository: ${err.message}`)
  }
}

/** Keep the worktrees out of `git status` without touching the tracked .gitignore. */
async function ensureExcluded(repoRoot) {
  const commonDir = path.resolve(repoRoot, await git(['rev-parse', '--git-common-dir'], { cwd: repoRoot, timeout: 10_000 }))
  const excludeFile = path.join(commonDir, 'info', 'exclude')
  const line = `/${WORKTREES_DIR}/`
  let current = ''
  try { current = fs.readFileSync(excludeFile, 'utf8') } catch {}
  if (current.split(/\r?\n/).includes(line)) return
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true })
  fs.appendFileSync(excludeFile, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`)
}

/**
 * Untracked files the agent depends on (.env, local config) don't exist in a fresh worktree.
 * agent.config `worktree_copy` lists them relative to the repo root; each is copied once, when the
 * worktree is created. Paths that escape the repo are refused.
 */
function declaredCopies(list) {
  if (!Array.isArray(list)) return []
  return list.filter(entry => typeof entry === 'string' && entry.trim()).map(entry => {
    const rel = path.normalize(entry.trim())
    if (path.isAbsolute(rel) || rel.split(path.sep).includes('..')) throw new WorktreeError(`worktree_copy entry "${entry}" must be a path inside the repo`)
    return rel
  })
}

function copyDeclaredFiles(repoRoot, worktree, rels) {
  const copied = []
  for (const rel of rels) {
    const from = path.join(repoRoot, rel)
    const to = path.join(worktree, rel)
    if (!fs.existsSync(from) || fs.existsSync(to)) continue
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.cpSync(from, to, { recursive: true })
    copied.push(rel)
  }
  return copied
}

// Creation and removal of one worktree never overlap: a cleanup that decided a worktree was idle
// must finish before a job that was claimed meanwhile recreates it, and vice versa.
const locks = new Map()
async function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve()
  let release
  const mine = new Promise(resolve => { release = resolve })
  const chained = prev.then(() => mine)
  locks.set(key, chained)
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (locks.get(key) === chained) locks.delete(key)
  }
}

/** `worktree` is exactly <repoRoot>/.qalatra-worktrees/<name>: the only thing ever deleted by hand. */
function isOwnWorktreeDir(repoRoot, worktree) {
  const parent = path.join(repoRoot, WORKTREES_DIR)
  return path.dirname(path.resolve(worktree)) === path.resolve(parent) && path.basename(worktree) !== '..'
}

function isWorktree(dir) {
  try { return fs.statSync(path.join(dir, '.git')).isFile() } catch { return false }
}

/**
 * Find or create the task's worktree and return the cwd the agent should launch in. Throws a
 * WorktreeError (reported as launch_failed) rather than ever falling back to the shared folder:
 * two jobs in one tree is exactly what this exists to prevent.
 */
export async function ensureTaskWorktree({ agentPath, taskRef, cfg = null, meta = null, log = console }) {
  const dirName = worktreeDirName(taskRef)
  if (!dirName) throw new WorktreeError(`task ref "${taskRef}" cannot name a worktree`)
  const repoRoot = await repoRootFor(agentPath)
  const rel = path.relative(repoRoot, fs.realpathSync(agentPath))
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new WorktreeError(`${agentPath} is outside its repo root ${repoRoot}`)
  const worktree = path.join(repoRoot, WORKTREES_DIR, dirName)

  return withLock(worktree, async () => {
    let created = false
    let base = null
    if (fs.existsSync(worktree)) {
      // Reused as is: between turns the agent owns the contents — its branch, uncommitted work,
      // build output.
      if (!isWorktree(worktree)) throw new WorktreeError(`${worktree} exists but is not a git worktree`)
    } else {
      const copies = declaredCopies(cfg?.worktree_copy) // validated before anything is created
      base = await resolveBaseBranch({ repoRoot, cfg, meta })
      await ensureExcluded(repoRoot)
      try {
        await gitRetryingLocks(['fetch', 'origin', base], { cwd: repoRoot })
      } catch (err) {
        throw new WorktreeError(`git fetch origin ${base} failed: ${err.message}`)
      }
      // Detached: the main tree already has the base branch checked out, and git refuses to check
      // one branch out in two places. The agent creates its task branch from here.
      try {
        await gitRetryingLocks(['worktree', 'add', '--detach', worktree, `origin/${base}`], { cwd: repoRoot })
      } catch (err) {
        throw new WorktreeError(`git worktree add from origin/${base} failed: ${err.message}`)
      }
      created = true
      const copied = copyDeclaredFiles(repoRoot, worktree, copies)
      log.error?.(`[worktrees] created ${worktree} from origin/${base}${copied.length ? ` (copied ${copied.join(', ')})` : ''}`)
    }
    const cwd = path.join(worktree, rel)
    if (!fs.existsSync(cwd)) throw new WorktreeError(`${rel || '.'} does not exist in ${worktree} (is the agent folder committed on ${base ?? 'its branch'}?)`)
    return { cwd, worktree, repoRoot, created, base }
  })
}

/** Run a command; resolves { stdout } or rejects with the command's stderr as the message. */
function run(cmd, args, { cwd, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(String(stderr || '').trim() || err.message), { stdout: String(stdout ?? ''), code: err.code }))
      else resolve({ stdout: String(stdout) })
    })
  })
}

// A nested file this user cannot delete surfaces from fs.rmSync as ENOTEMPTY on the top folder.
const PERMISSION_ERROR = /EACCES|EPERM|ENOTEMPTY|permission denied|operation not permitted|not empty/i
// Deletes everything inside the mounted folder as root. The folder itself stays (it is the mount
// point); the Qalatra user removes it afterwards, since it owns the parent.
const DOCKER_IMAGE = 'alpine:3'

/** Is the Docker daemon reachable with this user's CLI? */
async function dockerAvailable(exec) {
  try { await exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 15_000 }); return true } catch { return false }
}

/**
 * Stop the Compose projects that belong to this worktree alone (a task's own dev stack), so no
 * container keeps writing into it or holds its files. A project belongs to it only when every one
 * of its compose files is inside the worktree and none of its containers bind-mounts anything
 * outside it. One project name is often shared: mi-core's stack is a single project ("mi-core")
 * started from the main checkout and from worktrees, with fixed container names and data in the
 * main checkout, so `down -v` there would stop the shared dev database and delete shared volumes.
 * Those are left running. Failures are logged, never fatal: removal goes ahead either way.
 */
async function stopComposeStacks(worktree, { exec, log }) {
  // Docker reports resolved paths; the worktree may be named through a symlink (/var → /private/var).
  let real = worktree
  try { real = fs.realpathSync(worktree) } catch {}
  const roots = [...new Set([worktree, real])]
  const inside = p => typeof p === 'string' && roots.some(r => p === r || p.startsWith(r + path.sep))
  let projects = []
  try {
    const { stdout } = await exec('docker', ['compose', 'ls', '--all', '--format', 'json'], { timeout: 30_000 })
    projects = JSON.parse(stdout || '[]')
  } catch (err) {
    log.error?.(`[worktrees] could not list Compose projects for ${worktree}: ${err.message}`)
    return
  }
  for (const p of projects) {
    const files = String(p.ConfigFiles ?? '').split(',').map(f => f.trim()).filter(Boolean)
    if (!p.Name || !files.some(inside)) continue
    if (!files.every(inside)) {
      log.error?.(`[worktrees] left Compose project ${p.Name} running: it is also run from outside ${worktree}`)
      continue
    }
    let mounts = []
    try {
      const ids = (await exec('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${p.Name}`], { timeout: 30_000 })).stdout.split(/\s+/).filter(Boolean)
      if (ids.length) {
        const { stdout } = await exec('docker', ['inspect', '--format', '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}{{println}}{{end}}{{end}}', ...ids], { timeout: 30_000 })
        mounts = stdout.split('\n').map(m => m.trim()).filter(Boolean)
      }
    } catch (err) {
      log.error?.(`[worktrees] left Compose project ${p.Name} running: could not inspect its containers: ${err.message}`)
      continue
    }
    const outside = mounts.filter(m => !inside(m))
    if (outside.length) {
      log.error?.(`[worktrees] left Compose project ${p.Name} running: it uses ${outside[0]}, outside ${worktree}`)
      continue
    }
    try {
      await exec('docker', ['compose', '-p', p.Name, 'down', '-v', '--remove-orphans'], { cwd: worktree, timeout: 180_000 })
      log.error?.(`[worktrees] stopped Compose project ${p.Name}, which ran from ${worktree}`)
    } catch (err) {
      log.error?.(`[worktrees] docker compose down for ${p.Name} (${worktree}) failed: ${err.message}`)
    }
  }
}

/** Size of a folder in bytes (du; what it cannot read is left out), or null. */
async function folderSize(dir, exec) {
  let stdout = ''
  try { stdout = (await exec('du', ['-sk', dir], { timeout: 120_000 })).stdout } catch (err) { stdout = err.stdout ?? '' }
  const kb = Number.parseInt(stdout.trim().split(/\s+/)[0], 10)
  return Number.isFinite(kb) ? kb * 1024 : null
}

function formatSize(bytes) {
  if (bytes == null) return 'unknown size'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`
  return `${Math.ceil(bytes / 1024)} KB`
}

/**
 * Delete a leftover worktree folder that git did not (or could not) delete. A container in the
 * task's dev stack can leave root-owned files (a Postgres data dir) that the Qalatra user cannot
 * delete; those go through a throwaway root container instead. The Qalatra user is in the docker
 * group on fleet boxes, so it may. Only ever a real directory that is a direct child of the repo's
 * worktrees folder, never a symlink, so the bind mount cannot point anywhere else.
 */
async function deleteLeftover(repoRoot, worktree, { exec, log }) {
  try {
    fs.rmSync(worktree, { recursive: true, force: true })
    return { ok: true }
  } catch (rmErr) {
    if (!PERMISSION_ERROR.test(`${rmErr.code ?? ''} ${rmErr.message}`)) return { ok: false, error: rmErr.message }
    const stat = fs.lstatSync(worktree, { throwIfNoEntry: false })
    const parent = path.join(repoRoot, WORKTREES_DIR)
    const real = stat && !stat.isSymbolicLink() && stat.isDirectory() ? fs.realpathSync(worktree) : null
    if (!real || path.dirname(real) !== fs.realpathSync(parent)) {
      return { ok: false, error: `${rmErr.message} (not deleting through Docker: not a plain folder under ${parent})` }
    }
    if (!(await dockerAvailable(exec))) {
      return { ok: false, error: `${rmErr.message}. Some files are owned by another user (often root, from a Docker container) and Docker is not available to delete them; remove ${worktree} by hand.` }
    }
    try {
      await exec('docker', ['run', '--rm', '--network', 'none', '-v', `${real}:/w`, DOCKER_IMAGE,
        'find', '/w', '-mindepth', '1', '-maxdepth', '1', '-exec', 'rm', '-rf', '{}', '+'], { timeout: 600_000 })
      fs.rmSync(worktree, { recursive: true, force: true })
      log.error?.(`[worktrees] deleted files in ${worktree} that the Qalatra user could not (through a Docker container)`)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `${rmErr.message}; deleting through Docker also failed: ${err.message}` }
    }
  }
}

/**
 * Remove a worktree unless a queued or running job still needs it. The check runs inside the same
 * lock creation takes, so it cannot race a job that is being launched into this worktree.
 * `exec` runs docker/du (injectable for tests).
 */
export async function removeWorktree({ repoRoot, worktree, isBusy, log = console, exec: execArg }) {
  const exec = execArg ?? run
  return withLock(worktree, async () => {
    if (!fs.existsSync(worktree)) return { removed: false, reason: 'missing' }
    if (await isBusy()) return { removed: false, reason: 'job_pending' }
    const own = isOwnWorktreeDir(repoRoot, worktree)
    if (own && (await dockerAvailable(exec))) await stopComposeStacks(worktree, { exec, log })
    const size = await folderSize(worktree, exec)
    let gitErr = null
    try {
      await gitRetryingLocks(['worktree', 'remove', '--force', worktree], { cwd: repoRoot })
    } catch (err) {
      gitErr = err
    }
    if (fs.existsSync(worktree)) {
      // Left behind: git no longer knows the folder (its record was pruned, or the repo was
      // re-cloned), or it could not delete files owned by another user. It is still Qalatra's own
      // folder, so delete it directly, but only a direct child of the repo's worktrees folder.
      const recoverable = !gitErr || /not a working tree/i.test(gitErr.message) || PERMISSION_ERROR.test(gitErr.message)
      if (!own || !recoverable) {
        const message = gitErr?.message ?? 'git left the folder in place'
        log.error?.(`[worktrees] git worktree remove ${worktree} failed: ${message}`)
        return { removed: false, reason: 'git_failed', error: message }
      }
      const deleted = await deleteLeftover(repoRoot, worktree, { exec, log })
      if (!deleted.ok) {
        log.error?.(`[worktrees] could not delete ${worktree}: ${deleted.error}`)
        return { removed: false, reason: 'rm_failed', error: deleted.error }
      }
    }
    try { await gitRetryingLocks(['worktree', 'prune'], { cwd: repoRoot }) } catch {}
    log.error?.(`[worktrees] removed ${worktree}, reclaiming ${formatSize(size)}`)
    return { removed: true, bytes: size }
  })
}

/** Is any queued or running job for this task ref inside this repo? */
async function taskRefBusy(dbCall, repoRoot, dirName) {
  const active = await dbCall('listActiveTaskRefs')
  return active.some(row => worktreeDirName(row.task_ref) === dirName && isUnder(row.agent_path, repoRoot))
}

function isUnder(target, root) {
  let real = target
  try { real = fs.realpathSync(target) } catch {}
  const rel = path.relative(root, real)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** A task finished: drop its worktree from the repo that holds this agent folder. */
export async function removeTaskWorktree({ dbCall, agentPath, taskRef, log = console, exec }) {
  const dirName = worktreeDirName(taskRef)
  if (!dirName || !agentPath || !fs.existsSync(agentPath)) return { removed: false, reason: 'unbound' }
  let repoRoot
  try { repoRoot = await repoRootFor(agentPath) } catch { return { removed: false, reason: 'not_a_repo' } }
  const worktree = path.join(repoRoot, WORKTREES_DIR, dirName)
  return removeWorktree({ repoRoot, worktree, log, exec, isBusy: () => taskRefBusy(dbCall, repoRoot, dirName) })
}

/**
 * Periodic sweep. A worktree goes when its work is finished (every task that ran there is closed
 * and nothing is queued or running), however recently it ran, which catches tasks closed by hand
 * or a removal that failed when the task closed. Otherwise it goes after `idleDays` with nothing
 * run, so an abandoned task does not hold a checkout and its node_modules forever. Last activity
 * comes from the jobs that ran there, or the directory's mtime when none are recorded.
 */
export async function sweepIdleWorktrees({ dbCall, idleDays = 7, now = Date.now(), log = console, exec }) {
  const summary = { checked: 0, removed: 0, finished: 0 }
  const agents = await dbCall('listWorktreeAgents')
  const roots = new Set()
  for (const agent of agents) {
    if (!fs.existsSync(agent.path)) continue
    try { roots.add(await repoRootFor(agent.path)) } catch {}
  }
  for (const repoRoot of roots) {
    const dir = path.join(repoRoot, WORKTREES_DIR)
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()) } catch { continue }
    for (const entry of entries) {
      summary.checked++
      const worktree = path.join(dir, entry.name)
      const finished = await dbCall('worktreeTasksFinished', worktree)
      if (finished) {
        const r = await removeWorktree({ repoRoot, worktree, log, exec, isBusy: () => taskRefBusy(dbCall, repoRoot, entry.name) })
        if (r.removed) { summary.removed++; summary.finished++ }
        continue
      }
      const last = await dbCall('lastJobActivityUnder', worktree)
      let lastMs = last ? Date.parse(`${String(last).replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(last) ? '' : 'Z'}`) : NaN
      if (!Number.isFinite(lastMs)) {
        try { lastMs = fs.statSync(worktree).mtimeMs } catch { continue }
      }
      if (now - lastMs < idleDays * 86_400_000) continue
      const r = await removeWorktree({ repoRoot, worktree, log, exec, isBusy: () => taskRefBusy(dbCall, repoRoot, entry.name) })
      if (r.removed) summary.removed++
    }
    // Drop git's records of worktrees whose folders are gone.
    try { await gitRetryingLocks(['worktree', 'prune'], { cwd: repoRoot }) } catch {}
  }
  return summary
}
