import { useState, useEffect, useCallback, useRef } from 'react'
import { fetchProjectSummaries, fetchAgentsDb, createProjectExplicit, rescanAgents, type ProjectSummary, type AgentRecord } from '../api'
import { useContexts } from '../lib/ContextsProvider'
import ProjectOverview from './ProjectOverview'
import './ProjectDashboardView.css'

interface Props {
  selectedId: string | null
  onSelect: (id: string) => void
  onMutate: () => void
  /** Open an agent (and optionally a conversation) on the Agents screen. */
  onOpenAgent?: (agentPath: string, conversationId?: string | null) => void
}

function displayContextLabel(context: string, getLabel: (slug: string) => string) {
  return context === '_none' ? 'No context' : getLabel(context)
}

function ProjectList({ onDrillIn, onShowContextAgents }: {
  onDrillIn: (name: string) => void
  onShowContextAgents: (context: string) => void
  onRefresh?: () => void
}) {
  const [summaries, setSummaries] = useState<ProjectSummary[]>([])
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [scanning, setScanning] = useState(false)
  const newInputRef = useRef<HTMLInputElement>(null)
  const { contexts, getColor, getLabel } = useContexts()

  const load = useCallback(() => {
    Promise.all([fetchProjectSummaries(), fetchAgentsDb()])
      .then(([nextSummaries, nextAgents]) => {
        setSummaries(nextSummaries)
        setAgents(nextAgents)
        setError(null)
      })
      .catch(e => setError(String(e)))
  }, [])

  useEffect(() => { load() }, [load])
  useEffect(() => { if (creating) newInputRef.current?.focus() }, [creating])

  async function handleRescan() {
    setScanning(true)
    await rescanAgents().catch(() => {})
    load()
    setScanning(false)
  }

  async function handleCreate() {
    const name = newName.trim()
    if (!name) return
    await createProjectExplicit(name)
    load()
    setCreating(false)
    setNewName('')
  }

  // Group by context
  const byContext: Record<string, ProjectSummary[]> = {}
  for (const p of summaries) {
    const ctx = p.context ?? '_none'
    if (!byContext[ctx]) byContext[ctx] = []
    byContext[ctx].push(p)
  }
  const contextAgents: Record<string, AgentRecord[]> = {}
  for (const agent of agents) {
    if (agent.project) continue
    const ctx = agent.context ?? '_none'
    if (!contextAgents[ctx]) contextAgents[ctx] = []
    contextAgents[ctx].push(agent)
  }
  const contextOrder = new Map(contexts.map((ctx, index) => [ctx.slug, index]))
  const contextKeys = [...new Set([...Object.keys(byContext), ...Object.keys(contextAgents)])]
    .sort((a, b) => {
      const ai = contextOrder.get(a)
      const bi = contextOrder.get(b)
      if (ai !== undefined || bi !== undefined) return (ai ?? 9999) - (bi ?? 9999)
      return displayContextLabel(a, getLabel).localeCompare(displayContextLabel(b, getLabel))
    })

  if (error) return <div className="empty-state" style={{ color: '#e55', fontFamily: 'monospace', fontSize: 12 }}>Error: {error}</div>

  return (
    <div className="project-list">
      <div className="screen-head">
        <h1 className="screen-title">Projects <span className="count">{summaries.length}</span></h1>
        {!creating && (
          <div className="screen-head-actions">
            <button className="btn-soft" onClick={handleRescan} disabled={scanning} title="Scan for agent folders again">
              {scanning ? 'Scanning…' : '↻ Rescan agents'}
            </button>
            <button className="btn-primary" onClick={() => setCreating(true)}>+ New project</button>
          </div>
        )}
      </div>
      {creating && <div className="proj-list-toolbar">
        {(
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flex: 1 }}>
            <input
              ref={newInputRef}
              className="soft-input"
              style={{ flex: 1 }}
              value={newName}
              onChange={e => setNewName(e.target.value)}
              placeholder="Project name…"
              onKeyDown={e => {
                if (e.key === 'Enter') handleCreate()
                if (e.key === 'Escape') { setCreating(false); setNewName('') }
              }}
            />
            <button className="btn-primary" onClick={handleCreate}>Add</button>
            <button className="btn-soft" onClick={() => { setCreating(false); setNewName('') }}>Cancel</button>
          </div>
        )}
      </div>}

      {!summaries.length && agents.length === 0 && !creating && <div className="empty-state">No projects yet.</div>}

      {contextKeys.map(ctx => {
        const projects = byContext[ctx] ?? []
        const unregisteredAgents = contextAgents[ctx] ?? []
        const color = getColor(ctx)
        const label = displayContextLabel(ctx, getLabel)
        return (
          <div key={ctx} className="project-list-group">
            <div className="project-list-ctx">
              <span className="ctx-dot" style={{ background: color }} />
              {label}
            </div>
            {unregisteredAgents.length > 0 && (
              <button className="project-list-row project-list-agent-row" onClick={() => onShowContextAgents(ctx)}>
                <span className="project-list-name">
                  Unregistered agents
                  <span className="proj-unregistered-hint">No project assigned</span>
                </span>
                <span className="project-list-counts">
                  <span className="proj-pill pill-agent">
                    {unregisteredAgents.length} {unregisteredAgents.length === 1 ? 'agent' : 'agents'}
                  </span>
                </span>
                <span className="project-list-arrow">›</span>
              </button>
            )}
            {projects.map(p => (
              <button key={p.name} className="project-list-row" onClick={() => onDrillIn(p.name)}>
                <span className="project-list-name">
                  {p.name}
                  {p.isRepo && <span className="proj-repo-badge">&lt;/&gt;</span>}
                </span>
                <span className="project-list-counts">
                  {p.agentCount > 0 && <span className="proj-pill pill-agent">{p.agentCount} {p.agentCount === 1 ? 'agent' : 'agents'}</span>}
                  {p.activeCount > 0 && <span className="proj-pill pill-active">{p.activeCount} active</span>}
                  {p.codingCount > 0 && <span className="proj-pill pill-code">{p.codingCount} code</span>}
                  {p.backlogCount > 0 && <span className="proj-pill pill-backlog">{p.backlogCount} backlog</span>}
                  {p.activeCount === 0 && p.codingCount === 0 && p.backlogCount === 0 && (
                    <span className="proj-pill pill-empty">no open tasks</span>
                  )}
                </span>
                <span className="project-list-arrow">›</span>
              </button>
            ))}
          </div>
        )
      })}
    </div>
  )
}

function AgentsSection({ agents }: { agents: AgentRecord[] }) {
  return (
    <div className="proj-detail-section">
      <div className="proj-detail-toggle" style={{ cursor: 'default' }}>
        <span>▾</span>
        <span>Agents</span>
        <span className="count">{agents.length}</span>
      </div>
      {agents.length === 0 ? (
        <div style={{ padding: '8px 20px', color: 'var(--muted)', fontSize: 12 }}>No agents configured for this project.</div>
      ) : (
        <div style={{ padding: '4px 0 8px' }}>
          {agents.map(a => (
            <div key={a.path} className="proj-agent-row">
              <span className="proj-agent-name">{a.name}</span>
              {a.coding === 1 && <span className="proj-pill pill-code" style={{ fontSize: 10 }}>coding</span>}
              {a.description && <span className="proj-agent-desc">{a.description}</span>}
              <span className="proj-agent-path" title={a.path}>{a.relative_path ?? a.path}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ContextAgentsView({ context, onBack }: { context: string; onBack: () => void }) {
  const [agents, setAgents] = useState<AgentRecord[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { getLabel, getColor } = useContexts()

  const load = useCallback(() => {
    fetchAgentsDb()
      .then(rows => {
        setAgents(rows.filter(agent => !agent.project && (agent.context ?? '_none') === context))
        setError(null)
      })
      .catch(e => setError(String(e)))
  }, [context])

  useEffect(() => { load() }, [load])

  const label = displayContextLabel(context, getLabel)
  const color = getColor(context)

  return (
    <div className="proj-detail">
      <div className="proj-detail-header">
        <button className="proj-back-btn" onClick={onBack}>‹ Projects</button>
        <div className="proj-detail-title" style={{ flex: 1 }}>
          <span className="proj-name">Unregistered agents</span>
          <span className="proj-ctx-pill" style={{ background: `color-mix(in srgb, ${color} 16%, transparent)`, color }}>
            {label}
          </span>
        </div>
      </div>

      <div className="proj-context-agent-note">
        Agents in this context with no project assigned.
      </div>

      {error ? (
        <div className="empty-state" style={{ color: '#e55', fontFamily: 'monospace', fontSize: 12 }}>Error: {error}</div>
      ) : agents === null ? (
        <div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading…</div>
      ) : (
        <AgentsSection agents={agents} />
      )}
    </div>
  )
}

export default function ProjectDashboardView({ selectedId, onSelect, onMutate, onOpenAgent }: Props) {
  const [drillTarget, setDrillTarget] = useState<
    { type: 'project'; name: string } |
    { type: 'context-agents'; context: string } |
    null
  >(null)

  // The project overview is a full-width page like the Agents screen; the list views keep the task column.
  if (drillTarget?.type === 'project') {
    return (
      <ProjectOverview
        name={drillTarget.name}
        onOpenAgent={onOpenAgent}
        selectedId={selectedId}
        onSelect={onSelect}
        onMutate={onMutate}
        onBack={() => setDrillTarget(null)}
        onRename={newName => setDrillTarget({ type: 'project', name: newName })}
      />
    )
  }

  return (
    <div className="task-list-container">
      {drillTarget?.type === 'context-agents'
        ? <ContextAgentsView
            context={drillTarget.context}
            onBack={() => setDrillTarget(null)}
          />
        : <ProjectList
            onDrillIn={name => setDrillTarget({ type: 'project', name })}
            onShowContextAgents={context => setDrillTarget({ type: 'context-agents', context })}
          />
      }
    </div>
  )
}
