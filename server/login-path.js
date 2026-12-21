// A server started from Finder, the Dock or launchd gets a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin
// on macOS), so tools the user installed (tmux, git from Homebrew, CLIs in ~/.local/bin) are not
// found even though every terminal finds them. Dev runs never show this: they inherit the terminal's
// PATH. So on boot, before anything spawns, ask the user's login shell for its PATH and append the
// directories this process is missing, then a few well-known install locations. Existing entries
// keep their order, so nothing that already resolved changes. Imported first by server/index.js;
// children (MCP, db worker, terminals, agents) inherit the result through process.env.
//
// QALATRA_SKIP_LOGIN_PATH=1 turns it off.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MARK = '__QALATRA_PATH__'

function loginShell() {
  if (process.env.SHELL) return process.env.SHELL
  try { const s = os.userInfo().shell; if (s) return s } catch { /* fall through */ }
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

/** PATH as the user's interactive login shell sets it, or '' if that can't be read in time. */
function loginShellPath() {
  try {
    const out = execFileSync(loginShell(), ['-ilc', `printf '${MARK}%s${MARK}' "$PATH"`], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = out.match(new RegExp(`${MARK}(.*?)${MARK}`, 's'))
    return m ? m[1].trim() : ''
  } catch {
    return ''
  }
}

/** current PATH followed by any entries of `extra` it lacks (existing order kept, no duplicates). */
export function mergePath(current, ...extra) {
  const seen = new Set()
  const out = []
  for (const list of [current, ...extra]) {
    for (const dir of String(list || '').split(path.delimiter)) {
      if (!dir || seen.has(dir)) continue
      seen.add(dir)
      out.push(dir)
    }
  }
  return out.join(path.delimiter)
}

export function completePath() {
  if (process.platform === 'win32' || process.env.QALATRA_SKIP_LOGIN_PATH === '1') return
  const home = os.homedir()
  const wellKnown = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', path.join(home, '.local/bin')]
    .filter(dir => { try { return fs.statSync(dir).isDirectory() } catch { return false } })
  const before = process.env.PATH || ''
  const after = mergePath(before, loginShellPath(), wellKnown.join(path.delimiter))
  if (after !== before) {
    process.env.PATH = after
    console.log(`[server] PATH completed from the login shell: ${after}`)
  }
}

completePath()
