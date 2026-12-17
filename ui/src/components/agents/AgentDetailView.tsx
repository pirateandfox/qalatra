import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { updateAgentProfile, type AgentProfilePatch, type DirectoryAgent } from '../../api'
import AgentAvatar from './AgentAvatar'
import StateBadge from './StateBadge'
import LocationBadge from './LocationBadge'
import QuestionCard from './QuestionCard'
import ConversationList from './ConversationList'
import ConversationView from './ConversationView'
import { relativeTime, useAgentDirectory, useQuestions } from './useAgentWorkspace'
import { getNudgeHours } from './agentIdentity'
import { imageToAvatar } from './avatarImage'
import './AgentWorkspace.css'

// The avatar ladder from server/agent-profiles.js AGENT_HUES.
const HUES = ['#a77bff', '#5aa6ff', '#38bdf8', '#3ccf91', '#a3e635', '#f5b544', '#ff8a5c', '#f472b6', '#94a3b8']

interface Props {
  agentPath: string
  onBack: () => void
  onSelectTask?: (taskId: string) => void
  /** Open straight onto one of this agent's conversations (from Questions, say). */
  initialConversationId?: string | null
  /** Open a conversation in Chats instead of inside this page. */
  onOpenConversation?: (conversationId: string) => void
}

const JOB_STATUS: Record<string, string> = {
  running: 'Working', queued: 'Queued', done: 'Done', failed: 'Failed', timed_out: 'Timed out',
  orphaned: 'Interrupted', cancelled: 'Cancelled', launch_failed: 'Could not start',
}

export default function AgentDetailView({ agentPath, onBack, onSelectTask, initialConversationId = null, onOpenConversation }: Props) {
  const [conversationId, setConversationId] = useState<string | null>(initialConversationId)
  const { directory, error, refresh } = useAgentDirectory(agentPath)
  const { questions, refresh: refreshQuestions } = useQuestions({ status: 'open,answered', agentPath })
  const [editing, setEditing] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const agent = directory?.agents[0] ?? null
  const categories = directory?.categories ?? []
  const category = categories.find(c => c.id === agent?.category_id)

  async function save(patch: AgentProfilePatch) {
    setSaveError(null)
    try { await updateAgentProfile(agentPath, patch); refresh() } catch (e) { setSaveError(e instanceof Error ? e.message : String(e)) }
  }

  if (error) return <div className="aw-page"><BackLink onBack={onBack} /><div className="aw-error" role="alert">Could not load this agent: {error}</div></div>
  if (!directory) return <div className="aw-page"><BackLink onBack={onBack} /><div className="aw-empty">Loading…</div></div>
  if (!agent) return <div className="aw-page"><BackLink onBack={onBack} /><div className="aw-empty">This agent is no longer in the scan. Rescan under All agents.</div></div>

  if (conversationId) {
    return <ConversationView conversationId={conversationId} agent={agent} onBack={() => { setConversationId(null); refresh() }} onSelectTask={onSelectTask} />
  }

  const open = (questions ?? []).filter(q => q.status === 'open')
  const answered = (questions ?? []).filter(q => q.status === 'answered').slice(0, 3)
  const recent = directory.recent ?? []

  return (
    <div className="aw-page" style={{ '--hue': agent.hue } as CSSProperties}>
      <BackLink onBack={onBack} label={category?.name ?? 'Agents'} />

      <section className="aw-hero">
        <AgentAvatar initials={agent.initials} hue={agent.hue} image={agent.avatar} size={88} />
        <div className="aw-hero-main">
          <div className="aw-hero-title">
            <h1 className="aw-h1">{agent.name}</h1>
            <StateBadge agent={agent} />
          </div>
          {agent.blurb && <p className="aw-hero-blurb">{agent.blurb}</p>}
          <div className="aw-chips">
            <LocationBadge />
            {category && <span className="aw-chip">{category.is_primary ? '★ ' : ''}{category.name}</span>}
            {agent.project && <span className="aw-chip">{agent.project}</span>}
            {agent.context && <span className="aw-chip">{agent.context}</span>}
            <span className="aw-chip aw-mono" title={agent.path}>{agent.relative_path ?? agent.path}</span>
          </div>
        </div>
        <div className="aw-hero-actions">
          <button type="button" className={`aw-btn soft${agent.favorite ? ' is-on' : ''}`} aria-pressed={agent.favorite} onClick={() => void save({ favorite: !agent.favorite })}>
            {agent.favorite ? '★ Favourite' : '☆ Favourite'}
          </button>
          <button type="button" className="aw-btn soft" aria-expanded={editing} onClick={() => setEditing(e => !e)}>{editing ? 'Done' : 'Edit agent'}</button>
        </div>
      </section>

      {editing && <ProfileEditor agent={agent} categories={categories} onSave={save} />}
      {saveError && <div className="aw-error" role="alert">{saveError}</div>}

      <div className="aw-columns">
        <section className="aw-col-main">
          <ConversationList agent={agent} onOpen={onOpenConversation ?? setConversationId} />

          <h2 className="aw-h2">{open.length ? `Waiting on you · ${open.length}` : 'Questions'}</h2>
          {open.length === 0 && <div className="aw-dim">Nothing waiting on you from {agent.name}.</div>}
          <div className="aw-stack">
            {open.map(q => (
              <QuestionCard key={q.id} question={q} agentName={agent.name} initials={agent.initials} hue={agent.hue}
                nudgeHours={getNudgeHours()} compact onChanged={() => { refreshQuestions(); refresh() }} />
            ))}
            {answered.map(q => (
              <QuestionCard key={q.id} question={q} agentName={agent.name} initials={agent.initials} hue={agent.hue}
                nudgeHours={getNudgeHours()} compact onChanged={refreshQuestions} />
            ))}
          </div>

          <h2 className="aw-h2">Tasks it ran</h2>
          {recent.length === 0 && <div className="aw-dim">No task runs yet. Tasks stay under Tasks; this is just the ones {agent.name} worked on.</div>}
          <div className="aw-list">
            {recent.map(j => (
              <button
                key={j.id}
                type="button"
                className="aw-list-row"
                disabled={!j.task_id || !onSelectTask}
                onClick={() => j.task_id && onSelectTask?.(j.task_id)}
              >
                <span className={`aw-dot job-${j.status}`} aria-hidden="true" />
                <span className="aw-list-title">{j.task_title ?? 'Run without a task'}</span>
                <span className="aw-dim aw-small">{JOB_STATUS[j.status] ?? j.status}</span>
                <span className="aw-dim aw-small aw-list-when">{relativeTime(j.completed_at ?? j.started_at ?? j.created_at)}</span>
              </button>
            ))}
          </div>
        </section>

        <aside className="aw-col-side">
          <section className="aw-tile aw-side">
            <h2 className="aw-h3">Right now</h2>
            <Row label="Running" value={String(agent.running_jobs)} />
            <Row label="Queued" value={String(agent.queued_jobs)} />
            <Row label="Open questions" value={String(agent.open_questions)} />
            <Row label="Last active" value={agent.last_activity ? relativeTime(agent.last_activity) : '—'} />
            {agent.current_work && <div className="aw-dim aw-small">Working on: {agent.current_work}</div>}
          </section>
          <section className="aw-tile aw-side">
            <h2 className="aw-h3">Where it lives</h2>
            <div className="aw-mono aw-small aw-wrap">{agent.path}</div>
            <Row label="Coding agent" value={agent.coding ? 'Yes' : 'No'} />
            {agent.scanned_name !== agent.name && <Row label="Name in agent.config" value={agent.scanned_name} />}
          </section>
          <section className="aw-tile aw-side">
            <label className="aw-check">
              <input type="checkbox" checked={agent.hidden} onChange={e => void save({ hidden: e.target.checked })} />
              Hide from the Agents screen
            </label>
            <div className="aw-dim aw-small">Hidden agents still run and can still ask questions.</div>
          </section>
        </aside>
      </div>
    </div>
  )
}

function BackLink({ onBack, label = 'Agents' }: { onBack: () => void; label?: string }) {
  return <button type="button" className="aw-back" onClick={onBack}>‹ {label}</button>
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="aw-row"><span className="aw-dim">{label}</span><span>{value}</span></div>
}

function ProfileEditor({ agent, categories, onSave }: {
  agent: DirectoryAgent
  categories: { id: string; name: string }[]
  onSave: (patch: AgentProfilePatch) => Promise<void>
}) {
  const [name, setName] = useState(agent.name)
  const [blurb, setBlurb] = useState(agent.blurb ?? '')
  const [wrapUp, setWrapUp] = useState(agent.wrap_up_prompt ?? '')
  useEffect(() => { setName(agent.name); setBlurb(agent.blurb ?? ''); setWrapUp(agent.wrap_up_prompt ?? '') }, [agent.path]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section className="aw-tile aw-editor" aria-label="Edit agent">
      <label className="aw-field">
        <span>Name</span>
        <input className="aw-input" value={name} onChange={e => setName(e.target.value)}
          onBlur={() => { if (name.trim() !== agent.name) void onSave({ display_name: name.trim() || null }) }} />
      </label>
      <label className="aw-field">
        <span>What it does</span>
        <input className="aw-input" value={blurb} placeholder="One line, in plain words" onChange={e => setBlurb(e.target.value)}
          onBlur={() => { if (blurb.trim() !== (agent.blurb ?? '')) void onSave({ blurb: blurb.trim() || null }) }} />
      </label>
      <label className="aw-field">
        <span>Category</span>
        <select className="aw-input" value={agent.category_chosen ? agent.category_id ?? '' : ''}
          onChange={e => void onSave({ category_id: e.target.value || null })}>
          <option value="">Automatic ({categories.find(c => c.id === agent.category_id)?.name ?? '—'})</option>
          {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <label className="aw-field aw-field-wide">
        <span>Close routine (sent when you close a conversation)</span>
        <textarea className="aw-input" rows={2} value={wrapUp}
          placeholder="Is anything left hanging we haven't discussed? If not, commit all your work and make sure everything is synced."
          onChange={e => setWrapUp(e.target.value)}
          onBlur={() => { if (wrapUp.trim() !== (agent.wrap_up_prompt ?? '')) void onSave({ wrap_up_prompt: wrapUp.trim() || null }) }} />
      </label>
      <AvatarField agent={agent} onSave={onSave} />
      <div className="aw-field">
        <span>Colour</span>
        <div className="aw-swatches" role="radiogroup" aria-label="Avatar colour">
          {HUES.map(h => (
            <button key={h} type="button" role="radio" aria-checked={agent.hue === h} aria-label={h}
              className={`aw-swatch-btn${agent.hue === h ? ' is-on' : ''}`} style={{ background: h }}
              onClick={() => void onSave({ hue: h })} />
          ))}
          <button type="button" className="aw-btn ghost" onClick={() => void onSave({ hue: null })}>Reset</button>
        </div>
      </div>
    </section>
  )
}

function AvatarField({ agent, onSave }: { agent: DirectoryAgent; onSave: (patch: AgentProfilePatch) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  async function pick(file: File | undefined) {
    if (!file) return
    setError(null)
    try { await onSave({ avatar: await imageToAvatar(file) }) } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }
  return (
    <div className="aw-field">
      <span>Picture</span>
      <div className="aw-avatar-field">
        <AgentAvatar initials={agent.initials} hue={agent.hue} image={agent.avatar} size={48} tilt={false} />
        <button type="button" className="aw-btn soft" onClick={() => picker.current?.click()}>{agent.avatar ? 'Change picture' : 'Upload picture'}</button>
        {agent.avatar && <button type="button" className="aw-btn ghost" onClick={() => void onSave({ avatar: null })}>Use initials</button>}
        <input ref={picker} type="file" accept="image/*" hidden onChange={e => { void pick(e.target.files?.[0]); e.target.value = '' }} />
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
    </div>
  )
}
