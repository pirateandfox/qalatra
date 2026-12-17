import { useEffect, useState, useRef, useCallback } from 'react'
import { RRule } from 'rrule'
import type { RelatedTask, Task, Subtask } from '../types/task'
import RecurrencePicker from './RecurrencePicker'
import PlatformIcon from './PlatformIcon'
import CompletionControls from './CompletionControls'
import { api, updateTask, fetchTask, fetchSubtasks, fetchAttachments, fetchAgents, deleteAttachment, uploadAttachment, openAttachmentFile, subscribeServerEvents, queueAgentJob, fetchAgentJobs, fetchNotes, addNote, fetchProjects, createProjectExplicit, markReviewed, textFileExists, type Agent, type AgentJob, type Note, type Project } from '../api'
import type { Attachment } from '../types/task'
import { PRIORITY_COLORS } from '../lib/constants'
import { useContexts } from '../lib/ContextsProvider'
import ClaudeProfileSelect from './agents/ClaudeProfileSelect'
import { profileLabel, useServerAgents } from './agents/useServerRuntimes'
import { openInEditor } from './agents/openChatPath'
import './DetailPanel.css'

const TIME_ESTIMATE_PRESETS = [15, 30, 60, 90, 120, 240]

// The terminal resume command is CLI-specific. Jobs recorded before the runtime field, and any
// non-coding `raw` runtime, fall back to claude — which is what they were implicitly running.
function resumeCommand(job: AgentJob, agentPath?: string | null): string {
  if (!job.session_id) return ''
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  const profile = job.claude_profile ? `CLAUDE_CONFIG_DIR="$HOME"/${quote(job.claude_profile)} ` : ''
  const cmd = job.runtime === 'codex'
    ? `codex resume ${quote(job.session_id)}`
    : `${profile}claude --resume ${quote(job.session_id)}`
  return agentPath ? `cd ${quote(agentPath)} && ${cmd}\r` : `${cmd}\r`
}

const RUNTIME_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', raw: 'raw' }

function RuntimeBadge({ job }: { job: AgentJob }) {
  if (!job.runtime) return null
  return (
    <span className={`detail-job-runtime detail-job-runtime--${job.runtime}`} title={`Ran on ${RUNTIME_LABELS[job.runtime] ?? job.runtime}`}>
      {RUNTIME_LABELS[job.runtime] ?? job.runtime}{job.claude_profile && ` · ${profileLabel(job.claude_profile)}`}
    </span>
  )
}
function fmtMinutes(mins: number): string {
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m === 0 ? `${h}h` : `${h}h ${m}m`
}

function TaskIdChip({ id }: { id: string }) {
  const [copied, setCopied] = useState(false)
  function copy() {
    navigator.clipboard.writeText(id)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  return (
    <button className={`task-id-chip${copied ? ' copied' : ''}`} onClick={copy} title={`Copy task ID: ${id}`}>
      {copied ? '✓ copied' : id.slice(0, 8)}
    </button>
  )
}

function TimePicker({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const parts = value.split(':')
  const hStr = (parts[0] ?? '09').padStart(2, '0')
  const mStr = (parts[1] ?? '00').padStart(2, '0')
  const mSnap = ['00', '15', '30', '45'].includes(mStr) ? mStr : '00'
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      <select
        className="detail-select"
        disabled={disabled}
        value={hStr}
        onChange={e => onChange(`${e.target.value}:${mSnap}`)}
      >
        {Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0')).map(h => (
          <option key={h} value={h}>{h}h</option>
        ))}
      </select>
      <select
        className="detail-select"
        disabled={disabled}
        value={mSnap}
        onChange={e => onChange(`${hStr}:${e.target.value}`)}
      >
        {['00', '15', '30', '45'].map(m => (
          <option key={m} value={m}>{m}m</option>
        ))}
      </select>
    </span>
  )
}

function RelatedTaskList({ label, tasks, onOpen }: { label: string; tasks: RelatedTask[]; onOpen: (id: string) => void }) {
  if (!tasks.length) return null
  return (
    <div className="detail-related-row">
      <span className="detail-field-label">{label}</span>
      <div className="detail-related-list">
        {tasks.map(t => (
          <button
            key={t.id}
            className={`detail-related-chip ${t.status === 'done' ? 'done' : ''}`}
            onClick={() => onOpen(t.id)}
            title={t.id}
          >
            {t.title}
          </button>
        ))}
      </div>
    </div>
  )
}

interface Props {
  taskId: string | null
  onClose: () => void
  onMutate?: () => void
  onDelete?: () => void
  onSelectTask?: (id: string) => void
  terminalOpen?: boolean
  onPreview?: (filePath: string) => void
  onRunInTerminal?: (cmd: string) => void
}

function previewType(url: string): 'email' | 'md' | null {
  if (url.includes('/agents/email/output/')) return 'email'
  if (url.endsWith('.md')) return 'md'
  return null
}

interface Link {
  url: string
  label?: string
}

import { detectPlatform } from '../lib/constants'

const ENERGY_OPTIONS = ['high', 'medium', 'low', 'async'] as const
const ENERGY_LABELS: Record<string, string> = { high: '🔥 High', medium: '⚡ Med', low: '🌿 Low', async: '📬 Async' }

const TASK_TYPES = ['task', 'background', 'coding', 'reading'] as const
const TASK_TYPE_LABELS: Record<string, string> = { task: '★ Priority', background: '◐ Background', coding: '⌨ Code', reading: '📖 Reading' }

export default function DetailPanel({ taskId, onClose, onMutate, onDelete, onSelectTask, terminalOpen, onPreview, onRunInTerminal }: Props) {
  const { contexts, getColor } = useContexts()
  const [task, setTask]       = useState<Task | null>(null)
  const [subtasks, setSubtasks] = useState<Subtask[]>([])
  const [loading, setLoading] = useState(false)
  const [description, setDescription] = useState('')
  const [descDirty, setDescDirty] = useState(false)
  const [descSaved, setDescSaved] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [profileError, setProfileError] = useState<string | null>(null)
  const [latestJob, setLatestJob] = useState<AgentJob | null>(null)
  const [notes, setNotes] = useState<Note[]>([])
  const [noteInput, setNoteInput] = useState('')
  const [sendToAgent, setSendToAgent] = useState(false)
  const [sendingNote, setSendingNote] = useState(false)
  const threadEndRef = useRef<HTMLDivElement>(null)
  const [addingLink, setAddingLink] = useState(false)
  const [linkInput, setLinkInput]   = useState('')
  const [newSubtask, setNewSubtask] = useState('')
  const [agents, setAgents] = useState<Agent[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [uploading, setUploading] = useState(false)
  const [creatingProject, setCreatingProject] = useState(false)
  const [newProjectName, setNewProjectName] = useState('')
  const [tab, setTab] = useState<'overview' | 'subtasks' | 'details'>('overview')
  const dueInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const titleRef = useRef<HTMLDivElement>(null)
  const linkInputRef = useRef<HTMLInputElement>(null)
  const newProjectInputRef = useRef<HTMLInputElement>(null)

  async function patch(fields: Record<string, unknown>) {
    if (!task) return
    await updateTask(task.id, fields)
    setTask(t => t?.id === task.id ? { ...t, ...fields } : t)
    onMutate?.()
  }

  async function changeProfile(profile: string | null) {
    setSavingProfile(true)
    setProfileError(null)
    try { await patch({ claude_profile: profile }) }
    catch (err) { setProfileError(err instanceof Error ? err.message : String(err)) }
    finally { setSavingProfile(false) }
  }

  async function handleDelete() {
    if (!task) return
    if (!window.confirm(`Delete "${task.title}"? This cannot be undone.`)) return
    await api.deleteTask(task.id)
    onDelete?.()
    onClose()
  }

  useEffect(() => {
    if (taskId) {
      fetchAgents().then(setAgents)
      fetchProjects().then(setProjects)
    }
  }, [taskId])

  useEffect(() => {
    if (creatingProject) newProjectInputRef.current?.focus()
  }, [creatingProject])

  const load = useCallback(async (id: string) => {
    setLoading(true)
    setProfileError(null)
    setLatestJob(null)
    try {
      const [t, s, atts, notesList] = await Promise.all([
        fetchTask(id),
        fetchSubtasks(id),
        fetchAttachments(id),
        fetchNotes(id),
      ])
      setTask(t)
      setSubtasks(s as any)
      setAttachments(atts)
      setNotes(notesList)
      setDescription(t.description ?? '')
      setDescDirty(false)
      if (t.agent_path) {
        fetchAgentJobs(id).then(jobs => setLatestJob(jobs[0] ?? null))
      }
    } catch {
      // backend unreachable — panel will just be empty
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    setTab('overview')
    if (taskId) load(taskId)
    else setTask(null)
  }, [taskId, load])

  async function handleMarkReviewed() {
    if (!task) return
    await markReviewed(task.id)
    await load(task.id)
    onMutate?.()
  }

  useEffect(() => {
    if (!taskId) return
    const unsub = subscribeServerEvents((event: { type?: string; taskId?: string }) => {
      if (event.type === 'agent-job:complete' && event.taskId === taskId) load(taskId)
    })
    return () => unsub()
  }, [taskId, load])

  useEffect(() => {
    if (!task?.id || !latestJob || (latestJob.status !== 'queued' && latestJob.status !== 'running')) return
    const interval = setInterval(() => {
      fetchAgentJobs(task.id).then(jobs => {
        const updated = jobs[0] ?? null
        const wasRunning = latestJob.status === 'queued' || latestJob.status === 'running'
        const nowDone = !updated || (updated.status !== 'queued' && updated.status !== 'running')
        setLatestJob(updated)
        if (wasRunning && nowDone) {
          fetchNotes(task.id).then(setNotes)
          load(task.id)
          clearInterval(interval)
        }
      })
    }, 2000)
    return () => clearInterval(interval)
  }, [task?.id, latestJob?.status])

  useEffect(() => {
    if (addingLink) linkInputRef.current?.focus()
  }, [addingLink])

  async function saveTitle() {
    if (!task) return
    const title = titleRef.current?.innerText.trim()
    if (!title || title === task.title) return
    await api.updateTitle(task.id, title)
    setTask(t => t ? { ...t, title: title } : t)
    onMutate?.()
  }

  async function saveDescription() {
    if (!task || !descDirty) return
    await patch({ description })
    setDescDirty(false)
    setDescSaved(true)
    setTimeout(() => setDescSaved(false), 2000)
  }

  async function runAgent(userMessage?: string) {
    if (!task) return
    if (task.task_type === 'task') {
      const assignedAgent = agents.find(a => a.path === task.agent_path)
      if (assignedAgent?.coding) await patch({ task_type: 'coding' })
    }
    setProfileError(null)
    try { setLatestJob(await queueAgentJob(task.id, userMessage)) }
    catch (err) { setProfileError(err instanceof Error ? err.message : String(err)) }
  }

  async function sendNote() {
    if (!task || !noteInput.trim() || sendingNote || (sendToAgent && jobBusy)) return
    setSendingNote(true)
    const text = noteInput.trim()
    setNoteInput('')
    await addNote(task.id, text)
    if (sendToAgent && task.agent_path) {
      await runAgent(text)
    }
    const updated = await fetchNotes(task.id)
    setNotes(updated)
    setSendingNote(false)
    setTimeout(() => threadEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 50)
  }

  async function updateDueDate(val: string) {
    await patch({ due_date: val || null })
  }

  async function addLink() {
    if (!task || !linkInput.trim()) return
    await api.addLink(task.id, linkInput.trim())
    setLinkInput('')
    setAddingLink(false)
    load(task.id)
  }

  async function addSubtask() {
    if (!task || !newSubtask.trim()) return
    await api.createSubtask(task.id, newSubtask.trim())
    setNewSubtask('')
    load(task.id)
  }

  async function toggleSubtask(sub: Subtask) {
    const isDone = sub.status === 'done'
    if (isDone) {
      await api.uncomplete(sub.id)
    } else {
      await api.complete(sub.id)
    }
    setSubtasks(ss => ss.map(s => s.id === sub.id ? { ...s, status: isDone ? 'active' : 'done' } : s))
  }

  async function handleAttach(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file || !task) return
    setUploading(true)
    try {
      const buffer = await file.arrayBuffer()
      await uploadAttachment(task.id, file.name, file.type, Array.from(new Uint8Array(buffer)))
      const atts = await fetchAttachments(task.id)
      setAttachments(atts)
      e.target.value = ''
    } finally {
      setUploading(false)
    }
  }

  async function handleDeleteAttachment(id: string) {
    await deleteAttachment(id)
    setAttachments(a => a.filter(x => x.id !== id))
  }

  async function handleOpenAttachment(a: Attachment) {
    const { id, filename } = a
    try {
      // A Markdown file the server still has opens in Qalatra's editor, read and saved on the
      // server, so nothing is copied to this computer. Anything else (or one only in the bucket)
      // opens with this computer's default app.
      const path = a.local_path
      if (path && /\.(md|markdown)$/i.test(path) && await textFileExists(path).catch(() => false)) {
        openInEditor({ path })
        return
      }
      await openAttachmentFile(id, filename)
    } catch (e) {
      window.alert(`Couldn't open ${filename}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  function formatSize(bytes: number) {
    if (bytes < 1024) return `${bytes}B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`
  }

  const links: Link[] = (() => {
    try {
      const raw = JSON.parse(task?.links ?? '[]')
      return (raw as unknown[]).map(l => typeof l === 'string' ? { url: l } : l as Link)
    } catch { return [] }
  })()
  const hardDeadline = task?.hard_deadline === true || task?.hard_deadline === 1
  const activeBlockers = task?.blocked_by?.filter(t => t.status !== 'done') ?? []

  const assigned = agents.find(a => a.path === task?.agent_path)
  const agentName = assigned?.name ?? null
  const showProfiles = !!task?.agent_path && (assigned?.taskRuntime === 'claude' || !!task.claude_profile)
  const profiles = useServerAgents(undefined, showProfiles)?.find(a => a.id === 'claude')?.profiles

  if (!taskId) return null

  const doneSubtasks = subtasks.filter(s => s.status === 'done').length
  const history = task ? buildHistory(task.ai_context, notes) : []
  const due = task ? dueInfo(task.due_date) : null
  const jobBusy = savingProfile || latestJob?.status === 'queued' || latestJob?.status === 'running'
  const contextColor = task ? getColor(task.context ?? '') : undefined
  const serviceLinks = links.filter(l => detectPlatform(l.url).key !== 'link' && !previewType(l.url))
  const docLinks = links.filter(l => detectPlatform(l.url).key === 'link' || !!previewType(l.url))

  return (
    <div className={`detail-panel ${taskId ? 'open' : ''}`}>
      <div className="detail-inner" style={{ paddingBottom: tab === 'overview' ? 0 : terminalOpen ? 316 : 80 }}>
        <div className="detail-header">
          {task && (
            <label className="detail-context-pill" style={{ color: contextColor, background: `color-mix(in srgb, ${contextColor ?? 'var(--accent)'} 16%, transparent)` }}>
              <span className="detail-context-dot" style={{ background: contextColor }} />
              <select value={task.context ?? ''} onChange={e => patch({ context: e.target.value })} aria-label="Context">
                {contexts.map(c => <option key={c.slug} value={c.slug}>{c.label}</option>)}
              </select>
            </label>
          )}
          {task && <TaskIdChip id={task.id} />}
          <button className="detail-close" onClick={onClose} aria-label="Close">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>

        {loading && <div className="detail-loading">Loading…</div>}

        {!loading && task && (
          <>
            <div
              ref={titleRef}
              className="detail-title"
              contentEditable
              suppressContentEditableWarning
              onBlur={saveTitle}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); titleRef.current?.blur() } }}
            >
              {task.title}
            </div>

            <div className="detail-completion-row">
              <CompletionControls task={task} onChanged={() => { load(task.id); onMutate?.() }} />
            </div>

            {/* Key facts: due, priority, repeat */}
            <div className="detail-facts">
              <button
                type="button"
                className={`detail-fact ${due?.overdue ? 'is-overdue' : due?.today ? 'is-today' : ''}`}
                onClick={() => { const el = dueInputRef.current; if (el) { try { el.showPicker() } catch { el.focus() } } }}
              >
                <span className="detail-fact-label">Due</span>
                <span className="detail-fact-value">{due?.label ?? 'No date'}</span>
                <span className="detail-fact-sub">{due?.sub ?? (hardDeadline ? 'Hard deadline' : 'Pick a date')}</span>
                <input
                  ref={dueInputRef}
                  type="date"
                  className="detail-fact-hidden-input"
                  tabIndex={-1}
                  value={task.due_date ?? ''}
                  onChange={e => updateDueDate(e.target.value)}
                />
              </button>
              <label
                className="detail-fact"
                style={task.my_priority ? { background: `color-mix(in srgb, ${PRIORITY_COLORS[task.my_priority]} 13%, transparent)` } : undefined}
              >
                <span className="detail-fact-label" style={task.my_priority ? { color: PRIORITY_COLORS[task.my_priority] } : undefined}>Priority</span>
                <span className="detail-fact-value">{task.my_priority ? `P${task.my_priority}` : 'None'}</span>
                <span className="detail-fact-sub">
                  {[task.energy_required ? ENERGY_LABELS[task.energy_required]?.replace(/^\S+\s/, '') : null, task.time_estimate ? fmtMinutes(task.time_estimate) : null].filter(Boolean).join(' · ') || 'Set priority'}
                </span>
                <select
                  className="detail-fact-overlay"
                  aria-label="Priority"
                  value={task.my_priority ?? ''}
                  onChange={e => patch({ my_priority: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">None</option>
                  {[1, 2, 3, 4, 5].map(p => <option key={p} value={p}>P{p}</option>)}
                </select>
              </label>
              <button type="button" className="detail-fact" onClick={() => setTab('details')}>
                <span className="detail-fact-label">Repeats</span>
                <span className="detail-fact-value">{task.recurrence ? recurrenceLabel(task.recurrence).head : 'No'}</span>
                <span className="detail-fact-sub">{task.recurrence ? recurrenceLabel(task.recurrence).sub : 'Set a schedule'}</span>
              </button>
            </div>

            {/* Tabs */}
            <div className="detail-tabs" role="tablist">
              {([
                ['overview', 'Overview', null],
                ['subtasks', 'Subtasks', subtasks.length ? `${doneSubtasks}/${subtasks.length}` : null],
                ['details', 'Details', null],
              ] as const).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  className={`detail-tab ${tab === key ? 'active' : ''}`}
                  onClick={() => setTab(key)}
                >
                  {label}
                  {count && <span className="detail-tab-count">{count}</span>}
                </button>
              ))}
            </div>

            {tab === 'overview' && (
              <div className="detail-overview">
                <textarea
                  className="detail-description"
                  value={description}
                  placeholder="Add a description…"
                  onChange={e => { setDescription(e.target.value); setDescDirty(true); setDescSaved(false) }}
                  onBlur={saveDescription}
                  rows={Math.min(14, Math.max(3, description.split('\n').length + Math.floor(description.length / 70)))}
                />
                {(descDirty || descSaved) && (
                  <div className="detail-desc-status">
                    {descDirty
                      ? <button className="detail-save-btn" onClick={saveDescription}>Save</button>
                      : <span className="detail-notes-status">Saved ✓</span>}
                  </div>
                )}

                {/* Links and attachments */}
                <div className="detail-chips">
                  {task.source_url && (
                    <a className="detail-chip" href={task.source_url} target="_blank" rel="noreferrer">
                      <PlatformIcon url={task.source_url} size={13} />
                      {detectPlatform(task.source_url).label}
                    </a>
                  )}
                  {serviceLinks.map((l, i) => (
                    <a key={`s${i}`} className="detail-chip" href={l.url} target="_blank" rel="noreferrer">
                      <PlatformIcon url={l.url} size={13} />
                      {l.label ?? detectPlatform(l.url).label}
                    </a>
                  ))}
                  {docLinks.map((l, i) => {
                    const pt = previewType(l.url)
                    const name = l.label ?? l.url.split('/').pop() ?? l.url
                    return pt ? (
                      <button key={`d${i}`} type="button" className="detail-chip" onClick={() => onPreview?.(l.url)} title={l.url}>
                        {pt === 'email' ? '✉' : <FileGlyph />}{name}
                      </button>
                    ) : (
                      <a key={`d${i}`} className="detail-chip" href={l.url} target="_blank" rel="noreferrer" title={l.url}>
                        <LinkGlyph />{name}
                      </a>
                    )
                  })}
                  {attachments.map(a => (
                    <span key={a.id} className="detail-chip detail-chip--file">
                      <button type="button" onClick={() => handleOpenAttachment(a)} title={a.filename}>
                        <ClipGlyph />{a.filename}
                        {a.size_bytes != null && <span className="detail-chip-meta">{formatSize(a.size_bytes)}</span>}
                        {!a.url && !a.bucket && <span className="detail-chip-meta" title="Local only — not uploaded to cloud">local</span>}
                      </button>
                      <button type="button" className="detail-chip-x" onClick={() => handleDeleteAttachment(a.id)} aria-label={`Remove ${a.filename}`}>✕</button>
                    </span>
                  ))}
                  {addingLink ? (
                    <span className="detail-chip-add-row">
                      <input
                        ref={linkInputRef}
                        className="add-link-input"
                        placeholder="Paste URL…"
                        value={linkInput}
                        onChange={e => setLinkInput(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') addLink(); if (e.key === 'Escape') setAddingLink(false) }}
                      />
                      <button className="add-link-save" onClick={addLink}>Add</button>
                      <button className="add-link-cancel" onClick={() => setAddingLink(false)}>Cancel</button>
                    </span>
                  ) : (
                    <>
                      <button type="button" className="detail-chip detail-chip--ghost" onClick={() => setAddingLink(true)}>+ Link</button>
                      <button type="button" className="detail-chip detail-chip--ghost" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
                        {uploading ? 'Uploading…' : '+ File'}
                      </button>
                    </>
                  )}
                  <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={handleAttach} />
                </div>

                {((task.blocked_by?.length ?? 0) > 0 || (task.blocks?.length ?? 0) > 0) && (
                  <div className={`detail-dependencies ${activeBlockers.length > 0 ? 'blocked' : ''}`}>
                    <RelatedTaskList label="Blocked by" tasks={task.blocked_by ?? []} onOpen={id => onSelectTask?.(id)} />
                    <RelatedTaskList label="Blocking" tasks={task.blocks ?? []} onOpen={id => onSelectTask?.(id)} />
                  </div>
                )}

                {/* History: agent events + notes, oldest first, read down like a chat */}
                <div className="detail-history-head"><span>History</span></div>
                {history.length === 0 && !latestJob && (
                  <div className="detail-history-empty">Nothing yet. Notes you add and what agents report on this task show up here.</div>
                )}
                <div className="detail-history">
                  {history.map((h, i) => h.kind === 'event' ? (
                    <div key={`e${i}`} className="history-event">
                      <span className="history-event-date">{fmtHistoryDate(h.at)}</span>
                      <span className="history-event-text">{h.text}</span>
                    </div>
                  ) : (
                    <div key={`n${h.id}`} className={`history-msg history-msg--${h.author}`}>
                      <span className="history-avatar">{h.author === 'agent' ? (agentName ?? 'A').charAt(0).toUpperCase() : 'Me'}</span>
                      <div className="history-msg-col">
                        <div className="history-msg-meta">{h.author === 'agent' ? (agentName ?? 'Agent') : 'You'} · {fmtHistoryDate(h.at)}</div>
                        <div className="history-msg-body">{h.text}</div>
                      </div>
                    </div>
                  ))}
                  {profileError && <div role="alert" className="detail-agent-error">{profileError}</div>}
                  {latestJob && <JobStatus job={latestJob} agentPath={task.agent_path} onRunInTerminal={onRunInTerminal} />}
                </div>
                <div ref={threadEndRef} />

                <div className="detail-composer" style={{ bottom: terminalOpen ? 316 : 0 }}>
                  <textarea
                    className="detail-composer-input"
                    value={noteInput}
                    onChange={e => setNoteInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendNote() }}
                    placeholder={task.agent_path && sendToAgent ? `Message ${agentName ?? 'the agent'}… (⌘↵)` : 'Add a note… (⌘↵)'}
                    rows={noteInput.includes('\n') || noteInput.length > 60 ? 3 : 1}
                  />
                  {task.agent_path && (
                    <label className="detail-composer-toggle" title="Also send this to the agent and run it on this task">
                      <input type="checkbox" checked={sendToAgent} onChange={e => setSendToAgent(e.target.checked)} />
                      Agent
                    </label>
                  )}
                  <button className="detail-composer-send" onClick={sendNote} disabled={!noteInput.trim() || sendingNote || (sendToAgent && jobBusy)}>
                    {sendingNote ? '…' : 'Send'}
                  </button>
                </div>
              </div>
            )}

            {tab === 'subtasks' && (
              <div className="detail-subtasks">
                {subtasks.map(sub => (
                  <div key={sub.id} className={`detail-subtask-row ${sub.status === 'done' ? 'done' : ''}`}>
                    <button className={`subtask-check ${sub.status === 'done' ? 'checked' : ''}`} onClick={() => toggleSubtask(sub)} aria-label={sub.status === 'done' ? 'Mark not done' : 'Complete'}>
                      {sub.status === 'done' ? '✓' : ''}
                    </button>
                    <span className={`subtask-title ${sub.status === 'done' ? 'strikethrough' : ''}`}>{sub.title}</span>
                  </div>
                ))}
                <div className="add-subtask-row">
                  <input
                    className="add-subtask-input"
                    placeholder="Add a subtask…"
                    value={newSubtask}
                    onChange={e => setNewSubtask(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') addSubtask() }}
                  />
                  <button className="add-subtask-btn" onClick={addSubtask} aria-label="Add subtask">+</button>
                </div>
              </div>
            )}

            {tab === 'details' && (
              <div className="detail-fields">
                <div className="detail-field-row">
                  <span className="detail-field-label">Energy</span>
                  <div className="detail-pill-group">
                    {ENERGY_OPTIONS.map(e => (
                      <button key={e} className={`detail-pill ${task.energy_required === e ? 'active' : ''}`} onClick={() => patch({ energy_required: task.energy_required === e ? null : e })}>{ENERGY_LABELS[e]}</button>
                    ))}
                  </div>
                </div>

                <div className="detail-field-row">
                  <span className="detail-field-label">Estimate</span>
                  <div className="detail-pill-group">
                    {TIME_ESTIMATE_PRESETS.map(mins => (
                      <button key={mins} className={`detail-pill ${task.time_estimate === mins ? 'active' : ''}`} onClick={() => patch({ time_estimate: task.time_estimate === mins ? null : mins })}>{fmtMinutes(mins)}</button>
                    ))}
                  </div>
                </div>

                {task.task_type !== 'event' && task.task_type !== 'reminder' && (
                  <div className="detail-field-row">
                    <span className="detail-field-label">Type</span>
                    <div className="detail-pill-group">
                      {TASK_TYPES.map(t => (
                        <button key={t} className={`detail-pill ${task.task_type === t ? 'active' : ''}`} onClick={() => { if (task.task_type !== t) patch({ task_type: t }) }}>{TASK_TYPE_LABELS[t]}</button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="detail-field-row">
                  <span className="detail-field-label">Project</span>
                  {creatingProject ? (
                    <div style={{ display: 'flex', gap: 4, flex: 1 }}>
                      <input
                        ref={newProjectInputRef}
                        className="detail-inline-input"
                        value={newProjectName}
                        onChange={e => setNewProjectName(e.target.value)}
                        placeholder="New project name…"
                        onKeyDown={async e => {
                          if (e.key === 'Enter' && newProjectName.trim()) {
                            const name = newProjectName.trim()
                            await createProjectExplicit(name)
                            await patch({ project: name })
                            setProjects(ps => [...ps, { name, archived: 0, created_at: new Date().toISOString(), is_repo: 0, context: null }].sort((a, b) => a.name.localeCompare(b.name)))
                            setCreatingProject(false)
                            setNewProjectName('')
                          }
                          if (e.key === 'Escape') { setCreatingProject(false); setNewProjectName('') }
                        }}
                      />
                      <button className="detail-due-clear" onClick={() => { setCreatingProject(false); setNewProjectName('') }}>✕</button>
                    </div>
                  ) : (
                    <select
                      className="detail-select"
                      value={task.project ?? ''}
                      onChange={e => {
                        if (e.target.value === '__new__') { setNewProjectName(''); setCreatingProject(true); return }
                        patch({ project: e.target.value || null })
                      }}
                    >
                      <option value="">None</option>
                      {(() => {
                        const repos = projects.filter(p => p.is_repo === 1).sort((a, b) => a.name.localeCompare(b.name))
                        const regular = projects.filter(p => p.is_repo !== 1).sort((a, b) => a.name.localeCompare(b.name))
                        return (
                          <>
                            {repos.length > 0 && <optgroup label="Code Repos">{repos.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}</optgroup>}
                            {regular.length > 0 && <optgroup label="Projects">{regular.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}</optgroup>}
                          </>
                        )
                      })()}
                      <option value="__new__">+ Create new project…</option>
                    </select>
                  )}
                </div>

                {agents.length > 0 && (
                  <div className="detail-field-row">
                    <span className="detail-field-label">Agent</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                      <select
                        className="detail-select"
                        value={task.agent_path ?? ''}
                        disabled={savingProfile}
                        onChange={e => { patch({ agent_path: e.target.value || null, claude_profile: null }); setProfileError(null); setLatestJob(null) }}
                      >
                        <option value="">None</option>
                        {(() => {
                          const filtered = agents.filter(a => {
                            if (!a.context) return true
                            if (a.context !== task.context) return false
                            if (!a.project) return true
                            return a.project === task.project
                          })
                          const contextWide = filtered.filter(a => !a.project).sort((a, b) => a.name.localeCompare(b.name))
                          const projectSpecific = filtered.filter(a => !!a.project).sort((a, b) => a.name.localeCompare(b.name))
                          const opt = (a: Agent) => <option key={a.path} value={a.path} title={a.description ?? undefined}>{a.name}</option>
                          return (
                            <>
                              {contextWide.length > 0 && projectSpecific.length > 0
                                ? <optgroup label={task.context ?? 'Context'}>{contextWide.map(opt)}</optgroup>
                                : contextWide.map(opt)}
                              {projectSpecific.length > 0 && contextWide.length > 0
                                ? <optgroup label={task.project ?? 'Project'}>{projectSpecific.map(opt)}</optgroup>
                                : projectSpecific.map(opt)}
                            </>
                          )
                        })()}
                      </select>
                      {task.agent_path && (
                        <button className="detail-run-btn" onClick={() => runAgent()} disabled={jobBusy} title="Run agent with this task">
                          {jobBusy ? '…' : '▶ Run'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {showProfiles && <ClaudeProfileSelect layout="task" profiles={profiles} value={task.claude_profile}
                  onChange={changeProfile} disabled={savingProfile} />}
                {profileError && <div role="alert" className="detail-agent-error">{profileError}</div>}
                {task.agent_path && (
                  <div className="detail-field-row">
                    <span className="detail-field-label">Mode</span>
                    <select className="detail-select" value={task.agent_resume ? 'conversational' : 'oneoff'} onChange={e => patch({ agent_resume: e.target.value === 'conversational' ? 1 : 0 })}>
                      <option value="conversational">Conversational (resume session)</option>
                      <option value="oneoff">One-off (fresh run each time)</option>
                    </select>
                  </div>
                )}
                {task.agent_path && (
                  <div className="detail-field-row">
                    <span className="detail-field-label">Auto-run</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                        <input type="checkbox" checked={!!task.agent_autorun} onChange={e => patch({ agent_autorun: e.target.checked ? 1 : 0 })} />
                        Run when due at
                      </label>
                      <TimePicker value={task.agent_autorun_time ?? '09:00'} disabled={!task.agent_autorun} onChange={v => patch({ agent_autorun_time: v })} />
                    </div>
                  </div>
                )}

                <div className="detail-field-row">
                  <span className="detail-field-label">Start</span>
                  <div className="detail-meta-item">
                    <input type="date" className="detail-due-input" value={task.start_date ?? ''} onChange={e => patch({ start_date: e.target.value || null })} />
                    {task.start_date && <button className="detail-due-clear" onClick={() => patch({ start_date: null })}>✕</button>}
                  </div>
                </div>
                <div className="detail-field-row">
                  <span className="detail-field-label">Due</span>
                  <div className="detail-meta-item detail-date-controls">
                    <input type="date" className="detail-due-input" value={task.due_date ?? ''} onChange={e => updateDueDate(e.target.value)} />
                    {task.due_date && <button className="detail-due-clear" onClick={() => updateDueDate('')}>✕</button>}
                    <label className={`detail-hard-deadline-toggle ${hardDeadline ? 'active' : ''}`}>
                      <input type="checkbox" checked={hardDeadline} onChange={e => patch({ hard_deadline: e.target.checked ? 1 : 0 })} />
                      Hard deadline
                    </label>
                  </div>
                </div>

                <div className="detail-field-row detail-field-row--top">
                  <span className="detail-field-label">Repeats</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <RecurrencePicker taskId={task.id} current={task.recurrence} onChange={r => { setTask(t => t ? { ...t, recurrence: r } : t); onMutate?.() }} />
                  </div>
                </div>
                {task.recurrence && (
                  <div className="detail-field-row">
                    <span className="detail-field-label">If missed</span>
                    <select className="detail-select" value={task.missed_occurrence === 'skip' ? 'skip' : 'keep'} onChange={e => patch({ missed_occurrence: e.target.value === 'skip' ? 'skip' : null })}>
                      <option value="keep">Keep until done</option>
                      <option value="skip">Skip to next</option>
                    </select>
                  </div>
                )}

                <div className="detail-field-row">
                  <span className="detail-field-label">Reviewed</span>
                  <div className="detail-meta-item">
                    <span className={`detail-review-chip ${task.stale ? 'stale' : ''}`}>
                      {task.last_reviewed_at ? task.last_reviewed_at.slice(0, 10) : 'Never'}
                      {task.stale && task.stale_days != null ? ` · ${task.stale_days}d` : ''}
                    </span>
                    <button className="detail-reviewed-btn" onClick={handleMarkReviewed}>Mark reviewed</button>
                  </div>
                </div>

                <div className="detail-danger">
                  <button className="detail-delete-btn" onClick={handleDelete}>Delete task</button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

type HistoryItem =
  | { kind: 'event'; at: string; text: string }
  | { kind: 'note'; at: string; text: string; id: string | number; author: string }

/** ai_context entries ("[date] text", continuation lines belong to the entry above) merged with notes, oldest first. */
function buildHistory(aiContext: string | null | undefined, notes: Note[]): HistoryItem[] {
  const items: HistoryItem[] = []
  let cur: { at: string; text: string } | null = null
  for (const line of (aiContext ?? '').split('\n')) {
    const m = line.match(/^\[(.+?)\]\s*(.*)$/)
    if (m) {
      if (cur) items.push({ kind: 'event', ...cur })
      cur = { at: m[1], text: m[2] }
    } else if (cur && line.trim()) {
      cur.text += '\n' + line
    }
  }
  if (cur) items.push({ kind: 'event', ...cur })
  for (const n of notes) items.push({ kind: 'note', at: n.created_at, text: n.body, id: n.id, author: n.author })
  const key = (s: string) => s.replace(' ', 'T')
  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => key(a.it.at) < key(b.it.at) ? -1 : key(a.it.at) > key(b.it.at) ? 1 : a.i - b.i)
    .map(x => x.it)
}

function fmtHistoryDate(at: string): string {
  const d = new Date(at.length <= 10 ? at + 'T12:00:00' : at.replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return at
  const date = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return at.length <= 10 ? date : `${date}, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
}

function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function dueInfo(dueDate: string | null | undefined): { label: string; sub: string; overdue: boolean; today: boolean } | null {
  if (!dueDate) return null
  const today = localToday()
  const day = dueDate.slice(0, 10)
  const days = Math.round((new Date(day + 'T12:00:00').getTime() - new Date(today + 'T12:00:00').getTime()) / 86400000)
  const label = new Date(day + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (days < 0) return { label, sub: `${-days} day${days === -1 ? '' : 's'} overdue`, overdue: true, today: false }
  if (days === 0) return { label, sub: 'Today', overdue: false, today: true }
  if (days === 1) return { label, sub: 'Tomorrow', overdue: false, today: false }
  return { label, sub: `In ${days} days`, overdue: false, today: false }
}

const LEGACY_RRULES: Record<string, string> = {
  daily: 'FREQ=DAILY',
  weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
  weekly: 'FREQ=WEEKLY',
  monthly: 'FREQ=MONTHLY',
}

function recurrenceLabel(rrule: string): { head: string; sub: string } {
  const s = LEGACY_RRULES[rrule] ?? rrule
  const freq = /FREQ=(\w+)/.exec(s)?.[1] ?? ''
  const head = ({ DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly', YEARLY: 'Yearly' } as Record<string, string>)[freq] ?? 'Custom'
  let sub = ''
  try {
    const text = RRule.fromString('RRULE:' + s).toText()
    sub = text.charAt(0).toUpperCase() + text.slice(1)
  } catch { sub = s }
  return { head, sub }
}

function JobStatus({ job, agentPath, onRunInTerminal }: { job: AgentJob; agentPath: string | null | undefined; onRunInTerminal?: (cmd: string) => void }) {
  const resume = job.session_id
    ? <button className="detail-resume-btn" onClick={() => onRunInTerminal?.(resumeCommand(job, agentPath))} title="Resume this session in the terminal">Resume session</button>
    : null
  const label: Record<string, string> = {
    queued: '◌ Agent queued…',
    running: '⟳ Agent working…',
    done: '✓ Agent run finished',
    failed: '✕ Agent failed',
    timed_out: '⧗ Agent timed out',
    orphaned: '⟳ Interrupted by app restart',
  }
  const showResult = (job.status === 'failed' || job.status === 'timed_out' || job.status === 'orphaned') && job.result
  return (
    <div className={`history-job history-job--${job.status}`}>
      <div className="history-job-row">
        <span className="history-job-label">{label[job.status] ?? job.status}</span>
        <RuntimeBadge job={job} />
        {job.status !== 'queued' && job.status !== 'running' && resume}
      </div>
      {showResult && <pre className="detail-agent-error">{job.result}</pre>}
    </div>
  )
}

const glyph = { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
function LinkGlyph() { return <svg {...glyph}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></svg> }
function FileGlyph() { return <svg {...glyph}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg> }
function ClipGlyph() { return <svg {...glyph}><path d="M21 11l-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7" /></svg> }
