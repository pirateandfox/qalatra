import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

// Only the MCP client holds a secret. The box has its SHA-256 digest and the identity it proves.
// Never put a raw header or the configuration into a tool result, a log or a session.
/**
 * The names of the delegates this box is configured with: who a card can be addressed to. Names
 * only, never digests. An invalid configuration yields none, exactly as it disables delegation.
 */
export function delegateNames(config = process.env.QALATRA_DELEGATES) {
  return delegateVerifier(config).names
}

/**
 * The agent folders configured for the delegate of this name (case ignored): where that delegate
 * itself runs. Paths only, never digests. None when the name or the configuration is unknown.
 */
export function delegateFolders(name, config = process.env.QALATRA_DELEGATES) {
  const wanted = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (!wanted || !delegateNames(config).some(n => n.toLowerCase() === wanted)) return []
  return JSON.parse(config)
    .filter(entry => entry.name.toLowerCase() === wanted)
    .flatMap(entry => (entry.agent_paths ?? []).map(p => path.resolve(p)))
}

export function delegateVerifier(config = process.env.QALATRA_DELEGATES) {
  const none = Object.assign(() => null, { names: [] })
  if (!config) return none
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
    return none
  }
  const verify = key => {
    if (typeof key !== 'string' || !key || /[\s,]/.test(key)) return null
    const digest = createHash('sha256').update(key).digest()
    return entries.find(entry => timingSafeEqual(entry.hash, digest))?.identity ?? null
  }
  return Object.assign(verify, { names: [...new Set(entries.map(entry => entry.identity.name))] })
}
