import { useState } from 'react'
import { OVERRIDE_REASONS, setQuestionReason, type OverrideReason, type Question } from '../../api'

/**
 * Why the owner edited, declined or overrode a card: four one-tap buttons, shown only when the
 * server says the answer went against the agent (`override_reason_allowed`). Optional; tapping the
 * selected one clears it. Saving never re-sends the answer to the agent.
 */
export default function OverrideReasonButtons({ question: q, onSaved }: {
  question: Question
  /** The question as stored after a save. */
  onSaved?: (question: Question) => void
}) {
  // What was last tapped here, until the list brings back the stored value.
  const [local, setLocal] = useState<{ value: OverrideReason | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const value = local ? local.value : q.override_reason ?? null

  async function pick(id: OverrideReason) {
    if (busy) return
    const next = value === id ? null : id
    const before = local
    setLocal({ value: next }); setBusy(true); setError(null)
    try {
      onSaved?.(await setQuestionReason(q.id, next, q.revision))
    } catch (e) {
      setLocal(before)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="aw-reason">
      <div className="aw-reason-row" role="group" aria-label="Why did you change it? (optional)">
        <span className="aw-reason-label">Why?</span>
        {OVERRIDE_REASONS.map(r => (
          <button key={r.id} type="button" className={`aw-reason-btn${value === r.id ? ' is-on' : ''}`}
            aria-pressed={value === r.id} disabled={busy} onClick={() => void pick(r.id)}>
            {r.label}
          </button>
        ))}
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
    </div>
  )
}
