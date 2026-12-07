import { useState } from 'react'
import { answerConversationPrompt, type LiveQuestion, type LiveQuestionAnswer } from '../../api'

interface Props {
  conversationId: string
  question: LiveQuestion
  onAnswered: () => void
  onOpenTerminal: () => void
}

/**
 * A question Claude asked in the Live terminal (AskUserQuestion), shown in the chat. The answer is
 * typed into the terminal's picker for you. One question: clicking an option answers it. Several:
 * pick each, then Answer.
 */
export default function LiveQuestionCard({ conversationId, question, onAnswered, onOpenTerminal }: Props) {
  const qs = question.questions
  const [picks, setPicks] = useState<(LiveQuestionAnswer | null)[]>(() => qs.map(() => null))
  const [own, setOwn] = useState<string[]>(() => qs.map(() => ''))
  const [typing, setTyping] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(answers: LiveQuestionAnswer[]) {
    if (busy) return
    setBusy(true); setError(null)
    try {
      await answerConversationPrompt(conversationId, question.id, answers)
      onAnswered()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function pick(i: number, answer: LiveQuestionAnswer) {
    if (qs.length === 1) { void submit([answer]); return }
    setPicks(p => p.map((x, j) => (j === i ? answer : x)))
  }

  const ready = picks.every(Boolean)

  return (
    <article className="aw-tile aw-question is-attention aw-live-question" aria-label="Question in the terminal">
      <span className="aw-dim aw-small">Waiting for your answer in the terminal</span>
      {qs.map((q, i) => {
        const chosen = picks[i]
        return (
          <div key={i} className="aw-live-question-item">
            <h3 className="aw-question-title">{q.question}</h3>
            <div className="aw-options" role="radiogroup">
              {q.options.map((o, k) => {
                const on = !!chosen && 'option' in chosen && chosen.option === k
                return (
                  <button key={k} type="button" role="radio" aria-checked={on} disabled={busy}
                    className={`aw-option${on ? ' is-on' : ''}`} title={o.description ?? undefined}
                    onClick={() => pick(i, { option: k })}>
                    {o.label}
                  </button>
                )
              })}
              <button type="button" className={`aw-option${chosen && 'text' in chosen ? ' is-on' : ''}`} disabled={busy}
                onClick={() => setTyping(i)}>
                Something else…
              </button>
            </div>
            {q.options.some(o => o.description) && (
              <ul className="aw-live-question-notes aw-dim aw-small">
                {q.options.filter(o => o.description).map((o, k) => <li key={k}><strong>{o.label}</strong> — {o.description}</li>)}
              </ul>
            )}
            {typing === i && (
              <div className="aw-question-actions">
                <input className="aw-input aw-grow" autoFocus placeholder="Your answer" aria-label="Your answer" value={own[i]}
                  onChange={e => setOwn(o => o.map((x, j) => (j === i ? e.target.value : x)))}
                  onKeyDown={e => { if (e.key === 'Enter' && own[i].trim()) { pick(i, { text: own[i].trim() }); setTyping(null) } }} />
                <button type="button" className="aw-btn soft" disabled={!own[i].trim() || busy}
                  onClick={() => { pick(i, { text: own[i].trim() }); setTyping(null) }}>
                  {qs.length === 1 ? 'Answer' : 'Use this'}
                </button>
              </div>
            )}
          </div>
        )
      })}
      <div className="aw-question-actions">
        {qs.length > 1 && (
          <button type="button" className="aw-btn primary" disabled={!ready || busy} onClick={() => void submit(picks as LiveQuestionAnswer[])}>
            {busy ? 'Sending…' : 'Answer'}
          </button>
        )}
        {busy && qs.length === 1 && <span className="aw-dim aw-small">Sending…</span>}
        <button type="button" className="aw-btn ghost" onClick={onOpenTerminal}>Open terminal</button>
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
    </article>
  )
}
