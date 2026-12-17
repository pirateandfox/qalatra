// Which Claude session is actually running in a Live terminal.
//
// A Live conversation starts Claude in tmux with `--session-id <reserved id>`, and the chat reads
// that session's transcript. But the process in the pane is not guaranteed to be on that session:
// the first launch can stop at a prompt and be quit, and the user can start `claude` again by hand in
// the same terminal. Claude Code writes `<config>/sessions/<pid>.json` for every interactive
// process ({ pid, sessionId, cwd, status, ... }), so walking the pane's process tree and reading
// those files tells us the real session and whether it is busy.

import fs from 'fs'
import path from 'path'
import { spawnSync } from 'child_process'
import { claudeConfigDirs } from './transcripts.js'

const SESSION_RE = /^[a-zA-Z0-9-]{8,80}$/

/** pid -> child pids for every process on the box, from one `ps` call. */
export function processChildren() {
  const out = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  const children = new Map()
  if (out.status !== 0) return children
  for (const line of out.stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!pid || ppid === undefined || Number.isNaN(ppid)) continue
    if (!children.has(ppid)) children.set(ppid, [])
    children.get(ppid).push(pid)
  }
  return children
}

/** The roots and every descendant, breadth first (so the shell comes before what it started). */
export function descendants(rootPids, children = processChildren()) {
  const seen = new Set()
  const queue = rootPids.filter(Number.isFinite)
  while (queue.length) {
    const pid = queue.shift()
    if (seen.has(pid)) continue
    seen.add(pid)
    for (const c of children.get(pid) ?? []) queue.push(c)
  }
  return [...seen]
}

/** Claude's own record for a pid, from any config dir, or null. */
export function claudeSessionForPid(pid, { configDirs = claudeConfigDirs() } = {}) {
  for (const dir of configDirs) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', `${pid}.json`), 'utf8'))
      if (rec && rec.pid === pid && SESSION_RE.test(String(rec.sessionId ?? ''))) {
        return { pid, sessionId: rec.sessionId, cwd: rec.cwd ?? null, status: rec.status ?? null }
      }
    } catch { /* no record for this pid here */ }
  }
  return null
}

/**
 * The Claude session running under these pane pids: the newest-started process with a session
 * record (a relaunch inside a dying one would otherwise lose to its parent). Null when no Claude
 * process is running in the pane, e.g. it exited back to the shell.
 */
export function claudeSessionInPane(panePids, { children, configDirs } = {}) {
  if (!panePids?.length) return null
  const dirs = configDirs ?? claudeConfigDirs()
  let found = null
  for (const pid of descendants(panePids, children ?? processChildren())) {
    const rec = claudeSessionForPid(pid, { configDirs: dirs })
    if (rec) found = rec
  }
  return found
}
