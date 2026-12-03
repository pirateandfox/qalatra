import { useEffect, useState } from 'react'
import { offsetDate, today as todayStr } from '../lib/constants'
import {
  getActiveInstanceId,
  getHideLocalInstance,
  getInstances,
  onInstanceConfigChange,
  setActiveInstance,
  type QalatraInstance,
} from '../api'
import type { NavSection } from './Sidebar'
import './Header.css'

interface Props {
  date: string
  nav: NavSection
  /** All chats is showing (every server's chats in one view). */
  allChats?: boolean
  onAllChats?: (on: boolean) => void
  onDateChange: (d: string) => void
  onRefresh: () => void
}

const DATE_VIEWS: NavSection[] = ['priority', 'daily', 'habits']

function readInstanceState() {
  return {
    activeId: getActiveInstanceId(),
    hideLocal: getHideLocalInstance(),
    instances: getInstances(),
  }
}

export default function Header({ date, nav, allChats = false, onAllChats, onDateChange, onRefresh }: Props) {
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

  function switchTo(id: string | null) {
    if (allChats) {
      onAllChats?.(false)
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
          {onAllChats && (instances.length > 1 || !hideLocal || instances.some(i => i.localFolder?.trim())) && (
            <>
              <button
                className={`instance-tab instance-tab-all${allChats ? ' active' : ''}`}
                title="Open chats on every server"
                onClick={() => onAllChats(true)}
              >
                All chats
              </button>
              <span className="instance-tabs-sep" aria-hidden="true" />
            </>
          )}
          {!hideLocal && (
            <button
              className={`instance-tab${!allChats && !activeId ? ' active' : ''}`}
              onClick={() => switchTo(null)}
            >
              Local
            </button>
          )}
          {instances.map(instance => (
            <button
              key={instance.id}
              className={`instance-tab${!allChats && activeId === instance.id ? ' active' : ''}`}
              onClick={() => switchTo(instance.id)}
            >
              {instance.name}
            </button>
          ))}
        </div>
      )}
      <button className="nav-btn" onClick={onRefresh} title="Refresh (R)">↻</button>
    </header>
  )
}
