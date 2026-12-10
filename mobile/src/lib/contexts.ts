import { useEffect, useState } from 'react'
import { fetchContexts, getActiveInstanceId, type Context } from '@qalatra/shared'
import { contextColor } from '../theme'

// Context colours come from the server's contexts table, loaded once per backend and shared by
// every row, so a list of 50 tasks costs one request.
let cache: { backend: string | null; byId: Map<string, Context> } | null = null
let inflight: Promise<void> | null = null
const listeners = new Set<() => void>()

function backend(): string | null {
  try { return getActiveInstanceId() } catch { return null }
}

function load(): void {
  if (inflight || (cache && cache.backend === backend())) return
  const b = backend()
  inflight = fetchContexts()
    .then(list => { cache = { backend: b, byId: new Map(list.map(c => [c.slug, c])) } })
    .catch(() => { cache = { backend: b, byId: new Map() } })
    .finally(() => { inflight = null; listeners.forEach(l => l()) })
}

export function useContexts(): Map<string, Context> {
  const [, bump] = useState(0)
  useEffect(() => {
    const l = () => bump(n => n + 1)
    listeners.add(l)
    load()
    return () => { listeners.delete(l) }
  }, [])
  return cache && cache.backend === backend() ? cache.byId : new Map()
}

export function ctxColor(map: Map<string, Context>, slug: string | null | undefined): string {
  if (!slug) return contextColor(null)
  return map.get(slug)?.color || contextColor(slug)
}

export function ctxLabel(map: Map<string, Context>, slug: string | null | undefined): string | null {
  if (!slug) return null
  return map.get(slug)?.label || slug
}
