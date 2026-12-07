import { activeBackendKey } from '../../lib/nav'

/**
 * Chats and terminals started on this computer from a server's Chats screen ("Run on: This
 * computer" in another folder). They live on this computer's own server, which that screen does
 * not otherwise list, so each is remembered with the server it was started from: that server's
 * Chats shows it, and All chats shows all of them. Terminals are stored as `t:<id>`.
 */
const KEY = 'qalatra.laptopStarted'

function load(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {}
  } catch {
    return {}
  }
}

export function rememberLaptopItem(id: string, backend: string = activeBackendKey()): void {
  try { localStorage.setItem(KEY, JSON.stringify({ ...load(), [id]: backend })) } catch { /* non-fatal */ }
}

/** Ids started from `backend`, or from any server when it is omitted. */
export function laptopItems(backend?: string): Set<string> {
  return new Set(Object.entries(load()).filter(([, b]) => backend === undefined || b === backend).map(([id]) => id))
}

export const laptopTerminalKey = (id: string) => `t:${id}`
