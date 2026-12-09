import { useEffect, useMemo, useRef, useState } from 'react'
import {
  conversationHome, fetchAgentDirectory, fetchQuestions, onInstanceConfigChange,
  type DirectoryAgent, type Question, type QalatraInstance,
} from '../../api'
import QuestionCard from './QuestionCard'
import { serverLabel } from './AllChatsView'
import { listServers } from './servers'
import { initialsFallback, hueFallback, getNudgeHours, NUDGE_CHOICES, NUDGE_KEY } from './agentIdentity'
import { minutesSince, useArrivalOrder, useLiveReload } from './useAgentWorkspace'
import './AgentWorkspace.css'

const ALL = '__all'
const TAB_KEY = 'qalatra.allQuestions.server'
const rowKey = (r: { q: Question }) => r.q.id

interface Source { server: QalatraInstance; questions: Question[]; error: string | null }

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
 * that holds its question (fetchQuestions with a server registers that).
 */
export default function AllQuestionsView({ onOpenOnServer }: {
  /** Leave for a server's Agents screen on this chat. */
  onOpenOnServer?: (serverId: string, conversationId: string) => void
}) {
  const [servers, setServers] = useState<QalatraInstance[] | null>(null)
  const [sources, setSources] = useState<Map<string, Source>>(new Map())
  const [loaded, setLoaded] = useState(false)
  const [showAnswered, setShowAnswered] = useState(false)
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
    const results = await Promise.all(servers.map(async server => {
      try {
        return { server, questions: await fetchQuestions({ status, limit: 200 }, server), error: null }
      } catch (e) {
        return { server, questions: [] as Question[], error: e instanceof Error ? e.message : String(e) }
      }
    }))
    setSources(new Map(results.map(r => [r.server.id, r])))
    setLoaded(true)
  }, 15_000)
  useEffect(() => { refresh() }, [servers, status, refresh])

  const rows = useMemo(() => {
    const list: { q: Question; server: QalatraInstance }[] = []
    const seen = new Set<string>()
    for (const s of sources.values()) for (const q of s.questions) {
      if (seen.has(q.id)) continue
      seen.add(q.id)
      list.push({ q, server: s.server })
    }
    return list.sort((a, b) => byUrgency(a.q, b.q))
  }, [sources])

  const activeTab = tab === ALL || (servers ?? []).some(s => s.id === tab) ? tab : ALL
  const shown = rows.filter(r => activeTab === ALL || r.server.id === activeTab)
  // Open questions keep their places while you're here; a new one joins at the end.
  const allOpen = useArrivalOrder(useMemo(() => rows.filter(r => r.q.status === 'open'), [rows]), rowKey)
  const open = allOpen.filter(r => activeTab === ALL || r.server.id === activeTab)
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
        // A laptop chat's question can sit on the cloud server; the chat opens where it runs.
        onOpenConversation={onOpenOnServer && chat ? () => onOpenOnServer(conversationHome(chat)?.id ?? server.id, chat) : undefined}
      />
    )
  }

  return (
    <div className="aw-page">
      <header className="aw-page-head">
        <div>
          <h1 className="aw-h1">All questions</h1>
          <p className="aw-lede">
            {!loaded ? 'Loading…' : allOpen.length === 0 ? 'Nothing waiting on you on any server.' : `${allOpen.length} waiting`}
            {late > 0 && ` · ${late} past your ${nudge}-hour nudge`}
            {allOpen.length > 0 && ' · blocking and oldest first; new ones join at the end'}
          </p>
        </div>
        <div className="aw-head-controls">
          <label className="aw-check">
            <input type="checkbox" checked={showAnswered} onChange={e => setShowAnswered(e.target.checked)} /> Show answered
          </label>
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
              All<span className="aw-tab-count">{allOpen.length}</span>
            </button>
            {(servers ?? []).map(s => (
              <button key={s.id} type="button" role="tab" aria-selected={activeTab === s.id}
                className={`aw-tab${activeTab === s.id ? ' is-on' : ''}`} onClick={() => pickTab(s.id)}>
                {serverLabel(s)}<span className="aw-tab-count">{allOpen.filter(r => r.server.id === s.id).length}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {errors.map(s => (
        <div key={s.server.id} className="aw-error" role="alert">Could not reach {serverLabel(s.server)}: {s.error}</div>
      ))}
      {loaded && open.length === 0 && (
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
      {done.length > 0 && (
        <div className="aw-question-list">
          <h2 className="aw-h2">Answered</h2>
          {done.map(card)}
        </div>
      )}
    </div>
  )
}
