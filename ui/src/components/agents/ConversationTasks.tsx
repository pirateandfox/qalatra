import { useEffect, useState } from 'react'
import { fetchConversationTasks, type Conversation, type ConversationTask, type QalatraInstance } from '../../api'

/**
 * The tasks an agent created in this conversation. They are ordinary tasks — they live under
 * Tasks like any other — this is just the list of the ones that came out of this chat.
 */
export default function ConversationTasks({ conv, onSelectTask, onClose }: {
  conv: Conversation
  onSelectTask?: (taskId: string, on?: QalatraInstance) => void
  onClose: () => void
}) {
  const [tasks, setTasks] = useState<ConversationTask[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  // The conversation view polls the conversation, whose counts move when a task is created or
  // finished, so reloading on them keeps this list current without its own timer.
  useEffect(() => {
    let live = true
    fetchConversationTasks(conv.id)
      .then(t => { if (live) { setTasks(t); setError(null) } })
      .catch(e => { if (live) setError(e instanceof Error ? e.message : String(e)) })
    return () => { live = false }
  }, [conv.id, conv.task_count, conv.open_task_count])

  return (
    <div className="aw-conv-tasks" role="region" aria-label="Tasks from this conversation">
      <div className="aw-conv-tasks-head">
        <span className="aw-h3">Tasks from this conversation</span>
        <button type="button" className="aw-link aw-small" onClick={onClose}>Hide</button>
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
      {tasks && tasks.length === 0 && (
        <div className="aw-dim aw-small">None yet. Ask the agent to create tasks and they'll be listed here, and under Tasks as usual.</div>
      )}
      {tasks && tasks.length > 0 && (
        <ul className="aw-conv-task-list">
          {tasks.map(t => (
            <li key={t.id}>
              <button type="button" className={`aw-conv-task${t.status === 'active' ? '' : ' is-done'}`} onClick={() => onSelectTask?.(t.id, t.on)}>
                <span className="aw-conv-task-check" aria-hidden="true">{t.status === 'done' ? '✓' : t.status === 'active' ? '○' : '–'}</span>
                <span className="aw-conv-task-title">{t.title}</span>
                {t.status !== 'active' && t.status !== 'done' && <span className="aw-chip">{t.status}</span>}
                {t.due_date && <span className="aw-dim aw-small">due {t.due_date.slice(0, 10)}</span>}
                {t.project && <span className="aw-dim aw-small">{t.project}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
