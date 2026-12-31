// A new terminal must open in the folder that was asked for, whatever folder the tmux server
// itself sits in.
//
// tmux 3.8 changes folder in the server before it forks a pane, and skips that when the server's
// own folder no longer exists (getcwd fails), so `new-session -c <folder>` is ignored and the pane
// inherits the deleted folder. That is what an app update did to the desktop app: the tmux server
// had been started from the app bundle, the updater deleted the bundle, and every new chat opened
// in a folder that was gone. Older tmux (3.4) changes folder in the child and is not affected, so
// on such a tmux case A passes with or without the fix; the test prints which kind it ran on.
//
// Everything here runs on its own tmux socket (TMUX_TMPDIR). It never touches the default server.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

if (spawnSync('tmux', ['-V']).status !== 0) {
  console.log('test-terminal-cwd: skipped (tmux not installed)')
  process.exit(0)
}

const startDir = process.cwd()
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-term-cwd-')))
const sockDir = path.join(tmp, 'sock')
const root = path.join(tmp, 'root')
fs.mkdirSync(sockDir, { recursive: true })
fs.mkdirSync(root, { recursive: true })

// Set before the module under test is loaded: every tmux it spawns inherits this environment.
process.env.TMUX_TMPDIR = sockDir
delete process.env.TMUX
delete process.env.TMUX_PANE

const { createTerminalManager } = await import('../server/terminal-sessions.js')

const failures = []
function check(ok, label) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
  if (!ok) failures.push(label)
}

function tmux(args, options = {}) {
  return spawnSync('tmux', args, { encoding: 'utf8', cwd: tmp, ...options })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function folder(name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function paneCwdNow(tmuxSession) {
  return tmux(['list-panes', '-t', tmuxSession, '-F', '#{pane_current_path}']).stdout.trim().split('\n')[0]
}

// The pane's folder once its shell has started; the last value seen if it never matches.
async function paneCwd(tmuxSession, expected, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let seen = ''
  while (Date.now() < deadline) {
    seen = paneCwdNow(tmuxSession)
    if (seen === expected) return seen
    await sleep(100)
  }
  return seen
}

/** The tmux server's own folder. Linux reports a removed folder as "<path> (deleted)". */
function serverCwd() {
  const pid = tmux(['display-message', '-p', '#{pid}']).stdout.trim()
  if (!/^\d+$/.test(pid)) return null
  if (process.platform === 'linux') {
    try { return fs.readlinkSync(`/proc/${pid}/cwd`) } catch { return null }
  }
  const out = spawnSync('lsof', ['-a', '-d', 'cwd', '-p', pid, '-Fn'], { encoding: 'utf8' }).stdout || ''
  const line = out.split('\n').find(l => l.startsWith('n'))
  return line ? line.slice(1) : null
}

async function screenShows(manager, id, text, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let screen = ''
  while (Date.now() < deadline) {
    screen = manager.captureScreen(id)
    if (screen.includes(text)) return true
    await sleep(100)
  }
  console.log(screen)
  return false
}

const manager = createTerminalManager({
  dataDir: path.join(tmp, 'data'),
  loadSettings: () => ({ workspaceRoot: root }),
})

try {
  const version = tmux(['-V']).stdout.trim()

  // ── Case A: a tmux server whose own folder has been deleted ──
  const gone = path.join(tmp, 'gone')
  fs.mkdirSync(gone)
  tmux(['start-server', ';', 'new-session', '-d', '-s', 'keep'], { cwd: gone })
  fs.rmdirSync(gone)
  const stuckCwd = serverCwd()
  check(stuckCwd !== null && !fs.existsSync(stuckCwd), `setup: the tmux server sits in a deleted folder (${stuckCwd})`)

  const probeDir = folder('probe')
  tmux(['new-session', '-d', '-s', 'probe', '-c', probeDir])
  const affected = (await paneCwd('probe', probeDir, 2000)) !== probeDir
  console.log(`${version}: ${affected
    ? 'affected (a plain new-session -c lands in the deleted folder)'
    : 'not affected (a plain new-session -c still works; case A cannot fail on this tmux)'}`)

  const want = folder("want it's")
  const stuck = manager.createSession({ cwd: want })
  const stuckPane = await paneCwd(stuck.tmuxSession, want)
  check(stuckPane === want, `stuck server: a new session opens in the requested folder (got ${stuckPane})`)
  check(tmux(['has-session', '-t', 'keep']).status === 0, 'stuck server: the sessions already open are still there')

  const typed = manager.createSession({ cwd: want, command: 'echo "MARK:$PWD:END"' })
  check(await screenShows(manager, typed.id, `MARK:${want}:END`), 'stuck server: the first command runs in the requested folder')

  // ── Case B: a tmux server Qalatra starts itself ──
  tmux(['kill-server']) // the isolated server only: TMUX_TMPDIR is this test's own socket folder
  await sleep(300)
  const bundle = path.join(tmp, 'bundle')
  fs.mkdirSync(bundle)
  process.chdir(bundle) // stands in for the app bundle the server process runs from
  const first = manager.createSession({ cwd: folder('first') })
  const home = fs.realpathSync(os.homedir())
  const freshCwd = serverCwd()
  check(freshCwd === home, `new server: its folder is the home folder (got ${freshCwd}, home ${home})`)
  const firstPane = await paneCwd(first.tmuxSession, first.cwd)
  check(firstPane === first.cwd, `new server: the session opens in the requested folder (got ${firstPane})`)

  process.chdir(startDir)
  fs.rmSync(bundle, { recursive: true, force: true }) // the update deletes the old bundle
  const second = manager.createSession({ cwd: folder('second') })
  const secondPane = await paneCwd(second.tmuxSession, second.cwd)
  check(secondPane === second.cwd, `new server: still the requested folder after the starting folder is deleted (got ${secondPane})`)

  // ── Case C: attaching to a terminal whose folder has since been deleted ──
  const doomed = manager.createSession({ cwd: folder('doomed') })
  await paneCwd(doomed.tmuxSession, doomed.cwd)
  fs.rmSync(doomed.cwd, { recursive: true, force: true })
  const messages = []
  const handlers = {}
  const ws = {
    readyState: 1,
    send: raw => messages.push(JSON.parse(raw)),
    close: () => { ws.readyState = 3 },
    on: (event, handler) => { handlers[event] = handler },
  }
  let attachError = null
  try { manager.attachWebSocket(ws, doomed.id, new URLSearchParams()) } catch (err) { attachError = err }
  await sleep(1500)
  const types = messages.map(m => m.type)
  check(
    !attachError && types.includes('ready') && types.includes('output') && !types.includes('exit'),
    `attach: a terminal whose folder was deleted still attaches (${attachError ? attachError.message : types.filter((t, i) => types.indexOf(t) === i).join(', ')})`,
  )
  handlers.close?.()
} finally {
  try { process.chdir(startDir) } catch {}
  manager.close()
  tmux(['kill-server'], { stdio: 'ignore' }) // TMUX_TMPDIR is still this test's own socket folder
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`test-terminal-cwd: ${failures.length} failed`)
  process.exit(1)
}
console.log('test-terminal-cwd: ok')
