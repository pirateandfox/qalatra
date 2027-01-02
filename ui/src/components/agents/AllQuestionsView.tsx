import { useEffect, useMemo, useRef, useState } from 'react'
import {
  conversationHome, fetchAgentDirectory, fetchQuestionInbox, onInstanceConfigChange,
  type DirectoryAgent, type Question, type QalatraInstance,
} from '../../api'
import QuestionCard from './QuestionCard'
import QuestionFilters from './QuestionFilters'
import WithAgentsSection from './WithAgentsSection'
import { serverLabel } from './AllChatsView'
import { listServers } from './servers'
import { initialsFallback, hueFallback, getNudgeHours, NUDGE_CHOICES, NUDGE_KEY } from './agentIdentity'
import { minutesSince, useArrivalOrder, useLiveReload } from './useAgentWorkspace'
import './AgentWorkspace.css'

const ALL = '__all'
const TAB_KEY = 'qalatra.allQuestions.server'
const rowKey = (r: { q: Question }) => r.q.id

/** `withAgents`: cards addressed to another agent, kept out of the inbox and every count. */
interface Source { server: QalatraInstance; questions: Question[]; withAgents: Question[]; delegates: string[]; error: string | null }

// Servers write SQLite's 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO; compare instants, not strings.
const time = (at: string | null | undefined) => Date.parse(String(at ?? '').replace(' ', 'T') + (/[Z+]|T.*-/.test(String(at ?? '')) ? '' : 'Z')) || 0

/** Open first, then blocking, then oldest; answered ones newest first (as one server sorts them). */
function byUrgency(a: Question, b: Question) {
  const openA = a.status === 'open' ? 0 : 1, openB = b.status === 'open' ? 0 : 1
  if (openA !== openB) return openA - openB
  if (openA === 0) {
    if (a.blocking !== b.blocking) return a.blocking ? -1 : 1
    return time(a.created_at) - time(b.created_at)
  }
  return time(b.updated_at ?? b.created_at) - time(a.updated_at ?? a.created_at)
}

/**
 * All questions: every connected server's questions in one inbox. Each card answers on the server
 * that holds its question (fetchQuestionInbox with a server registers that).
 */
export default function AllQuestionsView({ onOpenOnServer, onOpenTaskOnServer }: {
  /** Leave for a server's Agents screen on this chat. */
  onOpenOnServer?: (serverId: string, conversationId: string) => void
  /** Leave for a server and open this task there: a failed-job card's "Open the task". */
  onOpenTaskOnServer?: (serverId: string, taskId: string) => void
}) {
  const [servers, setServers] = useState<QalatraInstance[] | null>(null)
  const [sources, setSources] = useState<Map<string, Source>>(new Map())
  const [loaded, setLoaded] = useState(false)
  const [showAnswered, setShowAnswered] = useState(false)
  const [delegate, setDelegate] = useState<string | null>(null)
  const [loadedDelegate, setLoadedDelegate] = useState<string | null>(null)
  const request = useRef(0)
  const [nudge, setNudge] = useState(getNudgeHours)
  const [tab, setTab] = useState<string>(() => { try { return localStorage.getItem(TAB_KEY) ?? ALL } catch { return ALL } })

  useEffect(() => {
    const load = () => { void listServers().then(setServers) }
    load()
    return onInstanceConfigChange(load)
  }, [])

  const [directories, setDirectories] = useState<Map<string, Map<string, DirectoryAgent>>>(new Map())
  useEffect(() => {
    if (!servers) return
    let live = true
    for (const server of servers) {
      fetchAgentDirectory(undefined, server)
        .then(d => { if (live) setDirectories(prev => new Map(prev).set(server.id, new Map(d.agents.map(a => [a.path, a])))) })
        .catch(() => { /* the list reports the server as unreachable */ })
    }
    return () => { live = false }
  }, [servers])

  const status = showAnswered ? 'open,answered' : 'open'
  const refresh = useLiveReload(async () => {
    if (!servers) return
    const current = ++request.current
    const results = await Promise.all(servers.map(async server => {
      try {
        const [inbox, others] = await Promise.all([
          fetchQuestionInbox({ status, limit: 200, decidedByToday: delegate }, server),
          delegate ? null : fetchQuestionInbox({ status, limit: 200, audience: 'agents' }, server).catch(() => null),
        ])
        return { server, ...inbox, withAgents: others?.questions ?? [], error: null }
      } catch (e) {
        return { server, questions: [] as Question[], withAgents: [] as Question[], delegates: [], error: e instanceof Error ? e.message : String(e) }
      }
    }))
    if (current !== request.current) return
    setSources(new Map(results.map(r => [r.server.id, r])))
    setLoadedDelegate(delegate)
    setLoaded(true)
  }, 15_000)
  useEffect(() => { refresh() }, [servers, status, delegate, refresh])

  const ready = loaded && loadedDelegate === delegate
  const rows = useMemo(() => {
    const list: { q: Question; server: QalatraInstance }[] = []
    if (!ready) return list
    const seen = new Set<string>()
    for (const s of sources.values()) for (const q of s.questions) {
      if (seen.has(q.id)) continue
      seen.add(q.id)
      list.push({ q, server: s.server })
    }
    const decisionTime = (q: Question) => time(q.answer_history?.[0]?.answered_at ?? q.answered_at)
    return list.sort((a, b) => delegate ? decisionTime(b.q) - decisionTime(a.q) : byUrgency(a.q, b.q))
  }, [sources, ready, delegate])

  const activeTab = tab === ALL || (servers ?? []).some(s => s.id === tab) ? tab : ALL
  const shown = rows.filter(r => activeTab === ALL || r.server.id === activeTab)
  const withAgents = useMemo(() => {
    const list: { q: Question; server: QalatraInstance }[] = []
    if (!ready || delegate) return list
    const seen = new Set<string>()
    for (const s of sources.values()) for (const q of s.withAgents) {
      if (seen.has(q.id) || (activeTab !== ALL && s.server.id !== activeTab)) continue
      seen.add(q.id)
      list.push({ q, server: s.server })
    }
    return list.sort((a, b) => byUrgency(a.q, b.q))
  }, [sources, ready, delegate, activeTab])
  // Open questions keep their places while you're here; a new one joins at the end.
  const allOpen = useArrivalOrder(useMemo(() => rows.filter(r => r.q.status === 'open'), [rows]), rowKey)
  const counted = delegate ? rows : allOpen
  const open = delegate ? [] : allOpen.filter(r => activeTab === ALL || r.server.id === activeTab)
  const done = shown.filter(r => r.q.status !== 'open')
  const late = allOpen.filter(r => minutesSince(r.q.created_at) >= nudge * 60).length
  const errors = [...sources.values()].filter(s => s.error)

  // One question at a time. Answering one shows the next in its place; arrows (and ←/→) move.
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [lastIndex, setLastIndex] = useState(0)
  const found = open.findIndex(r => rowKey(r) === currentId)
  const index = open.length === 0 ? -1 : found >= 0 ? found : Math.min(lastIndex, open.length - 1)
  const current = index >= 0 ? open[index] : null
  useEffect(() => {
    if (!current) return
    if (rowKey(current) !== currentId) setCurrentId(rowKey(current))
    if (index !== lastIndex) setLastIndex(index)
  }, [current, currentId, index, lastIndex])
  const step = (by: number) => {
    const next = open[index + by]
    if (next) { setCurrentId(rowKey(next)); setLastIndex(index + by) }
  }
  const stepRef = useRef(step)
  useEffect(() => { stepRef.current = step })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return
      e.preventDefault()
      stepRef.current(e.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function pickTab(t: string) { setTab(t); try { localStorage.setItem(TAB_KEY, t) } catch { /* non-fatal */ } }
  function pickNudge(h: number) { setNudge(h); localStorage.setItem(NUDGE_KEY, String(h)) }

  const card = ({ q, server }: { q: Question; server: QalatraInstance }) => {
    const a = directories.get(server.id)?.get(q.agent_path)
    const name = a?.name ?? q.agent_name ?? q.agent_path.split('/').filter(Boolean).pop() ?? 'Agent'
    const chat = q.conversation_id
    return (
      <QuestionCard
        key={q.id}
        question={q}
        agentName={name}
        initials={a?.initials ?? initialsFallback(name)}
        hue={a?.hue ?? hueFallback(q.agent_path)}
        nudgeHours={nudge}
        server={serverLabel(server)}
        onChanged={refresh}
        onSelectTask={onOpenTaskOnServer ? taskId => onOpenTaskOnServer(server.id, taskId) : undefined}
        onOverruled={reopened => {
          if (delegate) return
          setSources(prev => {
            const src = prev.get(server.id)
            if (!src) return prev
            return new Map(prev).set(server.id, { ...src, questions: src.questions.map(item => item.id === reopened.id ? reopened : item) })
          })
          setCurrentId(reopened.id)
        }}
        // A laptop chat's question can sit on the cloud server; the chat opens where it runs.
        onOpenConversation={onOpenOnServer && chat ? () => onOpenOnServer(conversationHome(chat)?.id ?? server.id, chat) : undefined}
        // The discussion chat is created on the server that holds the card.
        onOpenDiscussion={onOpenOnServer ? c => onOpenOnServer(server.id, c.id) : undefined}
      />
    )
  }

  return (
    <div className="aw-page">
      <header className="aw-page-head">
        <div>
          <h1 className="aw-h1">All questions</h1>
          {delegate ? <p className="aw-lede">{ready ? `${shown.length} decision${shown.length === 1 ? '' : 's'} today` : 'Loading…'}</p> : <p className="aw-lede">
            {!ready ? 'Loading…' : allOpen.length === 0 ? 'Nothing waiting on you on any server.' : `${allOpen.length} waiting`}
            {late > 0 && ` · ${late} past your ${nudge}-hour nudge`}
            {allOpen.length > 0 && ' · blocking and oldest first; new ones join at the end'}
          </p>}
        </div>
        <div className="aw-head-controls">
          <QuestionFilters delegates={[...sources.values()].flatMap(s => s.delegates)} selected={delegate} onSelect={setDelegate}
            showAnswered={showAnswered} onShowAnswered={setShowAnswered} />
          <label className="aw-inline-field">
            Nudge me after
            <select className="aw-input" value={nudge} onChange={e => pickNudge(Number(e.target.value))}>
              {NUDGE_CHOICES.map(h => <option key={h} value={h}>{h === 24 ? '1 day' : `${h} hour${h === 1 ? '' : 's'}`}</option>)}
            </select>
          </label>
        </div>
      </header>

      {(servers?.length ?? 0) > 1 && (
        <div className="aw-tabrow">
          <div className="aw-tabs" role="tablist" aria-label="Servers">
            <button type="button" role="tab" aria-selected={activeTab === ALL}
              className={`aw-tab${activeTab === ALL ? ' is-on' : ''}`} onClick={() => pickTab(ALL)}>
              All<span className="aw-tab-count">{counted.length}</span>
            </button>
            {(servers ?? []).map(s => (
              <button key={s.id} type="button" role="tab" aria-selected={activeTab === s.id}
                className={`aw-tab${activeTab === s.id ? ' is-on' : ''}`} onClick={() => pickTab(s.id)}>
                {serverLabel(s)}<span className="aw-tab-count">{counted.filter(r => r.server.id === s.id).length}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {errors.map(s => (
        <div key={s.server.id} className="aw-error" role="alert">Could not reach {serverLabel(s.server)}: {s.error}</div>
      ))}
      {ready && delegate && !shown.length && <div className="aw-empty">No decisions by {delegate} here today.</div>}
      {ready && !delegate && open.length === 0 && (
        <div className="aw-empty">
          {allOpen.length > 0 ? 'Nothing waiting on this server. Other servers have questions.' : 'No questions right now. When an agent on any server asks you something, it lands here.'}
        </div>
      )}
      {current && (
        <div className="aw-question-focus">
          {/* An arrow shows only when there is a question that way. */}
          {index > 0 && (
            <button type="button" className="aw-focus-arrow is-prev" onClick={() => step(-1)}
              aria-label="Previous question" title="Previous question (←)">‹</button>
          )}
          <div className="aw-question-focus-card">{card(current)}</div>
          {index < open.length - 1 && (
            <button type="button" className="aw-focus-arrow is-next" onClick={() => step(1)}
              aria-label="Next question" title="Next question (→)">›</button>
          )}
        </div>
      )}
      {delegate && <div className="aw-question-list">{shown.map(card)}</div>}
      {!delegate && done.length > 0 && (
        <div className="aw-question-list">
          <h2 className="aw-h2">Answered</h2>
          {done.map(card)}
        </div>
      )}
      <WithAgentsSection items={withAgents} questionOf={r => r.q} card={card} layout="list" />
    </div>
  )
}
