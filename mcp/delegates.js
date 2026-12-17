import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

// Only the MCP client holds a secret. The box has its SHA-256 digest and the identity it proves.
// Never put a raw header or the configuration into a tool result, a log or a session.
export function delegateVerifier(config = process.env.QALATRA_DELEGATES) {
  if (!config) return () => null
  const entries = []
  const seen = new Set()
  const validName = s => typeof s === 'string' && s === s.trim() && /^[\p{L}\p{N} ._'-]{1,80}$/u.test(s)
  try {
    for (const { name, principal, sha256, agent_paths = [] } of JSON.parse(config)) {
      if (!validName(name) || !validName(principal) || typeof sha256 !== 'string' || !/^[\da-f]{64}$/i.test(sha256)
        || seen.has(sha256.toLowerCase()) || !Array.isArray(agent_paths) || !agent_paths.every(p => typeof p === 'string' && path.isAbsolute(p))) {
        throw new Error('Invalid delegate')
      }
      seen.add(sha256.toLowerCase())
      entries.push({
        hash: Buffer.from(sha256, 'hex'),
        identity: { name, principal, token_id: sha256.toLowerCase().slice(0, 16), agent_paths: agent_paths.map(p => path.resolve(p)) },
      })
    }
  } catch {
    console.error('[mcp-http] Invalid QALATRA_DELEGATES. Delegate answers disabled.')
    return () => null
  }
  return key => {
    if (typeof key !== 'string' || !key || /[\s,]/.test(key)) return null
    const digest = createHash('sha256').update(key).digest()
    return entries.find(entry => timingSafeEqual(entry.hash, digest))?.identity ?? null
  }
}
