#!/usr/bin/env node
// The Desktop view's clipboard rules (ui/src/lib/desktopClipboard.ts) against a real TigerVNC
// server that sends selections (SendPrimary=1), through noVNC, over a link that can be slowed.
// It starts its own Xtigervnc on an unused display, a Chromium on that display as the app on the
// box, and a headless Chromium running noVNC with the compiled module. Made-up text only.
//
// Needs Linux with Xtigervnc, xdotool and Playwright's Chromium (QALATRA_TEST_PLAYWRIGHT can point
// at a playwright install); xclip adds the late-reader check. Anything missing: it says what and
// exits 0, so it never fails on a Mac or in CI. Run: npm run test:desktop-e2e
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = path.join(ROOT, 'scripts', 'fixtures', 'desktop-clipboard')
const NOVNC = path.join(ROOT, 'ui', 'node_modules', '@novnc', 'novnc')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const onPath = name => (process.env.PATH || '').split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, name)))

function skip(why) {
  console.log(`desktop clipboard e2e: skipped (${why})`)
  process.exit(0)
}

if (process.platform !== 'linux') skip('needs Linux')
for (const tool of ['Xtigervnc', 'xdotool']) if (!onPath(tool)) skip(`${tool} is not installed`)
if (!fs.existsSync(path.join(NOVNC, 'core', 'rfb.js'))) skip('ui dependencies are not installed (npm ci --prefix ui)')
let chromium
try {
  const require = createRequire(path.join(ROOT, 'package.json'))
  chromium = require(process.env.QALATRA_TEST_PLAYWRIGHT || 'playwright').chromium
  if (!fs.existsSync(chromium.executablePath())) throw new Error('no browser')
} catch {
  skip('Playwright with Chromium is not available; set QALATRA_TEST_PLAYWRIGHT')
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-desktop-clipboard-e2e-'))
execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'), [
  path.join(ROOT, 'ui', 'src', 'lib', 'desktopClipboard.ts'),
  '--outDir', work, '--module', 'esnext', '--target', 'es2022', '--declaration', 'false', '--noCheck',
], { stdio: 'inherit' })

const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)) })
})
function freeDisplay() {
  for (let n = 90; n < 200; n++) if (!fs.existsSync(`/tmp/.X11-unix/X${n}`) && !fs.existsSync(`/tmp/.X${n}-lock`)) return n
  throw new Error('no free X display')
}
const sandbox = process.getuid?.() === 0 ? ['--no-sandbox'] : []

/** One server, one app on it, one client. `delayMs` is added to each direction of the link. */
async function start({ delayMs = 0, extended = true, app = true } = {}) {
  const display = `:${freeDisplay()}`
  const rfbPort = await freePort()
  const vnc = spawn('Xtigervnc', [display, '-SecurityTypes', 'None', '-rfbport', String(rfbPort), '-localhost=1',
    '-AcceptCutText=1', '-SendCutText=1', '-SetPrimary=1', '-SendPrimary=1', '-geometry', '1024x768', '-depth', '24'], { stdio: 'ignore' })
  const closers = [() => vnc.kill('SIGTERM')]
  const stop = async () => { for (const close of closers.reverse()) await Promise.resolve(close()).catch(() => {}); await sleep(300) }
  try {
    for (let i = 0; i < 50 && !fs.existsSync(`/tmp/.X11-unix/X${display.slice(1)}`); i++) await sleep(100)
    await sleep(500)

    // WebSocket <-> VNC, each direction delayed, order kept.
    const bridge = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise(resolve => bridge.on('listening', resolve))
    closers.push(() => bridge.close())
    bridge.on('connection', ws => {
      const sock = net.connect(rfbPort, '127.0.0.1')
      const later = fn => (delayMs ? setTimeout(fn, delayMs) : fn())
      sock.on('data', data => later(() => ws.readyState === 1 && ws.send(data)))
      ws.on('message', data => later(() => sock.writable && sock.write(data)))
      ws.on('close', () => sock.destroy()); sock.on('close', () => ws.close())
      sock.on('error', () => {}); ws.on('error', () => {})
    })

    const roots = { '/novnc/': NOVNC, '/module/': work, '/': FIXTURES }
    const web = http.createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
      const prefix = Object.keys(roots).find(p => pathname.startsWith(p))
      const file = path.join(roots[prefix], pathname.slice(prefix.length))
      if (!file.startsWith(roots[prefix]) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8' })
      fs.createReadStream(file).pipe(res)
    })
    await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
    closers.push(() => web.close())
    const origin = `http://127.0.0.1:${web.address().port}`

    let box = null
    if (app) {
      const boxBrowser = await chromium.launch({ headless: false, env: { ...process.env, DISPLAY: display }, args: [...sandbox, '--window-position=0,0', '--window-size=1024,768'] })
      closers.push(() => boxBrowser.close())
      box = await (await boxBrowser.newContext({ viewport: null, permissions: ['clipboard-read', 'clipboard-write'] })).newPage()
      await box.goto(`${origin}/target.html`)
      await sleep(800)
    }

    const clientBrowser = await chromium.launch({ args: sandbox })
    closers.push(() => clientBrowser.close())
    const client = await clientBrowser.newPage()
    const ws = encodeURIComponent(`ws://127.0.0.1:${bridge.address().port}`)
    await client.goto(`${origin}/client.html?ws=${ws}&extended=${extended ? 1 : 0}`)
    await client.evaluate(() => window.connected)
    const settle = () => sleep(400 + 4 * delayMs)
    // The server says what its clipboard can do a little after the connection is up.
    for (let i = 0; extended && i < 50 && !(await client.evaluate(() => window.extended())); i++) await sleep(100)
    await settle()

    const xdotool = args => execFileSync('xdotool', args, { env: { ...process.env, DISPLAY: display }, timeout: 5000 })
    const position = id => box.evaluate(id => {
      const r = document.getElementById(id).getBoundingClientRect()
      return { x: Math.round(window.screenX + r.x + 60), y: Math.round(window.screenY + (window.outerHeight - window.innerHeight) + r.y + r.height / 2) }
    }, id)
    return {
      stop, settle,
      /** Without the app: select text on the box (xclip owns PRIMARY until the server stops). */
      selectOnBox: text => {
        const xclip = spawn('xclip', ['-selection', 'primary', '-i'], { env: { ...process.env, DISPLAY: display }, stdio: ['pipe', 'ignore', 'ignore'] })
        xclip.stdin.end(text)
      },
      /** Without the app: what pasting on the box would give. Empty when the server gets no answer. */
      boxClipboard: () => {
        try { return execFileSync('xclip', ['-selection', 'clipboard', '-o'], { env: { ...process.env, DISPLAY: display }, timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return '' }
      },
      extended: () => client.evaluate(() => window.extended()),
      /** A real pointer click on the box; twice selects the word, which the server then announces. */
      click: async (id, times = 1) => { const p = await position(id); xdotool(['mousemove', String(p.x), String(p.y), 'click', '--repeat', String(times), '--delay', '40', '1']) },
      value: id => box.evaluate(id => document.getElementById(id).value, id),
      setValue: (id, value) => box.evaluate(([id, value]) => { document.getElementById(id).value = value }, [id, value]),
      setMac: text => client.evaluate(text => { window.mac = text }, text),
      mac: () => client.evaluate(() => window.mac),
      paste: async () => { const action = await client.evaluate(() => window.paste()); await settle(); await sleep(400); return action },
      copyKey: () => client.evaluate(() => window.copyKey()),
      leave: () => client.evaluate(() => window.leave()),
    }
  } catch (err) {
    await stop()
    throw err
  }
}

let failed = 0
let checked = 0
function check(name, got, want) {
  checked++
  if (got === want) { console.log(`ok   ${name}`); return true }
  failed++
  console.log(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
  return false
}

async function scenario(label, options) {
  const h = await start(options)
  try {
    check(`${label}: extended clipboard ${options.extended ? 'in use' : 'not in use'}`, await h.extended(), options.extended)

    // Copy here, click into a field that has text (selecting it), paste. Four times.
    await h.setMac('COPIEDHERE')
    for (let i = 1; i <= 4; i++) {
      await h.setValue('prefilled', 'FIELDTEXT')
      await h.click('prefilled', 2); await h.settle()
      check(`${label}: selecting on the box leaves this clipboard alone #${i}`, await h.mac(), 'COPIEDHERE')
      await h.paste()
      check(`${label}: paste after selecting #${i}`, await h.value('prefilled'), 'COPIEDHERE')
    }

    // Paste straight after selecting, while the box's text is still on its way.
    await h.setMac('COPIEDFAST')
    await h.setValue('prefilled', 'FIELDTEXT'); await h.click('prefilled', 2)
    await h.paste()
    check(`${label}: paste straight after selecting`, await h.value('prefilled'), 'COPIEDFAST')

    // Paste timed so the box's selected text arrives after this text was announced and before the
    // box asks for it. noVNC forgets the announced text at that moment; the module puts it back.
    if (options.delayMs) {
      for (let i = 1; i <= 3; i++) {
        await h.setMac(`COPIEDMIDWAY${i}`)
        await h.setValue('prefilled', 'FIELDTEXT'); await h.click('prefilled', 2)
        await sleep(options.delayMs * 1.7)
        await h.paste()
        check(`${label}: paste while the box's selection is on its way #${i}`, await h.value('prefilled'), `COPIEDMIDWAY${i}`)
      }
    }

    if (options.extended) {
      await h.setValue('empty', ''); await h.click('empty'); await h.settle()
      await h.setMac('café 😀')
      await h.paste()
      check(`${label}: accent and emoji`, await h.value('empty'), 'café 😀')
    }

    // A keyboard copy on the box reaches this clipboard at once, and pastes back on the box.
    await h.click('source', 2); await h.settle()
    await h.copyKey(); await h.settle()
    check(`${label}: keyboard copy on the box reaches this clipboard`, await h.mac(), 'BOXCOPIED')
    await h.setValue('empty', ''); await h.click('empty'); await h.settle()
    await h.paste()
    check(`${label}: keyboard copy pastes on the box`, await h.value('empty'), 'BOXCOPIED')

    // A Copy button on the box: pastes on the box, and reaches this clipboard on leaving.
    await h.setMac('COPIEDEARLIER')
    await h.setValue('empty', ''); await h.click('empty'); await h.settle(); await h.paste()
    check(`${label}: new text copied here pastes`, await h.value('empty'), 'COPIEDEARLIER')
    await h.click('copybtn'); await h.settle()
    await h.setValue('empty', ''); await h.click('empty'); await h.settle()
    check(`${label}: Copy button pastes without announcing`, await h.paste(), 'pressed')
    check(`${label}: Copy button on the box pastes on the box`, await h.value('empty'), 'BUTTONCOPIED-1')
    await h.click('copybtn'); await h.settle()
    check(`${label}: Copy button text is held while in the desktop`, await h.mac(), 'COPIEDEARLIER')
    await h.leave()
    check(`${label}: Copy button text reaches this clipboard on leaving`, await h.mac(), 'BUTTONCOPIED-2')
  } finally { await h.stop() }
}

/** Nothing on the box reads the announced text until after a selection has arrived. */
async function lateReader() {
  const h = await start({ app: false })
  try {
    await h.setMac('COPIEDHERE')
    await h.paste() // announces; the Ctrl+V goes to an empty display
    h.selectOnBox('SELECTEDONBOX'); await h.settle()
    return { mac: await h.mac(), pasted: h.boxClipboard() }
  } finally { await h.stop() }
}

try {
  const only = process.argv[2]
  const scenarios = [
    ['extended, no delay', { delayMs: 0, extended: true }],
    ['extended, 150 ms each way', { delayMs: 150, extended: true }],
    ['plain, no delay', { delayMs: 0, extended: false }],
    ['plain, 150 ms each way', { delayMs: 150, extended: false }],
  ]
  for (const [label, options] of scenarios) if (!only || label.startsWith(only)) await scenario(label, options)
  if (!only || only === 'late') {
    if (!onPath('xclip')) console.log('skip late reader: xclip is not installed')
    else {
      const late = await lateReader()
      check('late reader: selecting on the box leaves this clipboard alone', late.mac, 'COPIEDHERE')
      check('late reader: the box still gets the text copied here', late.pasted, 'COPIEDHERE')
    }
  }
  console.log(`desktop clipboard e2e: ${failed ? `${failed} of ${checked} failed` : `ok (${checked} checks)`}`)
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
