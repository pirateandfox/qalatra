// "All servers" views for Chats and Questions. The phone can hold several servers but talks to
// one at a time; these helpers list every stored server, fetch from each in parallel, and tag
// each chat or question with the server it came from, so opening or answering it goes there
// (setConversationHome for chats; the shared question calls remember each question's server).

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useFocusEffect } from '@react-navigation/native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import {
  fetchAgentDirectory, getActiveInstanceId, getInstances, onInstanceConfigChange, setConversationHome,
  type AgentDirectory, type QalatraInstance,
} from '@qalatra/shared'

export type Scope = 'this' | 'all'
export type ScopeKey = 'chats' | 'questions'

const SCOPE_KEY = 'qalatra.agentScope'
let scopes: Record<ScopeKey, Scope> = { chats: 'all', questions: 'all' }
let scopesLoaded = false
const scopeListeners = new Set<() => void>()

async function loadScopes() {
  if (scopesLoaded) return
  scopesLoaded = true
  try {
    const raw = JSON.parse((await AsyncStorage.getItem(SCOPE_KEY)) ?? 'null')
    if (raw && typeof raw === 'object') {
      scopes = {
        chats: raw.chats === 'this' ? 'this' : 'all',
        questions: raw.questions === 'this' ? 'this' : 'all',
      }
      scopeListeners.forEach(l => l())
    }
  } catch { /* keep defaults */ }
}

export function getScope(key: ScopeKey): Scope {
  return scopes[key]
}

export function setScope(key: ScopeKey, scope: Scope) {
  scopes = { ...scopes, [key]: scope }
  AsyncStorage.setItem(SCOPE_KEY, JSON.stringify(scopes)).catch(() => {})
  scopeListeners.forEach(l => l())
}

function subscribeScopes(l: () => void) {
  scopeListeners.add(l)
  void loadScopes()
  return () => { scopeListeners.delete(l) }
}

/**
 * Whether this tab shows every server. Always false with a single server, where the switch is
 * hidden and "all" would only add a label to every row.
 */
export function useScope(key: ScopeKey): { scope: Scope; all: boolean; setScope: (s: Scope) => void; servers: QalatraInstance[] } {
  const scope = useSyncExternalStore(subscribeScopes, () => scopes[key])
  const servers = useServers()
  return { scope, all: scope === 'all' && servers.length > 1, setScope: s => setScope(key, s), servers }
}

let serverSnapshot: QalatraInstance[] = []
let serverSnapshotKey = ''
function readServers(): QalatraInstance[] {
  const list = getInstances()
  const key = JSON.stringify(list.map(i => [i.id, i.name, i.url]))
  if (key !== serverSnapshotKey) { serverSnapshotKey = key; serverSnapshot = list }
  return serverSnapshot
}

/** Every server stored on this phone, in the order they were added. */
export function useServers(): QalatraInstance[] {
  return useSyncExternalStore(onInstanceConfigChange, readServers)
}

export function serverById(id: string | null | undefined): QalatraInstance | null {
  return id ? getInstances().find(i => i.id === id) ?? null : null
}

/** Route a chat's calls to its server (none needed when it is the active one). */
export function rememberChatServer(conversationId: string, server: QalatraInstance | null) {
  setConversationHome(conversationId, server && server.id !== getActiveInstanceId() ? server : null)
}

export interface ServerResult<T> { server: QalatraInstance; items: T[]; error: string | null }

/** Run `fetch` on every server in parallel; a server that fails reports its error, the rest still show. */
export async function fromEveryServer<T>(
  servers: QalatraInstance[],
  fetch: (server: QalatraInstance) => Promise<T[]>,
): Promise<ServerResult<T>[]> {
  return Promise.all(servers.map(async server => {
    try { return { server, items: await fetch(server), error: null } }
    catch (e) { return { server, items: [] as T[], error: e instanceof Error ? e.message : String(e) } }
  }))
}

/** Agent directories for several servers, keyed by server id, refreshed on focus. */
export function useAgentDirectories(servers: QalatraInstance[]): Record<string, AgentDirectory> {
  const [dirs, setDirs] = useState<Record<string, AgentDirectory>>({})
  const key = servers.map(s => s.id).join(',')
  const load = useCallback(async () => {
    const results = await Promise.all(servers.map(s => fetchAgentDirectory(undefined, s).then(d => [s.id, d] as const).catch(() => null)))
    setDirs(Object.fromEntries(results.filter((r): r is readonly [string, AgentDirectory] => !!r)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  useFocusEffect(useCallback(() => { void load() }, [load]))
  useEffect(() => { void load() }, [load])
  return dirs
}
