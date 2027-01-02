import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  api, archiveProject, deleteProject, fetchConversations, fetchProjectDetail, renameProject, setProjectContext, updateProject,
  type Conversation, type DirectoryAgent, type ProjectDetail, type Question, type Task,
} from '../api'
import { useContexts } from '../lib/ContextsProvider'
import TaskRow from './TaskRow'
import AgentAvatar from './agents/AgentAvatar'
import StateBadge from './agents/StateBadge'
import LocationBadge from './agents/LocationBadge'
import QuestionCard from './agents/QuestionCard'
import { ConversationBadge } from './agents/ConversationList'
import { getNudgeHours, hueFallback, initialsFallback } from './agents/agentIdentity'
import { relativeTime, useAgentDirectory, useLiveReload, useQuestions } from './agents/useAgentWorkspace'
import './agents/AgentWorkspace.css'

/**
 * One project, "cockpit" layout (design B): agents, their conversations and recent activity on the
 * left; what's waiting on you and every task on the right. Agents belong to a project when the
 * project detail lists them (agent.project, or a context named like the project).
 */
interface Props {
  name: string
  selectedId: string | null
  onSelect: (id: string) => void
  onMutate: () => void
  onBack: () => void
  onRename: (newName: string) => void
  /** Open an agent (and optionally one conversation) on the Agents screen. */
  onOpenAgent?: (agentPath: string, conversationId?: string | null) => void
}

const localToday = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const parseTime = (iso: string | null | undefined) => {
  if (!iso) return 0
  const t = Date.parse(iso.includes('T') || iso.endsWith('Z') ? iso : iso.replace(' ', 'T') + 'Z')
  return Number.isNaN(t) ? 0 : t
}

interface ActivityItem { key: string; at: string; hue: string; initials: string; image?: string | null; text: string; where: string; onOpen?: () => void }

export default function ProjectOverview({ name, selectedId, onSelect, onMutate, onBack, onRename, onOpenAgent }: Props) {
  const [detail, setDetail] = useState<ProjectDetail | null>(null)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [error, setError] = useState<string | null>(null)
  const { directory } = useAgentDirectory()
  const { questions, refresh: refreshQuestions } = useQuestions()
  const nudge = getNudgeHours()

  const refresh = useLiveReload(async () => {
    try {
      const [d, convs] = await Promise.all([
        fetchProjectDetail(name),
        fetchConversations({ status: 'open' }).catch(() => [] as Conversation[]),
      ])
      setDetail(d); setConversations(convs); setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, 15_000)
  useEffect(() => { refresh() }, [name, refresh])

  // The project's agents, with live state from the directory when it has them.
  const agents: DirectoryAgent[] = useMemo(() => {
    const byPath = new Map((directory?.agents ?? []).map(a => [a.path, a]))
    const paths = new Set<string>((detail?.agents ?? []).map(a => a.path))
    for (const a of directory?.agents ?? []) if (a.project === name) paths.add(a.path)
    const list: DirectoryAgent[] = []
    for (const p of paths) {
      const live = byPath.get(p)
      if (live) { if (!live.hidden) list.push(live); continue }
      const rec = detail?.agents.find(a => a.path === p)
      if (!rec) continue
      list.push({
        path: p, name: rec.name, scanned_name: rec.name, initials: initialsFallback(rec.name), hue: hueFallback(p),
        blurb: rec.description ?? null, context: rec.context ?? null, project: rec.project ?? null, coding: rec.coding === 1,
        folder: rec.folder ?? null, relative_path: rec.relative_path ?? null, category_id: null, category_chosen: false, favorite: false,
        hidden: false, state: 'idle', open_questions: 0, blocking_questions: 0, running_jobs: 0, queued_jobs: 0,
        current_work: null, last_activity: null, open_conversations: 0, wrap_up_prompt: null,
      })
    }
    const rank = (a: DirectoryAgent) => (a.state === 'needs_you' ? 0 : a.state === 'working' ? 1 : a.state === 'queued' ? 2 : 3)
    return list.sort((a, b) => Number(b.favorite) - Number(a.favorite) || rank(a) - rank(b) || parseTime(b.last_activity) - parseTime(a.last_activity) || a.name.localeCompare(b.name))
  }, [directory, detail, name])

  const agentByPath = useMemo(() => new Map(agents.map(a => [a.path, a])), [agents])
  const projectConvs = conversations
    .filter(c => agentByPath.has(c.agent_path))
    .sort((a, b) => Number(b.state === 'needs_you') - Number(a.state === 'needs_you') || parseTime(b.last_activity_at) - parseTime(a.last_activity_at))
  const projectQuestions = (questions ?? []).filter(q => agentByPath.has(q.agent_path))
  const working = agents.filter(a => a.state === 'working').length
  const forYou = agents.filter(a => a.state === 'needs_you').length

  const today = localToday()
  const groups = useMemo(() => {
    const active = detail?.active ?? []
    const due = (t: Task) => (t.due_date ? t.due_date.slice(0, 10) : null)
    return [
      { id: 'today', name: 'Today', tasks: active.filter(t => { const d = due(t); return d !== null && d <= today }), collapsed: false },
      { id: 'open', name: 'Open', tasks: active.filter(t => due(t) === null), collapsed: false },
      { id: 'upcoming', name: 'Upcoming', tasks: active.filter(t => { const d = due(t); return d !== null && d > today }), collapsed: false },
      { id: 'background', name: 'Background', tasks: detail?.coding ?? [], collapsed: false },
      { id: 'backlog', name: 'Backlog', tasks: detail?.backlog ?? [], collapsed: true },
      { id: 'done', name: 'Done recently', tasks: detail?.doneRecent ?? [], collapsed: true },
    ]
  }, [detail, today])
  const openTaskCount = (detail?.active.length ?? 0) + (detail?.coding.length ?? 0)

  const activity: ActivityItem[] = useMemo(() => {
    const items: ActivityItem[] = []
    const who = (path: string) => agentByPath.get(path)
    for (const q of projectQuestions) {
      const a = who(q.agent_path)
      items.push({ key: `q${q.id}`, at: q.created_at, hue: a?.hue ?? hueFallback(q.agent_path), initials: a?.initials ?? '?', image: a?.avatar,
        text: `${a?.name ?? q.agent_name ?? 'An agent'} asked “${q.title}”`, where: q.conversation_id ? 'Conversation' : 'Question' })
    }
    for (const c of projectConvs) {
      const a = who(c.agent_path)
      items.push({ key: `c${c.id}`, at: c.last_activity_at, hue: a?.hue ?? hueFallback(c.agent_path), initials: a?.initials ?? '?', image: a?.avatar,
        text: `${a?.name ?? 'Agent'}: ${c.title || 'New conversation'}`, where: c.state === 'working' ? 'Working in a conversation' : 'Conversation',
        onOpen: onOpenAgent ? () => onOpenAgent(c.agent_path, c.id) : undefined })
    }
    for (const a of agents) {
      if (a.state === 'working' && a.current_work && a.last_activity) {
        items.push({ key: `a${a.path}`, at: a.last_activity, hue: a.hue, initials: a.initials, image: a.avatar, text: `${a.name} is working on ${a.current_work}`, where: 'Background task' })
      }
    }
    for (const t of (detail?.doneRecent ?? []).slice(0, 5)) {
      const at = (t as Task & { last_touched_human?: string | null }).last_touched_human ?? t.updated_at
      items.push({ key: `t${t.id}`, at, hue: '#64748b', initials: '✓', text: `Completed ${t.title}`, where: 'Task', onOpen: () => onSelect(t.id) })
    }
    return items.sort((x, y) => parseTime(y.at) - parseTime(x.at)).slice(0, 7)
  }, [agents, agentByPath, projectConvs, projectQuestions, detail, onOpenAgent, onSelect])

  if (error && !detail) return <div className="aw-page"><button type="button" className="aw-back" onClick={onBack}>‹ Projects</button><div className="aw-error" role="alert">Could not load {name}: {error}</div></div>
  if (!detail) return <div className="aw-page"><div className="aw-empty">Loading…</div></div>

  const mutate = () => { refresh(); onMutate() }

  return (
    <div className="aw-page pv-page">
      <ProjectHeader
        detail={detail} onBack={onBack} onRename={onRename} onChanged={mutate}
        agents={agents} onOpenAgent={onOpenAgent} onSelect={onSelect}
      />

      <div className="pv-columns">
        <div className="pv-left">
          <div className="aw-section-head">
            <h2 className="aw-h3">Agents</h2>
            <span className="aw-dim aw-small">
              {agents.length === 0 ? '' : [working > 0 && `${working} working`, forYou > 0 && `${forYou} for you`].filter(Boolean).join(' · ') || 'All free'}
            </span>
          </div>
          {agents.length === 0 && (
            <div className="aw-empty aw-empty-left aw-small">
              No agents in this project. Set an agent’s project in its agent.config, or name its context after the project.
            </div>
          )}
          {agents.map(a => (
            <div
              key={a.path}
              role="button"
              tabIndex={0}
              className={`aw-tile pv-agent${a.state === 'needs_you' ? ' is-attention' : ''}`}
              style={{ '--hue': a.hue } as CSSProperties}
              onClick={() => onOpenAgent?.(a.path)}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenAgent?.(a.path) } }}
            >
              <div className="pv-agent-top">
                <AgentAvatar initials={a.initials} hue={a.hue} image={a.avatar} size={42} tilt={false} />
                <div className="pv-agent-main">
                  <span className="aw-strong">{a.name}</span>
                  <span className="aw-dim aw-small pv-ellipsis">
                    {a.state === 'working' && a.current_work ? a.current_work
                      : a.state === 'queued' ? 'Queued'
                      : a.blurb ?? a.relative_path ?? a.path}
                  </span>
                </div>
                <StateBadge agent={a} />
              </div>
              <div className="aw-dim aw-small pv-agent-foot">
                <span>💬 {a.open_conversations === 0 ? 'No conversations' : `${a.open_conversations} conversation${a.open_conversations === 1 ? '' : 's'}`}</span>
                {a.last_activity && <span>{relativeTime(a.last_activity)}</span>}
              </div>
            </div>
          ))}

          {projectConvs.length > 0 && (
            <>
              <h2 className="aw-h3 pv-gap">Open conversations</h2>
              <div className="aw-conv-list">
                {projectConvs.map(c => {
                  const a = agentByPath.get(c.agent_path)
                  return (
                    <div key={c.id} className={`aw-conv-row${c.state === 'needs_you' ? ' is-attention' : ''}`} style={{ '--hue': a?.hue ?? 'var(--accent)' } as CSSProperties}>
                      <span className="pv-conv-avatar"><AgentAvatar initials={a?.initials ?? '?'} hue={a?.hue ?? hueFallback(c.agent_path)} image={a?.avatar} size={28} tilt={false} /></span>
                      <button type="button" className="aw-conv-main" onClick={() => onOpenAgent?.(c.agent_path, c.id)}>
                        <span className="aw-conv-title">{c.title || 'New conversation'}</span>
                        <span className="aw-conv-meta">
                          <ConversationBadge c={c} />
                          <span className="aw-dim aw-small">
                            {c.mode === 'live' ? 'Live' : 'Turns'}
                            {c.open_task_count > 0 && ` · ${c.open_task_count} task${c.open_task_count === 1 ? '' : 's'}`}
                            {` · ${relativeTime(c.last_activity_at)}`}
                          </span>
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
            </>
          )}

          {activity.length > 0 && (
            <section className="aw-side pv-gap" aria-label="Activity">
              <h2 className="aw-h3">Activity</h2>
              {activity.map(e => (
                <button key={e.key} type="button" className="pv-act" disabled={!e.onOpen} onClick={e.onOpen}>
                  <AgentAvatar initials={e.initials} hue={e.hue} image={e.image} size={26} tilt={false} />
                  <span className="pv-act-main">
                    <span className="pv-act-text">{e.text}</span>
                    <span className="aw-dim aw-small">{e.where} · {relativeTime(e.at)}</span>
                  </span>
                </button>
              ))}
            </section>
          )}
        </div>

        <div className="pv-right">
          {projectQuestions.length > 0 && (
            <>
              <h2 className="aw-h3">Waiting on you · {projectQuestions.length}</h2>
              <div className="pv-questions">
                {projectQuestions.map((q: Question) => {
                  const a = agentByPath.get(q.agent_path)
                  const agentName = a?.name ?? q.agent_name ?? 'Agent'
                  return (
                    <QuestionCard
                      key={q.id}
                      question={q}
                      agentName={agentName}
                      initials={a?.initials ?? initialsFallback(agentName)}
                      hue={a?.hue ?? hueFallback(q.agent_path)}
                      nudgeHours={nudge}
                      onChanged={() => { refreshQuestions(); refresh() }}
                      onSelectTask={onSelect}
                      onOpenConversation={onOpenAgent && q.conversation_id ? () => onOpenAgent(q.agent_path, q.conversation_id) : undefined}
                      onOpenDiscussion={onOpenAgent ? c => onOpenAgent(q.agent_path, c.id) : undefined}
                    />
                  )
                })}
              </div>
            </>
          )}

          <section className="pv-tasks" aria-label="Tasks">
            <div className="aw-section-head pv-tasks-head">
              <h2 className="aw-h3">Tasks</h2>
              <span className="aw-dim aw-small">{openTaskCount} open</span>
            </div>
            {groups.every(g => g.tasks.length === 0) && <div className="aw-dim aw-small pv-none">No tasks in this project yet.</div>}
            {groups.map(g => g.tasks.length > 0 && (
              <TaskGroup key={g.id} name={g.name} tasks={g.tasks} defaultCollapsed={g.collapsed}
                selectedId={selectedId} onSelect={onSelect} onMutate={mutate} />
            ))}
          </section>
        </div>
      </div>
    </div>
  )
}

function TaskGroup({ name, tasks, defaultCollapsed, selectedId, onSelect, onMutate }: {
  name: string; tasks: Task[]; defaultCollapsed: boolean
  selectedId: string | null; onSelect: (id: string) => void; onMutate: () => void
}) {
  const [open, setOpen] = useState(!defaultCollapsed)
  return (
    <div className="pv-group">
      <button type="button" className="pv-group-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="pv-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="aw-strong">{name}</span>
        <span className="aw-tab-count">{tasks.length}</span>
      </button>
      {open && tasks.map(t => (
        <TaskRow key={t.id} task={t} selected={selectedId === t.id} onSelect={onSelect} onMutate={onMutate} />
      ))}
    </div>
  )
}

function ProjectHeader({ detail, onBack, onRename, onChanged, agents, onOpenAgent, onSelect }: {
  detail: ProjectDetail
  onBack: () => void
  onRename: (newName: string) => void
  onChanged: () => void
  agents: DirectoryAgent[]
  onOpenAgent?: (agentPath: string, conversationId?: string | null) => void
  onSelect: (id: string) => void
}) {
  const { contexts, getColor, getLabel } = useContexts()
  const [renaming, setRenaming] = useState(false)
  const [renameInput, setRenameInput] = useState(detail.name)
  const [menu, setMenu] = useState<null | 'talk' | 'manage'>(null)
  const [adding, setAdding] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const renameRef = useRef<HTMLInputElement>(null)
  const addRef = useRef<HTMLInputElement>(null)
  const name = detail.name

  useEffect(() => { if (renaming) { setRenameInput(name); renameRef.current?.focus() } }, [renaming, name])
  useEffect(() => { if (adding) addRef.current?.focus() }, [adding])
  useEffect(() => {
    if (!menu) return
    const close = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest('.pv-menu-anchor')) setMenu(null) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menu])

  const run = async (fn: () => Promise<unknown>) => {
    setError(null)
    try { await fn() } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }

  async function handleRename() {
    const next = renameInput.trim()
    setRenaming(false)
    if (!next || next === name) return
    await run(async () => { await renameProject(name, next); onRename(next); onChanged() })
  }

  async function addTask() {
    const title = newTitle.trim()
    if (!title || busy) return
    setBusy(true)
    await run(async () => {
      const task = await api.createTask({ title, project: name, ...(detail.context ? { context: detail.context } : {}) })
      setNewTitle(''); setAdding(false); onChanged()
      if (task?.id) onSelect(task.id)
    })
    setBusy(false)
  }

  function talk() {
    if (!onOpenAgent || agents.length === 0) return
    if (agents.length === 1) onOpenAgent(agents[0].path)
    else setMenu(m => (m === 'talk' ? null : 'talk'))
  }

  const ctxColor = detail.context ? getColor(detail.context) : null

  return (
    <header className="pv-head">
      <div className="pv-head-row">
        <div className="pv-head-main">
          <button type="button" className="aw-back" onClick={onBack}>‹ Projects</button>
          <div className="aw-hero-title">
            {renaming ? (
              <input
                ref={renameRef} className="aw-input aw-title-input" value={renameInput} aria-label="Project name"
                onChange={e => setRenameInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void handleRename(); if (e.key === 'Escape') setRenaming(false) }}
                onBlur={() => void handleRename()}
              />
            ) : (
              <h1 className="aw-h1 pv-title" title="Click to rename" onClick={() => setRenaming(true)}>{name}</h1>
            )}
            {detail.context && ctxColor && (
              <span className="aw-chip" style={{ color: ctxColor, background: `color-mix(in srgb, ${ctxColor} 16%, transparent)` }}>{getLabel(detail.context)}</span>
            )}
            {detail.isRepo && <span className="aw-chip">&lt;/&gt; repo</span>}
            <LocationBadge />
          </div>
        </div>
        <div className="pv-head-actions">
          <button type="button" className="aw-btn soft" onClick={() => setAdding(a => !a)}>New task</button>
          <span className="pv-menu-anchor aw-menu-wrap">
            <button type="button" className="aw-btn pv-talk" disabled={!onOpenAgent || agents.length === 0}
              title={agents.length === 0 ? 'No agents in this project' : undefined}
              aria-expanded={menu === 'talk'} onClick={talk}>💬 Talk to an agent</button>
            {menu === 'talk' && (
              <div className="aw-menu" role="menu">
                {agents.map(a => (
                  <button key={a.path} type="button" role="menuitem" className="pv-menu-agent" onClick={() => { setMenu(null); onOpenAgent?.(a.path) }}>
                    <AgentAvatar initials={a.initials} hue={a.hue} image={a.avatar} size={22} tilt={false} /> {a.name}
                  </button>
                ))}
              </div>
            )}
          </span>
          <span className="pv-menu-anchor aw-menu-wrap">
            <button type="button" className="aw-btn ghost" aria-label="Project settings" aria-expanded={menu === 'manage'}
              onClick={() => setMenu(m => (m === 'manage' ? null : 'manage'))}>⋯</button>
            {menu === 'manage' && (
              <div className="aw-menu pv-manage" role="menu">
                <button type="button" role="menuitem" onClick={() => { setMenu(null); setRenaming(true) }}>Rename</button>
                <button type="button" role="menuitem" onClick={() => { setMenu(null); void run(async () => { await updateProject(name, { is_repo: detail.isRepo ? 0 : 1 }); onChanged() }) }}>
                  {detail.isRepo ? 'Not a code repo' : 'Mark as a code repo'}
                </button>
                <label className="pv-manage-field">
                  Context
                  <select className="aw-input" value={detail.context ?? ''}
                    onChange={e => { const v = e.target.value; setMenu(null); void run(async () => { await setProjectContext(name, v); onChanged() }) }}>
                    <option value="">No context</option>
                    {contexts.map(c => <option key={c.slug} value={c.slug}>{c.label}</option>)}
                  </select>
                </label>
                <button type="button" role="menuitem" onClick={() => {
                  setMenu(null)
                  if (!window.confirm(`Archive project "${name}"? It will be hidden from the list but tasks are kept.`)) return
                  void run(async () => { await archiveProject(name); onBack(); onChanged() })
                }}>Archive</button>
                <button type="button" role="menuitem" className="pv-danger" onClick={() => {
                  setMenu(null)
                  if (!window.confirm(`Delete project "${name}"? Tasks will remain but lose their project assignment.`)) return
                  void run(async () => { await deleteProject(name); onBack(); onChanged() })
                }}>Delete</button>
              </div>
            )}
          </span>
        </div>
      </div>
      {adding && (
        <form className="pv-add" onSubmit={e => { e.preventDefault(); void addTask() }}>
          <input ref={addRef} className="aw-input" placeholder={`New task in ${name}…`} value={newTitle}
            onChange={e => setNewTitle(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { setAdding(false); setNewTitle('') } }} />
          <button type="submit" className="aw-btn primary" disabled={busy || !newTitle.trim()}>{busy ? 'Adding…' : 'Add'}</button>
        </form>
      )}
      {error && <div className="aw-error" role="alert">{error}</div>}
    </header>
  )
}
