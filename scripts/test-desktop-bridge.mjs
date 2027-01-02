// The desktop bridge (server/desktop.js) against fake VNC servers: status probe, one-time tickets,
// the bridge answering the VNC password itself, a wrong password, a password-less pass-through,
// and the remote-access log. Run: npm run test:desktop
import assert from 'assert/strict'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import { WebSocket, WebSocketServer } from 'ws'
import { createDesktopBridge, listeningInProc } from '../server/desktop.js'
import { createRemoteAccessLog } from '../server/remote-access.js'
import { vncChallengeResponse, encodeVncPasswordFile, decodeVncPasswordFile } from '../server/vnc-des.js'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-desktop-'))
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }

// Known vector: vncpasswd stores "password" as dbd83cfd727a1458.
assert.equal(encodeVncPasswordFile('password').toString('hex'), 'dbd83cfd727a1458')
assert.equal(decodeVncPasswordFile(Buffer.from('dbd83cfd727a1458', 'hex')), 'password')

/** Reads exact byte counts off a socket. */
function reader(sock) {
  let buf = Buffer.alloc(0)
  const waiters = []
  const settle = () => {
    while (waiters.length && buf.length >= waiters[0].n) {
      const w = waiters.shift()
      w.resolve(buf.subarray(0, w.n))
      buf = buf.subarray(w.n)
    }
  }
  return {
    push: d => { buf = Buffer.concat([buf, d]); settle() },
    read: n => new Promise(resolve => { waiters.push({ n, resolve }); settle() }),
  }
}

// A fake RFB 3.8 server. With a password it demands VNC Authentication; once through it echoes
// upper-cased.
function fakeVnc(password) {
  return net.createServer(async sock => {
    const r = reader(sock)
    let echo = false
    sock.on('data', d => (echo ? sock.write(Buffer.from(d.toString().toUpperCase())) : r.push(d)))
    sock.on('error', () => {})
    sock.write('RFB 003.008\n')
    await r.read(12)
    if (password) {
      sock.write(Buffer.from([1, 2]))
      assert.equal((await r.read(1))[0], 2)
      const challenge = crypto.randomBytes(16)
      sock.write(challenge)
      const answer = await r.read(16)
      if (!answer.equals(vncChallengeResponse(password, challenge))) {
        sock.write(Buffer.concat([u32(1), u32(14), Buffer.from('Wrong password')]))
        sock.end()
        return
      }
    } else {
      sock.write(Buffer.from([1, 1]))
      await r.read(1)
    }
    sock.write(u32(0))
    echo = true
  })
}

const accessLog = createRemoteAccessLog(dataDir)
const desktop = createDesktopBridge({ loadSettings: () => ({}), accessLog })
const user = { id: 'tok-1', label: 'Laptop' }

// The API side: redeem the ticket, bridge the socket.
const wss = new WebSocketServer({ noServer: true, handleProtocols: p => p.values().next().value ?? false })
const api = http.createServer()
api.on('upgrade', (req, socket, head) => {
  const who = desktop.redeem(new URL(req.url, 'http://x').searchParams.get('ticket') || '')
  if (!who) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return }
  wss.handleUpgrade(req, socket, head, ws => desktop.attach(ws, { user: who, req }))
})
const apiPort = await listen(api)

/** Opens a bridged socket and plays the client side of the handshake the way noVNC would. */
async function connect() {
  const { ticket } = desktop.createTicket(user)
  const ws = new WebSocket(`ws://127.0.0.1:${apiPort}/api/desktop/socket?ticket=${ticket}`, ['binary'])
  const r = reader({})
  ws.on('message', d => r.push(Buffer.from(d)))
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject) })
  assert.equal(ws.protocol, 'binary')
  assert.equal((await r.read(12)).toString(), 'RFB 003.008\n')
  ws.send(Buffer.from('RFB 003.008\n'))
  const count = (await r.read(1))[0]
  return { ws, r, ticket, count }
}

async function expectEcho(ws, r) {
  ws.send(Buffer.from('hello'))
  assert.equal((await r.read(5)).toString(), 'HELLO')
}

// 1. Status finds the server; a closed port is unavailable. Where the kernel's socket table can be
// read (Linux) status never connects, so it has no greeting to report; elsewhere it reads it.
let vnc = fakeVnc(null)
process.env.QALATRA_DESKTOP_VNC_PORT = String(await listen(vnc))
const greetingRead = listeningInProc(Number(process.env.QALATRA_DESKTOP_VNC_PORT)) === null
assert.deepEqual([(await desktop.status()).available, (await desktop.status()).protocol], [true, greetingRead ? '3.8' : null])
const savedPort = process.env.QALATRA_DESKTOP_VNC_PORT
process.env.QALATRA_DESKTOP_VNC_PORT = '1'
assert.equal((await desktop.status()).available, false)
process.env.QALATRA_DESKTOP_VNC_PORT = savedPort

// 2. Tickets work once.
const once = desktop.createTicket(user)
assert.deepEqual(desktop.redeem(once.ticket), user)
assert.equal(desktop.redeem(once.ticket), null)

// 3. No password known: the server's own security types reach the client.
process.env.QALATRA_DESKTOP_VNC_PASSWORD_FILE = path.join(dataDir, 'none')
{
  const { ws, r, count, ticket } = await connect()
  assert.equal(count, 1)
  assert.equal((await r.read(1))[0], 1)       // None, straight from the server
  ws.send(Buffer.from([1]))
  assert.equal((await r.read(4)).readUInt32BE(0), 0)
  await expectEcho(ws, r)
  ws.close()
  // A used ticket is refused at the socket.
  const again = new WebSocket(`ws://127.0.0.1:${apiPort}/api/desktop/socket?ticket=${ticket}`)
  await new Promise(resolve => { again.on('error', resolve); again.on('unexpected-response', resolve) })
}
vnc.close()

// 4. Password-protected server, password read from a vncpasswd file: the client sees only None.
vnc = fakeVnc('s3cret!')
process.env.QALATRA_DESKTOP_VNC_PORT = String(await listen(vnc))
const passFile = path.join(dataDir, 'x11vnc.pass')
fs.writeFileSync(passFile, encodeVncPasswordFile('s3cret!'))
process.env.QALATRA_DESKTOP_VNC_PASSWORD_FILE = passFile
{
  const { ws, r, count } = await connect()
  assert.equal(count, 1)
  assert.equal((await r.read(1))[0], 1)       // offered None by the bridge
  ws.send(Buffer.from([1]))
  assert.equal((await r.read(4)).readUInt32BE(0), 0)
  await expectEcho(ws, r)
  ws.close()
}

// 5. Wrong password: the client gets the failure, with a reason.
process.env.QALATRA_DESKTOP_VNC_PASSWORD = 'nope'
{
  const { r, count } = await connect()
  assert.equal(count, 0)
  const length = (await r.read(4)).readUInt32BE(0)
  assert.match((await r.read(length)).toString(), /rejected the VNC password/)
}
delete process.env.QALATRA_DESKTOP_VNC_PASSWORD
await new Promise(resolve => setTimeout(resolve, 400))

// 6. Sessions are logged, opened and closed, with the token label, the auth path, and no ticket.
const entries = accessLog.recent()
const closes = entries.filter(e => e.event === 'close' && e.kind === 'desktop')
assert.ok(closes.length >= 3, `three desktop sessions closed (got ${closes.length})`)
assert.ok(closes.some(e => e.auth === 'bridge'), 'bridge-authenticated session logged')
assert.ok(closes.some(e => e.auth === 'client'), 'pass-through session logged')
assert.ok(entries.every(e => e.token_label === 'Laptop'))
assert.ok(!JSON.stringify(entries).includes('s3cret'), 'password never logged')

vnc.close(); api.close(); wss.close()
fs.rmSync(dataDir, { recursive: true, force: true })
// The status check reads the socket table instead of connecting: TigerVNC counts every connection
// that closes before logging in as a failed login and blocks 127.0.0.1 after five.
{
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
  const tcp = header + '   0: 0100007F:170C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1\n' +
    '   1: 0100007F:0D80 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 2 1\n'
  const files = { '/proc/net/tcp': tcp, '/proc/net/tcp6': header }
  const read = f => { if (!(f in files)) throw new Error('ENOENT'); return files[f] }
  assert.equal(listeningInProc(5900, read), true, 'a LISTEN socket on 5900 counts')
  assert.equal(listeningInProc(3456, read), false, 'an established connection is not a listener')
  assert.equal(listeningInProc(5900, () => { throw new Error('ENOENT') }), null, 'no /proc falls back to the greeting')
}

console.log('desktop bridge: all checks passed')
process.exit(0)
