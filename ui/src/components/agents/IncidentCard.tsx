import { useState, type CSSProperties } from 'react'
import { addresseeNote, answerQuestion, incidentJobLog, incidentOutcome, type Question } from '../../api'
import AgentAvatar from './AgentAvatar'
import { minutesSince, relativeTime } from './useAgentWorkspace'

interface Props {
  question: Question
  agentName: string
  initials: string
  hue: string
  nudgeHours: number
  compact?: boolean
  onChanged?: () => void
  /** Opens the task whose job failed; without it "Open the task" is not offered. */
  onSelectTask?: (taskId: string) => void
  server?: string
}

/**
 * A card Qalatra raised because an agent job failed. Plain words first, then one button per thing
 * that can be done: each press answers the card at once. The log-like detail stays collapsed.
 */
export default function IncidentCard({ question: q, agentName, initials, hue, nudgeHours, compact, onChanged, onSelectTask, server }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [jobLog, setJobLog] = useState<string | null>(null)
  const open = q.status === 'open'
  const late = open && minutesSince(q.created_at) >= nudgeHours * 60
  const age = relativeTime(q.created_at)
  const addressed = addresseeNote(q)
  const paragraphs = (q.context ?? '').split(/\n{2,}/).filter(Boolean)

  async function press(id: string) {
    if (busy) return // one press, one answer
    setBusy(id); setError(null)
    try {
      await answerQuestion(q.id, { choices: [id], text: null, revision: q.revision ?? null })
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  async function toggleLog() {
    if (jobLog !== null) return setJobLog(null)
    try { setJobLog(await incidentJobLog(q.id, q.job_id!)) }
    catch { setJobLog('The job log is no longer available.') }
  }

  const cls = `aw-tile aw-question${open ? '' : ' is-done'}${late ? ' is-late' : open ? ' is-attention' : ''}`
  return (
    <article className={cls} style={{ '--hue': hue } as CSSProperties} aria-label={`Card from ${agentName}`}>
      {!compact && (
        <div className="aw-question-head">
          <AgentAvatar initials={initials} hue={hue} size={40} />
          <div className="aw-question-who">
            <span className="aw-strong">{agentName}{server && <span className="aw-dim aw-small"> · {server}</span>}</span>
            <span className="aw-dim">Raised by Qalatra, not by an agent</span>
          </div>
          {open && <span className={`aw-pill${late ? ' is-late' : ''}`}>{late ? `Waiting ${age}` : age}</span>}
        </div>
      )}
      <h3 className="aw-question-title">{q.title}</h3>
      {addressed && <div className={`aw-addressed${q.returned_at ? ' is-returned' : ''}`}>{addressed}</div>}
      {paragraphs.length > 0 && (
        <div className="aw-question-context">
          {paragraphs.map((p, i) => <p key={i} style={{ margin: i ? '8px 0 0' : 0 }}>{p}</p>)}
        </div>
      )}
      {open ? (
        <div className="aw-question-actions">
          {q.options.filter(o => o.id !== 'dismiss').map((o, i) => (
            <button key={o.id} type="button" className={`aw-btn${i === 0 ? ' primary' : ''}`} disabled={!!busy} onClick={() => void press(o.id)}>
              {busy === o.id ? 'Working…' : o.label}
            </button>
          ))}
          {q.task_id && onSelectTask && (
            <button type="button" className="aw-btn" onClick={() => onSelectTask(q.task_id!)}>Open the task</button>
          )}
          {q.options.some(o => o.id === 'dismiss') && (
            <button type="button" className="aw-btn ghost aw-push-right" disabled={!!busy} onClick={() => void press('dismiss')}>
              {busy === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
            </button>
          )}
        </div>
      ) : (
        <div className={`aw-answered${q.status === 'withdrawn' ? ' is-withdrawn' : ''}`}>
          {q.status === 'answered' ? '✓ ' : ''}{incidentOutcome(q)}
          {q.task_id && onSelectTask && (
            <> · <button type="button" className="aw-link" onClick={() => onSelectTask(q.task_id!)}>Open the task</button></>
          )}
        </div>
      )}
      {(q.details || q.job_id) && (
        <details className="aw-small">
          <summary className="aw-dim" style={{ cursor: 'pointer' }}>Technical details</summary>
          {q.details && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: '8px 0' }}>{q.details}</pre>}
          {q.job_id && (
            <div>
              <button type="button" className="aw-btn" onClick={() => void toggleLog()}>{jobLog !== null ? 'Hide job log' : 'View job log'}</button>
              {jobLog !== null && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 260, overflow: 'auto' }}>{jobLog}</pre>}
            </div>
          )}
        </details>
      )}
      {error && <div className="aw-error" role="alert">{error}</div>}
    </article>
  )
}
