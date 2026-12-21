import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { useFocusEffect } from '@react-navigation/native'
import { fetchAgentDirectory, type AgentDirectory, type ConversationState, type DirectoryAgent, type QalatraInstance } from '@qalatra/shared'
import { colors } from '../theme'

/** "2m", "3h", "Tue", "Mar 4" — compact ages for list rows. */
export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const t = Date.parse(iso.includes('T') || iso.endsWith('Z') ? iso : iso.replace(' ', 'T') + 'Z')
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 6 * 86400) return new Date(t).toLocaleDateString(undefined, { weekday: 'short' })
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export const CHAT_STATE: Record<ConversationState, { label: string; color: string; soft: string }> = {
  needs_you: { label: 'Needs you', color: colors.warning, soft: colors.warningSoft },
  working: { label: 'Working', color: colors.accent, soft: colors.accentSoft },
  live: { label: 'Live', color: colors.success, soft: colors.successSoft },
  paused: { label: 'Paused', color: colors.muted, soft: colors.surface2 },
  ended: { label: 'Terminal ended', color: colors.muted, soft: colors.surface2 },
  closed: { label: 'Closed', color: colors.muted2, soft: colors.surface2 },
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/[\s_-]+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase()
}

export function agentFor(dir: AgentDirectory | null, path: string): DirectoryAgent | null {
  return dir?.agents.find(a => a.path === path) ?? null
}

export function agentDisplay(dir: AgentDirectory | null, path: string, fallbackName?: string | null) {
  const a = agentFor(dir, path)
  const name = a?.name ?? fallbackName ?? path.split('/').filter(Boolean).pop() ?? path
  return { name, initials: a?.initials ?? initialsOf(name), hue: a?.hue ?? colors.surface2, agent: a }
}

/** The agent directory (of `server`, else the active one), refreshed on focus. */
export function useAgentDirectory(server?: QalatraInstance | null) {
  const [directory, setDirectory] = useState<AgentDirectory | null>(null)
  const [error, setError] = useState<string | null>(null)
  const serverId = server?.id ?? null
  const load = useCallback(async () => {
    try { setDirectory(await fetchAgentDirectory(undefined, server ?? undefined)); setError(null) } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId])
  useFocusEffect(useCallback(() => { void load() }, [load]))
  return { directory, error, reload: load }
}

/** Run `fn` now and every `ms` while the screen is focused and the app is in the foreground. */
export function usePolling(fn: () => Promise<void> | void, ms: number) {
  const ref = useRef(fn)
  ref.current = fn
  useFocusEffect(useCallback(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async () => {
      if (!alive) return
      if (AppState.currentState === 'active') { try { await ref.current() } catch { /* next tick */ } }
      if (alive) timer = setTimeout(tick, ms)
    }
    void tick()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [ms]))
}

export function useNow(ms = 30000) {
  const [, set] = useState(0)
  useEffect(() => { const t = setInterval(() => set(n => n + 1), ms); return () => clearInterval(t) }, [ms])
}
