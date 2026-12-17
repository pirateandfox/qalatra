import { useEffect, useState } from 'react'
import { activeBackendKey } from '../../lib/nav'
import { fetchServerAgents, type QalatraInstance, type ServerAgent } from '../../api'

/**
 * The agents the machine behind a server offers for chats and terminals (`on` undefined: the
 * server the app is on), so Claude, Codex and OpenCode show only where they can start. Null until
 * known.
 */
export function useServerAgents(on?: QalatraInstance, enabled = true): ServerAgent[] | null {
  const [state, setState] = useState<{ key: string; value: ServerAgent[] } | null>(null)
  const key = on?.url ?? activeBackendKey()
  useEffect(() => {
    if (!enabled) return
    let live = true
    void fetchServerAgents(on).then(value => { if (live) setState({ key, value }) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the server's URL
  }, [key, enabled])
  return state && state.key === key ? state.value : null
}

/** The name shown for a chat's runtime. */
export function runtimeLabel(runtime?: string | null): string {
  return runtime === 'codex' ? 'Codex' : runtime === 'opencode' ? 'OpenCode' : 'Claude'
}

export function profileLabel(id: string) {
  return id === '.claude' ? 'Default (.claude)' : id.replace(/^\.claude-/, '')
}
