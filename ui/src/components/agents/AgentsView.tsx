import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  createAgentCategory, deleteAgentCategory, rescanAgents, updateAgentCategory, updateAgentProfile,
  type AgentCategory, type DirectoryAgent,
} from '../../api'
import AgentAvatar from './AgentAvatar'
import AgentDetailView from './AgentDetailView'
import StateBadge from './StateBadge'
import LocationBadge from './LocationBadge'
import AddAgentPanel from './AddAgentPanel'
import { relativeTime, useAgentDirectory } from './useAgentWorkspace'
import './AgentWorkspace.css'

const ALL = '__all'
const TAB_KEY = 'qalatra.agents.tab'
const SORT_KEY = 'qalatra.agents.sort'
const PROJECT_KEY = 'qalatra.agents.project'
const LAYOUT_KEY = 'qalatra.agents.layout'

type SortMode = 'attention' | 'activity' | 'name'
const SORTS: { id: SortMode; label: string }[] = [
  { id: 'attention', label: 'Waiting on me' },
  { id: 'activity', label: 'Last activity' },
  { id: 'name', label: 'Name' },
]
const projectOf = (a: DirectoryAgent) => a.project ?? a.context ?? null
const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string) => { try { localStorage.setItem(key, value) } catch { /* non-fatal */ } }

interface Props {
  /** Open a task in the detail panel (recent work on the agent screen). */
  onSelectTask?: (taskId: string) => void
  /** Jump to the Questions screen. */
  onOpenQuestions?: () => void
  /** Open an agent (and optionally one of its conversations) on arrival, e.g. from Questions. */
  focus?: { agentPath: string; conversationId?: string | null } | null
  onFocusHandled?: () => void
  /** Shown as "‹ Chats" when the directory is opened from the chat list. */
  onBackToChats?: () => void
  /** Open a conversation in Chats rather than on the agent page. */
  onOpenConversation?: (conversationId: string) => void
}

// Favourites are always pinned first; the chosen order applies within them and within the rest.
function sortAgents(list: DirectoryAgent[], mode: SortMode = 'attention'): DirectoryAgent[] {
  const state = (a: DirectoryAgent) => (a.state === 'needs_you' ? 0 : a.state === 'working' ? 1 : a.state === 'queued' ? 2 : 3)
  const time = (a: DirectoryAgent) => (a.last_activity ? Date.parse(a.last_activity.replace(' ', 'T') + (a.last_activity.includes('Z') || a.last_activity.includes('+') ? '' : 'Z')) || 0 : 0)
  return [...list].sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1
    if (mode === 'attention') return state(a) - state(b) || b.open_questions - a.open_questions || a.name.localeCompare(b.name)
    if (mode === 'activity') return time(b) - time(a) || a.name.localeCompare(b.name)
    return a.name.localeCompare(b.name)
  })
}

export default function AgentsView({ onSelectTask, onOpenQuestions, focus = null, onFocusHandled, onBackToChats, onOpenConversation }: Props) {
  const { directory, error, refresh, setDirectory } = useAgentDirectory()
  const [openPath, setOpenPath] = useState<string | null>(focus?.agentPath ?? null)
  const [openConversation, setOpenConversation] = useState<string | null>(focus?.conversationId ?? null)
  useEffect(() => {
    if (!focus) return
    setOpenPath(focus.agentPath)
    setOpenConversation(focus.conversationId ?? null)
    onFocusHandled?.()
  }, [focus, onFocusHandled])
  const [tab, setTab] = useState<string | null>(() => localStorage.getItem(TAB_KEY))
  const [showHidden, setShowHidden] = useState(false)
  const [query, setQuery] = useState('')
  const [managing, setManaging] = useState(false)
  const [adding, setAdding] = useState(false)
  const [rescanning, setRescanning] = useState(false)
  async function rescan() {
    setRescanning(true)
    try { await rescanAgents() } catch { /* the list keeps what it had */ } finally { setRescanning(false); refresh() }
  }
  const [sort, setSort] = useState<SortMode>(() => (SORTS.some(s => s.id === stored(SORT_KEY)) ? stored(SORT_KEY) as SortMode : 'attention'))
  const [project, setProject] = useState<string>(() => stored(PROJECT_KEY) ?? '')
  const [layout, setLayout] = useState<'grid' | 'list'>(() => (stored(LAYOUT_KEY) === 'list' ? 'list' : 'grid'))

  const categories = useMemo(() => directory?.categories ?? [], [directory])
  const primary = categories.find(c => c.is_primary)?.id ?? categories[0]?.id ?? ALL
  const activeTab = tab && (tab === ALL || categories.some(c => c.id === tab)) ? tab : primary

  const projects = useMemo(() => [...new Set((directory?.agents ?? []).map(projectOf).filter((p): p is string => !!p))].sort(), [directory])
  const activeProject = project && projects.includes(project) ? project : ''
  const visible = useMemo(() => (directory?.agents ?? [])
    .filter(a => showHidden || !a.hidden)
    .filter(a => !activeProject || projectOf(a) === activeProject), [directory, showHidden, activeProject])
  const codingIds = useMemo(() => new Set(categories.filter(c => isRepoCategory(c, visible)).map(c => c.id)), [categories, visible])
  const inTab = (a: DirectoryAgent, t: string) => (t === ALL ? !codingIds.has(a.category_id ?? '') : a.category_id === t)
  // A search looks across every category, so a match is never hidden behind another tab.
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const searching = terms.length > 0
  const shown = sortAgents(searching ? visible.filter(a => matchesSearch(a, terms)) : visible.filter(a => inTab(a, activeTab)), sort)
  const repoView = !searching && activeTab !== ALL && codingIds.has(activeTab)

  const totals = useMemo(() => {
    const all = directory?.agents.filter(a => !a.hidden) ?? []
    return {
      questions: all.reduce((n, a) => n + a.open_questions, 0),
      working: all.filter(a => a.running_jobs > 0).length,
      queued: all.reduce((n, a) => n + a.queued_jobs, 0),
      conversations: all.reduce((n, a) => n + (a.open_conversations ?? 0), 0),
    }
  }, [directory])

  function pickTab(t: string) {
    setTab(t)
    localStorage.setItem(TAB_KEY, t)
  }

  async function toggleFavorite(a: DirectoryAgent) {
    // Optimistic: the star should feel instant.
    setDirectory(d => d && { ...d, agents: d.agents.map(x => x.path === a.path ? { ...x, favorite: !a.favorite } : x) })
    try { await updateAgentProfile(a.path, { favorite: !a.favorite }) } finally { refresh() }
  }

  if (openPath) {
    return (
      <AgentDetailView
        key={`${openPath}:${openConversation ?? ''}`}
        agentPath={openPath}
        initialConversationId={openConversation}
        onBack={() => { setOpenPath(null); setOpenConversation(null); refresh() }}
        onSelectTask={onSelectTask}
        onOpenConversation={onOpenConversation}
      />
    )
  }

  return (
    <div className="aw-page">
      {onBackToChats && <button type="button" className="aw-back" onClick={onBackToChats}>‹ Chats</button>}
      <header className="aw-page-head">
        <div className="aw-title-row">
          <h1 className="aw-h1">{onBackToChats ? 'All agents' : 'Agents'}</h1>
          <LocationBadge />
        </div>
        <div className="aw-head-actions">
          <button type="button" className="aw-btn ghost" disabled={rescanning} title="Look for new or moved agent folders" onClick={() => void rescan()}>{rescanning ? 'Scanning…' : 'Rescan'}</button>
          {!adding && <button type="button" className="aw-btn soft" onClick={() => setAdding(true)}>＋ Add agent</button>}
        </div>
      </header>

      {adding && <AddAgentPanel onCancel={() => setAdding(false)} onAdded={path => { setAdding(false); refresh(); setOpenPath(path) }} />}

      <div className="aw-summary">
        <button type="button" className="aw-summary-tile violet" onClick={onOpenQuestions}>
          <span className="aw-summary-n">{totals.questions}</span>
          <span>{totals.questions === 1 ? 'question waiting for you' : 'questions waiting for you'}</span>
        </button>
        <div className="aw-summary-tile orange">
          <span className="aw-summary-n">{totals.working}</span>
          <span>{totals.working === 1 ? 'agent working right now' : 'agents working right now'}</span>
        </div>
        <div className="aw-summary-tile blue">
          <span className="aw-summary-n">{totals.conversations}</span>
          <span>{totals.conversations === 1 ? 'open conversation' : 'open conversations'}</span>
        </div>
        <div className="aw-summary-tile green">
          <span className="aw-summary-n">{totals.queued}</span>
          <span>{totals.queued === 1 ? 'job queued' : 'jobs queued'}</span>
        </div>
      </div>

      <div className="aw-tabrow">
        <div className="aw-tabs" role="tablist" aria-label="Agent categories">
          {categories.map(c => (
            <CategoryTab key={c.id} label={c.name} primary={c.is_primary} on={activeTab === c.id}
              count={visible.filter(a => a.category_id === c.id).length} onPick={() => pickTab(c.id)} />
          ))}
          <CategoryTab label="All" on={activeTab === ALL} count={visible.filter(a => inTab(a, ALL)).length} onPick={() => pickTab(ALL)} />
        </div>
        <button type="button" className="aw-btn dashed" onClick={() => setManaging(m => !m)} aria-expanded={managing}>
          {managing ? 'Done' : 'Categories…'}
        </button>
      </div>

      <div className="aw-toolbar">
        <input
          type="search"
          className="aw-input aw-search"
          placeholder="Search agents"
          aria-label="Search agents"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape') setQuery('') }}
        />
        <label className="aw-select-label">
          <span>Sort</span>
          <select className="aw-select" value={sort} onChange={e => { const v = e.target.value as SortMode; setSort(v); store(SORT_KEY, v) }}>
            {SORTS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        {projects.length > 1 && (
          <label className="aw-select-label">
            <span>Project</span>
            <select className="aw-select" value={activeProject} onChange={e => { setProject(e.target.value); store(PROJECT_KEY, e.target.value) }}>
              <option value="">All projects</option>
              {projects.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
        )}
        <label className="aw-check">
          <input type="checkbox" checked={showHidden} onChange={e => setShowHidden(e.target.checked)} /> Show hidden
        </label>
        {!repoView && (
          <div className="aw-segmented small aw-push-right" role="radiogroup" aria-label="Layout">
            <button type="button" role="radio" aria-checked={layout === 'grid'} className={layout === 'grid' ? 'is-on' : ''} onClick={() => { setLayout('grid'); store(LAYOUT_KEY, 'grid') }}>Grid</button>
            <button type="button" role="radio" aria-checked={layout === 'list'} className={layout === 'list' ? 'is-on' : ''} onClick={() => { setLayout('list'); store(LAYOUT_KEY, 'list') }}>List</button>
          </div>
        )}
      </div>

      {managing && <CategoryManager categories={categories} onChanged={refresh} />}

      {error && <div className="aw-error" role="alert">Could not load agents: {error}</div>}
      {!directory && !error && <div className="aw-empty">Loading agents…</div>}
      {directory && directory.agents.length === 0 && (
        <div className="aw-empty">No agents found. Set the Agents scan root in Settings → General to the folder that holds your agents, then rescan.</div>
      )}
      {searching && directory && (
        <div className="aw-dim aw-small">
          {shown.length === 0 ? `No agents match “${query.trim()}”.` : `${shown.length} ${shown.length === 1 ? 'agent matches' : 'agents match'} across all categories.`}
        </div>
      )}
      {!searching && activeTab === ALL && codingIds.size > 0 && (
        <div className="aw-dim aw-small">Coding agents aren’t listed here; they’re grouped by repo in their own tab.</div>
      )}

      {directory && (repoView
        ? <RepoGrid agents={shown} onOpen={setOpenPath} />
        : (
          <div className={layout === 'list' ? 'aw-agent-list' : 'aw-grid'}>
            {shown.map(a => layout === 'list'
              ? <AgentRow key={a.path} agent={a} onOpen={() => setOpenPath(a.path)} onStar={() => void toggleFavorite(a)} />
              : <AgentTile key={a.path} agent={a} onOpen={() => setOpenPath(a.path)} onStar={() => void toggleFavorite(a)} />)}
            {!searching && shown.length === 0 && directory.agents.length > 0 && (
              <div className="aw-empty">{activeProject ? `No agents for ${activeProject} in this category.` : 'No agents in this category yet. Open an agent to move it here.'}</div>
            )}
          </div>
        ))}
    </div>
  )
}

/** Every term must appear in the agent's name, description, project, context or folder. */
function matchesSearch(a: DirectoryAgent, terms: string[]): boolean {
  const text = [a.name, a.scanned_name, a.blurb, a.project, a.context, a.relative_path ?? a.path]
    .filter(Boolean).join(' ').toLowerCase()
  return terms.every(t => text.includes(t))
}

// A category shows as repo cards when it holds coding agents — the seeded Coding category, or any
// category whose agents are all coding agents.
function isRepoCategory(c: AgentCategory, agents: DirectoryAgent[]): boolean {
  if (c.id === 'coding') return true
  const members = agents.filter(a => a.category_id === c.id)
  return members.length > 3 && members.every(a => a.coding)
}

function CategoryTab({ label, count, on, primary, onPick }: { label: string; count: number; on: boolean; primary?: boolean; onPick: () => void }) {
  return (
    <button type="button" role="tab" aria-selected={on} className={`aw-tab${on ? ' is-on' : ''}`} onClick={onPick}>
      {primary && <span className="aw-star" title="Primary: the Agents screen opens here">★</span>}
      {label}
      <span className="aw-tab-count">{count}</span>
    </button>
  )
}

export function AgentTile({ agent: a, onOpen, onStar }: { agent: DirectoryAgent; onOpen: () => void; onStar?: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      className={`aw-tile aw-agent${a.state === 'needs_you' ? ' is-attention' : ''}${a.hidden ? ' is-hidden' : ''}`}
      style={{ '--hue': a.hue } as CSSProperties}
      onClick={onOpen}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
    >
      <div className="aw-agent-top">
        <AgentAvatar initials={a.initials} hue={a.hue} image={a.avatar} size={56} />
        <div className="aw-agent-top-right">
          <StateBadge agent={a} />
          {onStar && (
            <button
              type="button"
              className={`aw-fav${a.favorite ? ' is-on' : ''}`}
              aria-label={a.favorite ? `Unfavourite ${a.name}` : `Favourite ${a.name}`}
              aria-pressed={a.favorite}
              onClick={e => { e.stopPropagation(); onStar() }}
            >★</button>
          )}
        </div>
      </div>
      <div className="aw-agent-body">
        <span className="aw-agent-name">{a.name}</span>
        <span className="aw-agent-blurb">{a.current_work && a.state === 'working' ? a.current_work : (a.blurb ?? a.relative_path ?? a.path)}</span>
      </div>
      <div className="aw-agent-foot">
        <span>{a.open_conversations > 0 ? `💬 ${a.open_conversations} · ` : ''}{a.project ?? a.context ?? a.folder ?? ''}</span>
        <span>{a.hidden ? 'Hidden' : relativeTime(a.last_activity)}</span>
      </div>
    </div>
  )
}

/** The compact alternative to tiles: one line per agent. */
function AgentRow({ agent: a, onOpen, onStar }: { agent: DirectoryAgent; onOpen: () => void; onStar: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      className={`aw-agent-row${a.state === 'needs_you' ? ' is-attention' : ''}${a.hidden ? ' is-hidden' : ''}`}
      style={{ '--hue': a.hue } as CSSProperties}
      onClick={onOpen}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
    >
      <AgentAvatar initials={a.initials} hue={a.hue} image={a.avatar} size={36} tilt={false} />
      <span className="aw-agent-row-main">
        <span className="aw-agent-name">{a.name}</span>
        <span className="aw-agent-blurb">{a.current_work && a.state === 'working' ? a.current_work : (a.blurb ?? a.relative_path ?? a.path)}</span>
      </span>
      {a.open_conversations > 0 && <span className="aw-dim aw-small" title="Open conversations">💬 {a.open_conversations}</span>}
      {projectOf(a) && <span className="aw-chip">{projectOf(a)}</span>}
      <span className="aw-dim aw-small aw-agent-row-time">{a.hidden ? 'Hidden' : relativeTime(a.last_activity)}</span>
      <StateBadge agent={a} />
      <button
        type="button"
        className={`aw-fav${a.favorite ? ' is-on' : ''}`}
        aria-label={a.favorite ? `Unfavourite ${a.name}` : `Favourite ${a.name}`}
        aria-pressed={a.favorite}
        onClick={e => { e.stopPropagation(); onStar() }}
      >★</button>
    </div>
  )
}

// Coding agents grouped by repo (their top-level folder): one card per repo, one line per agent.
function RepoGrid({ agents, onOpen }: { agents: DirectoryAgent[]; onOpen: (path: string) => void }) {
  const [showQuiet, setShowQuiet] = useState(false)
  const groups = useMemo(() => {
    const m = new Map<string, DirectoryAgent[]>()
    for (const a of agents) {
      const k = a.folder ?? a.project ?? 'Other'
      m.set(k, [...(m.get(k) ?? []), a])
    }
    return [...m.entries()].map(([repo, list]) => ({
      repo, list,
      busy: list.some(a => a.state !== 'idle'),
      attention: list.some(a => a.state === 'needs_you'),
    })).sort((a, b) => Number(b.attention) - Number(a.attention) || Number(b.busy) - Number(a.busy) || a.repo.localeCompare(b.repo))
  }, [agents])
  const active = groups.filter(g => g.busy)
  const quiet = groups.filter(g => !g.busy)
  const list = showQuiet ? groups : active

  return (
    <>
      <div className="aw-repo-grid">
        {list.map(g => (
          <div key={g.repo} className={`aw-tile aw-repo${g.attention ? ' is-attention' : ''}`} style={{ '--hue': g.list[0].hue } as CSSProperties}>
            <div className="aw-repo-head">
              <span className="aw-swatch" />
              <span className="aw-mono aw-strong">{g.repo}</span>
              <span className="aw-dim aw-small aw-push-right">{g.list[0].project ?? ''}</span>
            </div>
            {g.list.map(a => (
              <button key={a.path} type="button" className="aw-repo-row" onClick={() => onOpen(a.path)}>
                <span className="aw-repo-kind">{kindLabel(a)}</span>
                <span className={`aw-dot state-${a.state}`} aria-hidden="true" />
                <span className={`aw-repo-text state-${a.state}`}>
                  {a.state === 'needs_you' ? `${a.open_questions} question${a.open_questions === 1 ? '' : 's'} for you`
                    : a.state === 'working' ? (a.current_work ?? 'Working')
                    : a.state === 'queued' ? 'Queued'
                    : a.last_activity ? `Last run ${relativeTime(a.last_activity)} ago`.replace('now ago', 'just now') : 'Nothing queued'}
                </span>
              </button>
            ))}
          </div>
        ))}
      </div>
      {quiet.length > 0 && (
        <div className="aw-dim aw-small">
          {showQuiet ? '' : `${quiet.length} quiet repo${quiet.length === 1 ? '' : 's'} hidden. `}
          <button type="button" className="aw-link" onClick={() => setShowQuiet(s => !s)}>{showQuiet ? 'Hide quiet repos' : 'Show all'}</button>
        </div>
      )}
      {list.length === 0 && quiet.length === 0 && <div className="aw-empty">No coding agents.</div>}
    </>
  )
}

function kindLabel(a: DirectoryAgent): string {
  const leaf = (a.relative_path ?? a.path).split('/').filter(Boolean).pop() ?? a.name
  const words: Record<string, string> = { plan: 'Plans', planning: 'Plans', execute: 'Builds', execution: 'Builds', pipeline: 'Pipeline', review: 'Reviews' }
  return words[leaf.toLowerCase()] ?? a.name
}

function CategoryManager({ categories, onChanged }: { categories: AgentCategory[]; onChanged: () => void }) {
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const run = async (fn: () => Promise<unknown>) => {
    setError(null)
    try { await fn(); onChanged() } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }
  return (
    <section className="aw-tile aw-manage" aria-label="Manage categories">
      {categories.map(c => (
        <div key={c.id} className="aw-manage-row">
          <input
            className="aw-input"
            defaultValue={c.name}
            aria-label={`Rename ${c.name}`}
            onBlur={e => { const v = e.target.value.trim(); if (v && v !== c.name) void run(() => updateAgentCategory(c.id, { name: v })) }}
          />
          {c.is_primary
            ? <span className="aw-pill">★ Primary</span>
            : <button type="button" className="aw-btn ghost" onClick={() => void run(() => updateAgentCategory(c.id, { is_primary: true }))}>Make primary</button>}
          {!c.is_primary && (
            <button type="button" className="aw-btn ghost danger" onClick={() => void run(() => deleteAgentCategory(c.id))}>Delete</button>
          )}
        </div>
      ))}
      <form className="aw-manage-row" onSubmit={e => { e.preventDefault(); const v = name.trim(); if (v) void run(async () => { await createAgentCategory(v); setName('') }) }}>
        <input className="aw-input" placeholder="New category" value={name} onChange={e => setName(e.target.value)} aria-label="New category name" />
        <button type="submit" className="aw-btn primary" disabled={!name.trim()}>Add</button>
      </form>
      <div className="aw-dim aw-small">Deleting a category moves its agents back to the default: coding agents to Coding, the rest to the primary category.</div>
      {error && <div className="aw-error" role="alert">{error}</div>}
    </section>
  )
}
