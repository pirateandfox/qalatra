import { useEffect, useState } from 'react'
import {
  canRunLocally, checkFolders, getActiveInstance, getInstances, localServerInstance, onInstanceConfigChange,
  type DirectoryAgent, type QalatraInstance,
} from '../../api'

/**
 * A remote server's agents that also have a folder on this computer. The server's instance entry
 * names the folder here that mirrors its agents folder (Settings → Instances → Local copy); an
 * agent's copy is that folder plus the agent's path relative to the server's scan root, and only
 * copies that exist count. Chats on a copy run on this computer's own Qalatra Server.
 */
export interface LocalCopies {
  /** This computer's server, which runs chats on the copies. */
  instance: QalatraInstance
  /** Remote agent path → its folder on this computer. */
  byRemote: Map<string, string>
  /** Folder on this computer → the remote agent path. */
  byLocal: Map<string, string>
  /** The server's local command (Settings → Instances → Local copies), if set. */
  command?: string
}

const CHUNK = 1000 // the server's per-request limit

function joinPath(folder: string, rel: string) {
  return `${folder.replace(/[\\/]+$/, '')}/${rel.replace(/^[\\/]+/, '')}`
}

/** Which of a server's agents have a copy under `folder` on this computer. */
export async function resolveLocalCopies(agents: DirectoryAgent[], folder: string, command?: string): Promise<LocalCopies | null> {
  const local = await localServerInstance()
  if (!local) return null
  const candidates = new Map<string, string>() // folder here → remote agent path
  for (const a of agents) if (a.relative_path) candidates.set(joinPath(folder, a.relative_path), a.path)
  const paths = [...candidates.keys()]
  const byRemote = new Map<string, string>()
  const byLocal = new Map<string, string>()
  for (let i = 0; i < paths.length; i += CHUNK) {
    const found = await checkFolders(local, paths.slice(i, i + CHUNK))
    for (const [given, resolved] of found) {
      const remote = candidates.get(given)
      if (!remote) continue
      byRemote.set(remote, resolved)
      byLocal.set(resolved, remote)
    }
  }
  return { instance: local, byRemote, byLocal, command: command?.trim() || undefined }
}

/**
 * Null when the server (the one in use, unless given) has no local copy set, or this app can't
 * run a server here.
 */
export function useLocalCopies(agents: DirectoryAgent[] | null, server?: QalatraInstance | null): LocalCopies | null {
  return useLocalCopiesState(agents, server).copies
}

/** As useLocalCopies, plus `ready`: false until the copies are known (none counts as known). */
export function useLocalCopiesState(agents: DirectoryAgent[] | null, server?: QalatraInstance | null): { copies: LocalCopies | null; ready: boolean } {
  const [copies, setCopies] = useState<LocalCopies | null>(null)
  const [ready, setReady] = useState(false)
  const [configTick, setConfigTick] = useState(0)
  useEffect(() => onInstanceConfigChange(() => setConfigTick(t => t + 1)), [])

  const key = agents ? agents.map(a => `${a.path}\t${a.relative_path ?? ''}`).join('\n') : null
  useEffect(() => {
    let live = true
    // An instance entry is re-read so a changed local copy applies at once.
    const entry = server ? getInstances().find(i => i.id === server.id) ?? server : getActiveInstance()
    const folder = entry?.localFolder?.trim()
    if (!folder || !canRunLocally()) { setCopies(null); setReady(true); return }
    if (!agents) { setReady(false); return }
    resolveLocalCopies(agents, folder, entry?.localCommand)
      .then(c => { if (live) { setCopies(c); setReady(true) } })
      .catch(() => { if (live) { setCopies(null); setReady(true) } })
    return () => { live = false }
    // `key` stands for `agents`: refetch when the list's paths change, not on every poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, configTick, server?.id])

  return { copies, ready }
}
