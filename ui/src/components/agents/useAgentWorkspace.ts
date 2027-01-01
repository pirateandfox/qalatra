import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  fetchAgentDirectory, fetchConversations, fetchInstanceInfo, fetchQuestionCounts, fetchQuestionInbox, onInstanceConfigChange, onQuestionsChanged,
  subscribeServerEvents,
  type AgentDirectory, type Conversation, type InstanceInfo, type Question, type QuestionCounts,
} from '../../api'

// Server events that change what the Agents and Questions screens show.
const WORKSPACE_EVENTS = new Set(['question:changed', 'agent-directory:changed', 'agent-job:complete', 'conversation:changed'])

/**
 * Re-run `load` when the server reports a relevant change, and every `pollMs` as a fallback
 * (job starts are not pushed, and the event stream can drop). Returns a manual refresh.
 */
export function useLiveReload(load: () => Promise<void> | void, pollMs = 20_000): () => void {
  const ref = useRef(load)
  ref.current = load
  useEffect(() => {
    void ref.current()
    let timer: ReturnType<typeof setTimeout> | null = null
    // Coalesce bursts (an answer fires question:changed and agent-directory:changed together).
    const bump = () => {
      if (timer) return
      timer = setTimeout(() => { timer = null; void ref.current() }, 250)
    }
    let unsub = () => {}
    try {
      unsub = subscribeServerEvents(e => { if (e.type && WORKSPACE_EVENTS.has(e.type)) bump() })
    } catch { /* no event stream: polling still runs */ }
    // An answer given in this app (any server) reloads at once, without waiting on the stream.
    const unsubQuestions = onQuestionsChanged(bump)
    const poll = setInterval(() => void ref.current(), pollMs)
    return () => { unsub(); unsubQuestions(); clearInterval(poll); if (timer) clearTimeout(timer) }
  }, [pollMs])
  return useCallback(() => void ref.current(), [])
}

export function useAgentDirectory(agentPath?: string) {
  const [directory, setDirectory] = useState<AgentDirectory | null>(null)
  const [error, setError] = useState<string | null>(null)
  const refresh = useLiveReload(async () => {
    try {
      setDirectory(await fetchAgentDirectory(agentPath))
      setError(null)
    } catch (e) {
      setError(describeError(e))
    }
  })
  return { directory, error, refresh, setDirectory }
}

export function useQuestions(filters: { status?: string; agentPath?: string; decidedByToday?: string | null; audience?: 'agents' } = {}) {
  const [inbox, setInbox] = useState<{ key: string; questions: Question[]; delegates: string[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const key = JSON.stringify(filters)
  const request = useRef(0)
  const loadRef = useRef<() => Promise<void>>(async () => {})
  loadRef.current = async () => {
    const current = ++request.current
    try {
      const result = await fetchQuestionInbox({ ...filters, limit: 200 })
      if (current !== request.current) return
      setInbox({ key, ...result })
      setError(null)
    } catch (e) {
      if (current === request.current) setError(describeError(e))
    }
  }
  const refresh = useLiveReload(() => loadRef.current())
  useEffect(() => { void loadRef.current() }, [key])
  return { questions: inbox?.key === key ? inbox.questions : null, delegates: inbox?.delegates ?? [], error, refresh }
}

// One lookup per connected server, shared by every badge on screen; reset when the instance changes.
let instancePromise: Promise<InstanceInfo> | null = null
let instanceListening = false
function instanceInfo(): Promise<InstanceInfo> {
  if (!instanceListening) {
    instanceListening = true
    onInstanceConfigChange(() => { instancePromise = null })
  }
  if (!instancePromise) instancePromise = fetchInstanceInfo().catch(e => { instancePromise = null; throw e })
  return instancePromise
}

/** The server the app is talking to (name + laptop/cloud), refreshed when the instance changes. */
export function useInstanceInfo(): InstanceInfo | null {
  const [info, setInfo] = useState<InstanceInfo | null>(null)
  useEffect(() => {
    let live = true
    const load = () => instanceInfo().then(i => { if (live) setInfo(i) }).catch(() => { if (live) setInfo(null) })
    void load()
    const off = onInstanceConfigChange(() => { instancePromise = null; void load() })
    return () => { live = false; off() }
  }, [])
  return info
}

/** Sidebar badges: agents waiting on the human and open questions. Quiet on failure. */
export function useWorkspaceBadges() {
  const [counts, setCounts] = useState<QuestionCounts>({ open: 0, blocking: 0 })
  const [agentsNeedingYou, setAgentsNeedingYou] = useState(0)
  useLiveReload(async () => {
    try {
      const [c, dir] = await Promise.all([fetchQuestionCounts(), fetchAgentDirectory()])
      setCounts(c)
      setAgentsNeedingYou(dir.agents.filter(a => !a.hidden && a.state === 'needs_you').length)
    } catch { /* older server without these routes: no badges */ }
  }, 30_000)
  return { openQuestions: counts.open, agentsNeedingYou }
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const t = Date.parse(iso.includes('T') || iso.endsWith('Z') ? iso : iso.replace(' ', 'T') + 'Z')
  if (Number.isNaN(t)) return ''
  const mins = Math.max(0, Math.round((Date.now() - t) / 60_000))
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ${mins % 60}m`.replace(/ 0m$/, '')
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days}d`
}

export function minutesSince(iso: string | null | undefined): number {
  if (!iso) return 0
  const t = Date.parse(iso.includes('T') || iso.endsWith('Z') ? iso : iso.replace(' ', 'T') + 'Z')
  return Number.isNaN(t) ? 0 : Math.max(0, (Date.now() - t) / 60_000)
}

// A server from before the Agents screen answers its routes with a bare 404. Say what that means.
function describeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return /^not found$/i.test(msg.trim())
    ? 'this server is running an older Qalatra that has no Agents or Questions screens yet. Update it, or switch to an instance that has them.'
    : msg
}

/** An agent's conversations: open ones, and closed ones when `includeClosed`. */
export function useConversations(agentPath: string, includeClosed = false) {
  const [open, setOpen] = useState<Conversation[] | null>(null)
  const [closed, setClosed] = useState<Conversation[]>([])
  const [error, setError] = useState<string | null>(null)
  const refresh = useLiveReload(async () => {
    try {
      const [o, c] = await Promise.all([
        fetchConversations({ agentPath, status: 'open' }),
        includeClosed ? fetchConversations({ agentPath, status: 'closed' }) : Promise.resolve([] as Conversation[]),
      ])
      setOpen(o); setClosed(c); setError(null)
    } catch (e) {
      setError(describeError(e))
    }
  }, 10_000)
  // Refetch when the closed section is opened.
  useEffect(() => { refresh() }, [includeClosed, refresh])
  return { open, closed, error, refresh }
}

/**
 * Keep a list's order steady while it is on screen: items already shown keep their places, new
 * ones join at the end, and gone ones drop out. The first load uses the order given. For inboxes
 * that poll (questions), where re-sorting each poll moved the card being answered out from under you.
 */
export function useArrivalOrder<T>(items: T[], keyOf: (item: T) => string): T[] {
  const [order, setOrder] = useState<string[]>([])
  const byKey = useMemo(() => new Map(items.map(i => [keyOf(i), i])), [items, keyOf])
  const next = useMemo(() => {
    const kept = order.filter(k => byKey.has(k))
    const seen = new Set(kept)
    return [...kept, ...items.map(keyOf).filter(k => !seen.has(k))]
  }, [order, byKey, items, keyOf])
  useEffect(() => {
    if (next.length !== order.length || next.some((k, i) => k !== order[i])) setOrder(next)
  }, [next, order])
  return next.map(k => byKey.get(k)!)
}
