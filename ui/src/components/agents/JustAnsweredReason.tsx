import { useEffect, useState } from 'react'
import { onOverrideAnswered, type Question } from '../../api'
import OverrideReasonButtons from './OverrideReasonButtons'
import './AgentWorkspace.css'

const IDLE_MS = 60_000
const SAVED_MS = 6_000

/**
 * The strip that follows an answer that went against the agent (an edit, a "no", a non-recommended
 * option). Lists drop a card the moment it is answered, so this is where the one-tap reason is
 * offered without holding up the next card. Mounted once; it leaves on its own.
 */
export default function JustAnsweredReason() {
  const [shown, setShown] = useState<{ question: Question; until: number } | null>(null)

  useEffect(() => onOverrideAnswered(question => setShown({ question, until: Date.now() + IDLE_MS })), [])
  useEffect(() => {
    if (!shown) return
    const timer = setTimeout(() => setShown(null), Math.max(0, shown.until - Date.now()))
    return () => clearTimeout(timer)
  }, [shown])

  if (!shown) return null
  const q = shown.question
  const answered = q.answer?.labels?.join(', ')
  return (
    <div className="aw-just-answered" role="status">
      <div className="aw-just-answered-head">
        <span className="aw-just-answered-title" title={q.title}>
          {answered ? `${answered}: ` : ''}{q.title}
        </span>
        <button type="button" className="aw-btn ghost" aria-label="Close" onClick={() => setShown(null)}>✕</button>
      </div>
      <OverrideReasonButtons
        key={`${q.id}:${q.revision ?? 1}`}
        question={q}
        onSaved={saved => setShown({ question: saved, until: Date.now() + (saved.override_reason ? SAVED_MS : IDLE_MS) })}
      />
      {q.override_reason && <div className="aw-dim aw-small">Saved. You can change it here or on the answered card.</div>}
    </div>
  )
}
