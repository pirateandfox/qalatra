// The box's desktop, in the app: a WebSocket ↔ VNC bridge on the API server, so the desktop opens
// with the same token as everything else, with no second login.
//
// The VNC server (x11vnc today, any RFB server) listens on loopback only; nothing new is exposed.
// The client asks for a one-time ticket over the authenticated API (POST /api/desktop/session),
// then opens /api/desktop/socket?ticket=… within a minute. A ticket works once, so the long-lived
// token never goes in a URL. Every session is written to the remote-access log (remote-access.js).
//
// The VNC password stays on the box. When the server asks for VNC Authentication and the bridge can
// read the password (vncPassword below), the bridge answers the challenge itself and offers the
// client "no authentication", then splices the two sockets. Without a password it is a plain pipe
// and the client is asked for one.
import crypto from 'crypto'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { vncChallengeResponse, decodeVncPasswordFile } from './vnc-des.js'

const VNC_HOST = '127.0.0.1'
const TICKET_TTL_MS = 60_000
// Past this much unsent data to a slow client, stop reading VNC until it drains.
const WS_HIGH_WATER = 4 * 1024 * 1024

function configuredPort(loadSettings) {
  const fromEnv = parseInt(process.env.QALATRA_DESKTOP_VNC_PORT || '', 10)
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv
  try {
    const fromSettings = Number(loadSettings()?.desktopVncPort)
    if (Number.isInteger(fromSettings) && fromSettings > 0) return fromSettings
  } catch {}
  return null
}

function vncPort(loadSettings) {
  return configuredPort(loadSettings) ?? 5900
}

/** The desktop is for remote Linux boxes. On a Mac or PC the server is usually the computer you're
 *  sitting at, and macOS Screen Sharing also listens on 5900, so the Desktop item would show your
 *  own screen. Another platform gets it only with a port set explicitly. */
function desktopAllowed(loadSettings) {
  return process.platform === 'linux' || configuredPort(loadSettings) !== null
}

const DEFAULT_PASSWORD_FILES = ['/etc/x11vnc.pass', path.join(os.homedir(), '.vnc', 'passwd'), path.join(os.homedir(), '.config', 'tigervnc', 'passwd')]

/** The VNC password: QALATRA_DESKTOP_VNC_PASSWORD, else a vncpasswd-format file
 *  (QALATRA_DESKTOP_VNC_PASSWORD_FILE, settings.desktopVncPasswordFile, then the usual places). */
export function vncPassword(loadSettings) {
  if (process.env.QALATRA_DESKTOP_VNC_PASSWORD) return process.env.QALATRA_DESKTOP_VNC_PASSWORD
  let configured = null
  try { configured = loadSettings()?.desktopVncPasswordFile || null } catch {}
  const files = [process.env.QALATRA_DESKTOP_VNC_PASSWORD_FILE, configured, ...DEFAULT_PASSWORD_FILES].filter(Boolean)
  for (const file of files) {
    try { return decodeVncPasswordFile(fs.readFileSync(file)) } catch {}
  }
  return null
}

/** Reads exact byte counts from a stream of chunks. */
function byteReader() {
  let buffered = Buffer.alloc(0)
  let waiting = null
  let failed = null
  const settle = () => {
    if (!waiting) return
    if (failed) { const w = waiting; waiting = null; w.reject(failed); return }
    if (buffered.length >= waiting.n) {
      const w = waiting
      waiting = null
      const out = buffered.subarray(0, w.n)
      buffered = buffered.subarray(w.n)
      w.resolve(out)
    }
  }
  return {
    push(chunk) { buffered = Buffer.concat([buffered, chunk]); settle() },
    fail(err) { failed = err; settle() },
    read(n) { return new Promise((resolve, reject) => { waiting = { n, resolve, reject }; settle() }) },
    /** Whatever arrived past the handshake, handed to the pipe. */
    drain() { const out = buffered; buffered = Buffer.alloc(0); return out },
  }
}

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const failureMessage = reason => Buffer.concat([Buffer.from([0]), u32(Buffer.byteLength(reason)), Buffer.from(reason)])

/**
 * RFB 3.8 handshake with the server on the client's behalf. Resolves 'spliced' when the bridge has
 * authenticated and the client was offered None, 'passthrough' when the bridge has forwarded the
 * server's security types for the client to handle itself.
 */
async function negotiate({ server, client, sendServer, sendClient, password }) {
  const version = (await server.read(12)).toString('latin1')
  if (!/^RFB 003\.00[89]\n$/.test(version) || !password) {
    sendClient(Buffer.from(version, 'latin1'))
    return 'passthrough'
  }
  sendClient(Buffer.from('RFB 003.008\n'))
  await client.read(12)
  sendServer(Buffer.from('RFB 003.008\n'))

  const count = (await server.read(1))[0]
  if (count === 0) {
    const length = (await server.read(4)).readUInt32BE(0)
    const reason = (await server.read(length)).toString('utf8')
    sendClient(failureMessage(reason))
    throw new Error(`desktop refused: ${reason}`)
  }
  const types = [...(await server.read(count))]
  if (types.includes(2)) {
    sendServer(Buffer.from([2]))
    sendServer(vncChallengeResponse(password, await server.read(16)))
  } else if (types.includes(1)) {
    sendServer(Buffer.from([1]))
  } else {
    sendClient(Buffer.concat([Buffer.from([count]), Buffer.from(types)]))
    return 'passthrough'
  }
  const result = (await server.read(4)).readUInt32BE(0)
  if (result !== 0) {
    let reason = 'The desktop rejected the VNC password Qalatra has for it.'
    try {
      const length = (await server.read(4)).readUInt32BE(0)
      if (length < 4096) reason = `${reason} (${(await server.read(length)).toString('utf8')})`
    } catch {}
    sendClient(failureMessage(reason))
    throw new Error('vnc password rejected')
  }

  sendClient(Buffer.from([1, 1]))     // one security type: None
  await client.read(1)                // the client's pick
  sendClient(u32(0))                  // SecurityResult OK
  return 'spliced'
}

/**
 * Is anything listening on the VNC port? Read from the kernel's socket table, never by connecting:
 * TigerVNC counts a connection that closes before logging in as a failed login, and after five it
 * blocks 127.0.0.1 — the address every viewer and this bridge come from — so a status check that
 * connected locked the box's desktop after a few days of the app asking. null when /proc isn't
 * there (not Linux); the caller falls back to reading the greeting.
 */
export function listeningInProc(port, read = file => fs.readFileSync(file, 'utf8')) {
  let seen = false
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text
    try { text = read(file) } catch { continue }
    seen = true
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 4 || cols[3] !== '0A') continue // 0A = LISTEN
      const local = cols[1] ?? ''
      if (parseInt(local.slice(local.lastIndexOf(':') + 1), 16) === port) return true
    }
  }
  return seen ? false : null
}

async function probe(port) {
  const listening = listeningInProc(port)
  if (listening === true) return { available: true, protocol: null }
  if (listening === false) return { available: false, error: 'No desktop is running on this box' }
  return probeGreeting(port)
}

/** Connects and reads the RFB greeting ("RFB 003.008\n"). Only where /proc is missing: on a
 *  TigerVNC server each call counts as a failed login. */
function probeGreeting(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: VNC_HOST, port })
    let banner = ''
    const done = result => { socket.destroy(); resolve(result) }
    socket.setTimeout(1500, () => done({ available: false, error: 'Timed out' }))
    socket.on('data', chunk => {
      banner += chunk.toString('latin1')
      if (banner.length >= 12) {
        const match = banner.match(/^RFB (\d{3})\.(\d{3})\n/)
        done(match ? { available: true, protocol: `${Number(match[1])}.${Number(match[2])}` } : { available: false, error: 'Not a VNC server' })
      }
    })
    socket.on('error', err => done({ available: false, error: err.code === 'ECONNREFUSED' ? 'No desktop is running on this box' : err.message }))
  })
}

export function createDesktopBridge({ loadSettings, accessLog }) {
  const tickets = new Map()

  const sweep = () => {
    const now = Date.now()
    for (const [ticket, entry] of tickets) if (entry.expiresAt <= now) tickets.delete(ticket)
  }

  return {
    async status() {
      if (!desktopAllowed(loadSettings)) return { available: false, error: 'The desktop is for remote Linux boxes', target: null }
      const port = vncPort(loadSettings)
      return { ...(await probe(port)), target: `${VNC_HOST}:${port}` }
    },

    createTicket(user) {
      sweep()
      const ticket = crypto.randomBytes(24).toString('base64url')
      const expiresAt = Date.now() + TICKET_TTL_MS
      tickets.set(ticket, { expiresAt, user })
      return { ticket, expiresAt: new Date(expiresAt).toISOString() }
    },

    /** Takes a ticket once. Returns the user it was issued to, or null. */
    redeem(ticket) {
      sweep()
      const entry = tickets.get(ticket)
      if (!entry) return null
      tickets.delete(ticket)
      return entry.user
    },

    /** Bridges an accepted WebSocket to the VNC server until either side closes. */
    attach(ws, { user, req }) {
      if (!desktopAllowed(loadSettings)) { ws.close(); return }
      const port = vncPort(loadSettings)
      const tcp = net.connect({ host: VNC_HOST, port })
      tcp.setNoDelay(true)
      const session = accessLog.open({ kind: 'desktop', user, req, target: `${VNC_HOST}:${port}` })
      let bytesIn = 0
      let bytesOut = 0
      let closed = false
      let resumeTimer = null
      let auth = null
      // During the handshake both sides feed readers; afterwards bytes go straight through.
      let piping = false
      const server = byteReader()
      const client = byteReader()

      const close = reason => {
        if (closed) return
        closed = true
        clearInterval(resumeTimer)
        server.fail(new Error(reason))
        client.fail(new Error(reason))
        tcp.destroy()
        try { ws.close() } catch {}
        session.close({ reason, auth, bytes_to_client: bytesOut, bytes_from_client: bytesIn })
      }

      const sendClient = chunk => {
        if (closed || !chunk.length) return
        bytesOut += chunk.length
        ws.send(chunk, { binary: true }, err => { if (err) close('client send failed') })
        if (ws.bufferedAmount > WS_HIGH_WATER && !resumeTimer) {
          tcp.pause()
          resumeTimer = setInterval(() => {
            if (ws.bufferedAmount < WS_HIGH_WATER / 4) {
              clearInterval(resumeTimer)
              resumeTimer = null
              tcp.resume()
            }
          }, 25)
        }
      }
      const sendServer = chunk => {
        if (closed || !chunk.length) return
        if (!tcp.write(chunk)) {
          ws.pause()
          tcp.once('drain', () => ws.resume())
        }
      }

      tcp.on('data', chunk => (piping ? sendClient(chunk) : server.push(chunk)))
      ws.on('message', data => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
        bytesIn += buffer.length
        if (piping) sendServer(buffer)
        else client.push(buffer)
      })
      tcp.on('error', err => close(err.code === 'ECONNREFUSED' ? 'no desktop running' : `vnc error: ${err.message}`))
      tcp.on('close', () => close('desktop closed'))
      ws.on('close', () => close('client closed'))
      ws.on('error', () => close('client error'))

      const timeout = setTimeout(() => close('handshake timed out'), 15_000)
      negotiate({ server, client, sendServer, sendClient, password: vncPassword(loadSettings) })
        .then(mode => {
          clearTimeout(timeout)
          if (closed) return
          auth = mode === 'spliced' ? 'bridge' : 'client'
          piping = true
          sendClient(server.drain())
          sendServer(client.drain())
        })
        .catch(err => {
          clearTimeout(timeout)
          // Let a failure message reach the client before the socket goes.
          setTimeout(() => close(err.message), 250)
        })
    },
  }
}
