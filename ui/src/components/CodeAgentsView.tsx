import { useState, useEffect, useCallback } from 'react'
import { fetchCodingTasks, fetchActiveAgentJobs, fetchAgents, type ActiveAgentJob } from '../api'
import type { Task } from '../types/task'
import TaskRow from './TaskRow'
import './TaskList.css'

interface Props {
  selectedId: string | null
  onSelect: (id: string) => void
  onMutate: () => void
  refreshToken?: number
  /** Open a chat (Agents screen) for a running chat turn. */
  onOpenChat?: (agentPath: string, conversationId: string) => void
}

function since(at: string | null): string {
  if (!at) return ''
  const t = new Date(at.includes('T') ? at : at.replace(' ', 'T') + 'Z').getTime()
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000))
  return mins < 1 ? 'just now' : mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`
}

export default function CodeAgentsView({ selectedId, onSelect, onMutate, refreshToken, onOpenChat }: Props) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [jobs, setJobs] = useState<ActiveAgentJob[]>([])
  const [agentNames, setAgentNames] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const [data, active] = await Promise.all([fetchCodingTasks(), fetchActiveAgentJobs().catch(() => [] as ActiveAgentJob[])])
      setTasks(data)
      setJobs(active)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    fetchAgents().then(list => setAgentNames(Object.fromEntries(list.map(a => [a.path, a.name])))).catch(() => {})
  }, [])
  useEffect(() => { if (refreshToken) load(true) }, [refreshToken, load])

  useEffect(() => {
    const hasActive = jobs.length > 0 || tasks.some(t => t.agent_job_status === 'queued' || t.agent_job_status === 'running')
    const interval = setInterval(() => load(true), hasActive ? 5000 : 30_000)
    return () => clearInterval(interval)
  }, [tasks, jobs, load])

  const running = tasks.filter(t => t.agent_job_status === 'running')
  const queued  = tasks.filter(t => t.agent_job_status === 'queued')
  const idle    = tasks.filter(t => t.agent_job_status !== 'running' && t.agent_job_status !== 'queued')

  if (loading) return <div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading…</div>

  const runningNow = jobs.length > 0 && (
    <section className="task-section running-now">
      <h2>Running now <span className="count">{jobs.length}</span></h2>
      <div className="running-now-list">
        {jobs.map(j => {
          const agent = agentNames[j.agent_path] ?? j.agent_path.split('/').filter(Boolean).pop() ?? 'Agent'
          const what = j.task_title ?? j.conversation_title ?? j.heartbeat_title ?? 'Agent run'
          const kind = j.task_id ? (j.task_type === 'coding' ? 'Code task' : j.task_type === 'background' ? 'Background task' : 'Priority task')
            : j.conversation_id ? 'Chat' : j.heartbeat_id ? 'Heartbeat' : 'Run'
          const open = j.task_id ? () => onSelect(j.task_id!)
            : j.conversation_id && onOpenChat ? () => onOpenChat(j.agent_path, j.conversation_id!) : undefined
          return (
            <button key={j.id} type="button" className={`running-now-row is-${j.status}`} onClick={open} disabled={!open}>
              <span className="running-now-dot" aria-hidden="true" />
              <span className="running-now-main">
                <span className="running-now-title">{what}</span>
                <span className="running-now-meta">{agent} · {kind}</span>
              </span>
              <span className="running-now-time">{j.status === 'queued' ? 'Queued' : since(j.started_at)}</span>
            </button>
          )
        })}
      </div>
    </section>
  )

  if (!tasks.length) return (
    <div className="task-list-container">
      {runningNow}
      <div className="empty-state">No background tasks.</div>
    </div>
  )

  return (
    <div className="task-list-container">
      {runningNow}
      {running.length > 0 && (
        <section className="task-section">
          <h2>Running tasks <span className="count">{running.length}</span></h2>
          {running.map(t => (
            <TaskRow key={t.id} task={t} selected={selectedId === t.id} onSelect={onSelect} onMutate={() => { load(true); onMutate() }} />
          ))}
        </section>
      )}
      {queued.length > 0 && (
        <section className="task-section">
          <h2>Queued <span className="count">{queued.length}</span></h2>
          {queued.map(t => (
            <TaskRow key={t.id} task={t} selected={selectedId === t.id} onSelect={onSelect} onMutate={() => { load(true); onMutate() }} />
          ))}
        </section>
      )}
      {idle.length > 0 && (
        <section className="task-section">
          <h2>Idle <span className="count">{idle.length}</span></h2>
          {idle.map(t => (
            <TaskRow key={t.id} task={t} selected={selectedId === t.id} onSelect={onSelect} onMutate={() => { load(true); onMutate() }} />
          ))}
        </section>
      )}
    </div>
  )
}
