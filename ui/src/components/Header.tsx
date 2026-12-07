import { useEffect, useState } from 'react'
import { fetchQuestionCounts } from '../api'
import { listServers } from './agents/servers'
import { offsetDate, today as todayStr } from '../lib/constants'
import {
  getActiveInstanceId,
  getHideLocalInstance,
  getInstances,
  onInstanceConfigChange,
  onQuestionsChanged,
  setActiveInstance,
  type QalatraInstance,
} from '../api'
import type { NavSection } from './Sidebar'
import './Header.css'

interface Props {
  date: string
  nav: NavSection
  /** The every-server view showing instead of one server: All chats or All questions. */
  allView?: AllView | null
  onAllView?: (view: AllView | null) => void
  onDateChange: (d: string) => void
  onRefresh: () => void
}

export type AllView = 'chats' | 'questions'

/** More server tabs than this and they fold into one dropdown. */
const MAX_SERVER_TABS = 3
const LOCAL_VALUE = '__local'

const DATE_VIEWS: NavSection[] = ['priority', 'daily', 'habits']

function readInstanceState() {
  return {
    activeId: getActiveInstanceId(),
    hideLocal: getHideLocalInstance(),
    instances: getInstances(),
  }
}

/** Open questions across every server, for the All questions badge; polled, null until known. */
function useAllOpenQuestions(enabled: boolean) {
  const [count, setCount] = useState<{ open: number; blocking: number } | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    const load = async () => {
      const servers = await listServers().catch(() => [])
      const counts = await Promise.all(servers.map(s => fetchQuestionCounts(s).catch(() => null)))
      if (!live) return
      let open = 0, blocking = 0
      for (const c of counts) if (c) { open += c.open; blocking += c.blocking }
      setCount({ open, blocking })
    }
    void load()
    // Fast after an answer here (onQuestionsChanged); the poll catches questions asked elsewhere.
    const t = setInterval(() => void load(), 15_000)
    const unsub = onInstanceConfigChange(() => void load())
    const unsubQuestions = onQuestionsChanged(() => void load())
    return () => { live = false; clearInterval(t); unsub(); unsubQuestions() }
  }, [enabled])
  return count
}

export default function Header({ date, nav, allView = null, onAllView, onDateChange, onRefresh }: Props) {
  const allChats = allView !== null
  const today = todayStr()
  const prev = offsetDate(date, -1)
  const next = offsetDate(date, 1)
  const showDateNav = !allChats && DATE_VIEWS.includes(nav)

  const [{ activeId, hideLocal, instances }, setInstanceState] = useState<{
    activeId: string | null
    hideLocal: boolean
    instances: QalatraInstance[]
  }>(() => readInstanceState())

  useEffect(() => onInstanceConfigChange(() => setInstanceState(readInstanceState())), [])

  const showAllViews = !!onAllView && instances.length > 0
    && (instances.length > 1 || !hideLocal || instances.some(i => i.localFolder?.trim()))
  const openQuestions = useAllOpenQuestions(showAllViews)
  const serverTabs = [
    ...(hideLocal ? [] : [{ value: LOCAL_VALUE, label: 'Local' }]),
    ...instances.map(i => ({ value: i.id, label: i.name })),
  ]

  function switchTo(id: string | null) {
    if (allChats) {
      onAllView?.(null)
      if (id === activeId) return // back to the server already open, without a reload
    }
    setActiveInstance(id)
    setInstanceState(readInstanceState())
    window.location.reload()
  }

  return (
    <header className="header">
      {showDateNav && (
        <div className="date-nav">
          {date !== today && (
            <button className="today-link" onClick={() => onDateChange(today)}>Today</button>
          )}
          <button className="nav-btn" onClick={() => onDateChange(prev)}>‹</button>
          <input
            type="date"
            className="date-input"
            value={date}
            onChange={e => onDateChange(e.target.value)}
          />
          <button className="nav-btn" onClick={() => onDateChange(next)}>›</button>
        </div>
      )}
      <div style={{ flex: 1 }} />
      {instances.length > 0 && (
        <div className="instance-tabs">
          {showAllViews && (
            <>
              <button
                className={`instance-tab instance-tab-all${allView === 'chats' ? ' active' : ''}`}
                title="Open chats on every server"
                onClick={() => onAllView('chats')}
              >
                All chats
              </button>
              <button
                className={`instance-tab instance-tab-all${allView === 'questions' ? ' active' : ''}`}
                title={openQuestions ? `${openQuestions.open} open question${openQuestions.open === 1 ? '' : 's'} across every server` : 'Questions from every server'}
                onClick={() => onAllView('questions')}
              >
                All questions
                {!!openQuestions?.open && (
                  <span className={`instance-tab-count${openQuestions.blocking ? ' is-blocking' : ''}`}>{openQuestions.open}</span>
                )}
              </button>
              <span className="instance-tabs-sep" aria-hidden="true" />
            </>
          )}
          {serverTabs.length > MAX_SERVER_TABS ? (
            <select
              className={`instance-select${allChats ? '' : ' active'}`}
              aria-label="Server"
              title="Switch server"
              // In an every-server view no server is chosen, so picking the one last open still fires.
              value={allChats ? '' : activeId ?? LOCAL_VALUE}
              onChange={e => switchTo(e.target.value === LOCAL_VALUE ? null : e.target.value)}
            >
              {allChats && <option value="" disabled>Choose a server…</option>}
              {serverTabs.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          ) : serverTabs.map(t => (
            <button
              key={t.value}
              className={`instance-tab${!allChats && (activeId ?? LOCAL_VALUE) === t.value ? ' active' : ''}`}
              onClick={() => switchTo(t.value === LOCAL_VALUE ? null : t.value)}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}
      <button className="nav-btn" onClick={onRefresh} title="Refresh (R)">↻</button>
    </header>
  )
}
