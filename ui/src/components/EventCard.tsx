import type { Task } from '../types/task'
import { fmtTime } from '../lib/constants'
import { useContexts } from '../lib/ContextsProvider'
import { api, updateTask } from '../api'
import './EventCard.css'

interface Props {
  event: Task
  onSelect: (id: string) => void
  onMeetingOpen: (id: string) => void
  onMutate: () => void
}

export default function EventCard({ event, onMeetingOpen, onMutate }: Props) {
  const { getColor, getLabel } = useContexts()
  const color = getColor(event.context)
  const subtasks: Task[] = (event as any).subtasks ?? []
  const done = subtasks.filter(s => s.status === 'done').length
  const pct = subtasks.length ? Math.round(done / subtasks.length * 100) : 0
  const timeStr = fmtTime(event.event_time)
  const isDone = event.status === 'done'

  return (
    <div className={`event-card${isDone ? ' event-done' : ''}`} style={{ borderLeft: `3px solid ${isDone ? 'var(--border)' : color}` }} data-id={event.id}>
      <div className="event-card-top">
        <div className="event-time">{timeStr}</div>
        <div className="event-body">
          <span className="event-title" onClick={() => onMeetingOpen(event.id)} title="Open the meeting">{event.title}</span>
          <div className="event-meta">
            <span className="badge" style={{
              background: `${color}20`, color, border: `1px solid ${color}40`
            }}>
              {getLabel(event.context)}
            </span>
            {event.project && <span className="project">{event.project}</span>}
            {subtasks.length > 0 && (
              <span className="event-agenda-count">{done}/{subtasks.length} items</span>
            )}
            {event.notes && <span className="has-notes" title="Has notes">●</span>}
            {(event as any).attachment_count > 0 && <span className="has-notes" title="Has attachments">📎</span>}
          </div>
        </div>
        {isDone
          ? <span className="event-done-check" title="Done">✓</span>
          : <button className="event-done-btn" title="Mark done" onClick={async () => { await updateTask(event.id, { status: 'done' }); onMutate() }}>✓</button>
        }
        {!isDone && event.recurrence && (
          <button className="event-done-btn" title="Skip this occurrence (recurring)" onClick={async () => { await api.skip(event.id); onMutate() }}>⊟</button>
        )}
        <button className="meeting-btn" onClick={() => onMeetingOpen(event.id)}>▶ Meeting</button>
      </div>
      {/* Progress through the agenda; an empty track read as a stray line, so it waits for the first. */}
      {done > 0 && (
        <div className="event-progress">
          <div className="event-progress-fill" style={{ width: `${pct}%`, background: color }} />
        </div>
      )}
    </div>
  )
}
