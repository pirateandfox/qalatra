// Remote-access log: who opened a terminal or the desktop on this box, from where, and for how
// long. One JSON line per event in <dataDir>/remote-access.log (the previous file is kept as .1
// once it passes 5 MB). It records the token's id and label, never the token itself.
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

const MAX_BYTES = 5 * 1024 * 1024

function clientAddress(req) {
  const cf = req?.headers?.['cf-connecting-ip']
  if (cf) return String(cf)
  const forwarded = req?.headers?.['x-forwarded-for']
  if (forwarded) return String(forwarded).split(',')[0].trim()
  return req?.socket?.remoteAddress || null
}

export function createRemoteAccessLog(dataDir) {
  const file = path.join(dataDir, 'remote-access.log')

  const write = entry => {
    try {
      try {
        if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`)
      } catch {}
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch (err) {
      console.error('[remote-access] could not write the log:', err.message)
    }
  }

  return {
    file,

    /** Records the start of a session; call close() on the result when it ends. */
    open({ kind, user, req, target = null, detail = null }) {
      const id = crypto.randomUUID()
      const startedAt = Date.now()
      const base = {
        session: id,
        kind,
        token_id: user?.id ?? null,
        token_label: user?.label ?? null,
        ip: clientAddress(req),
        user_agent: req?.headers?.['user-agent'] ?? null,
      }
      write({ at: new Date(startedAt).toISOString(), event: 'open', ...base, target, ...(detail ? { detail } : {}) })
      let closed = false
      return {
        id,
        close(extra = {}) {
          if (closed) return
          closed = true
          write({ at: new Date().toISOString(), event: 'close', ...base, seconds: Math.round((Date.now() - startedAt) / 1000), ...extra })
        },
      }
    },

    /** The newest entries, newest first. */
    recent(limit = 200) {
      const lines = []
      for (const name of [file, `${file}.1`]) {
        try { lines.unshift(...fs.readFileSync(name, 'utf8').split('\n').filter(Boolean)) } catch {}
        if (lines.length >= limit) break
      }
      return lines.slice(-limit).reverse().map(line => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(Boolean)
    },
  }
}
