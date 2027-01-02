import { useState, type CSSProperties } from 'react'
import { addresseeNote, incidentJobLog, isIncidentCard, answerQuestion, answerText, delegateBy, overruleQuestion, withdrawQuestion, type Question } from '../../api'
import AgentAvatar from './AgentAvatar'
import IncidentCard from './IncidentCard'
import MessageApprovalCard from './MessageApprovalCard'
import OverrideReasonButtons from './OverrideReasonButtons'
import ChatMarkdown from './ChatMarkdown'
import { openQuestionPath } from './openChatPath'
import { minutesSince, relativeTime } from './useAgentWorkspace'
import { useQuestionDiscussion, type OpenDiscussion } from './useQuestionDiscussion'
import { DiscussionButton, DiscussionPill } from './QuestionDiscussion'

interface Props {
  question: Question
  agentName: string
  initials: string
  hue: string
  /** Open questions older than this get the amber "waiting" ring. */
  nudgeHours: number
  /** Hide the agent header (the card already sits on that agent's screen). */
  compact?: boolean
  onChanged?: () => void
  onOverruled?: (question: Question) => void
  /** Shown as "Open conversation" when the question came from one. */
  onOpenConversation?: () => void
  /** Opens the chat a card is discussed in ("Talk about this"); without it the button is not offered. */
  onOpenDiscussion?: OpenDiscussion
  /** The chat this card is shown inside, so a card being discussed there doesn't offer its own chat. */
  inConversationId?: string | null
  /** The server the question is on, shown beside the agent's name (All questions). */
  server?: string
  /** Opens a task; a failed-job card offers "Open the task" with it. */
  onSelectTask?: (taskId: string) => void
}

export default function QuestionCard(props: Props) {
  // Both remount on a new revision, so nothing typed against the old text survives into the new.
  if (props.question.answer_type === 'message_approval' && props.question.message) return <MessageApprovalCard key={props.question.revision} {...props} />
  // A failed job, raised by Qalatra itself: plain words and buttons that act (IncidentCard).
  if (isIncidentCard(props.question)) {
    const { question, agentName, initials, hue, nudgeHours, compact, onChanged, onSelectTask, server } = props
    return <IncidentCard key={question.revision} {...{ question, agentName, initials, hue, nudgeHours, compact, onChanged, onSelectTask, server }} />
  }
  return <ChoiceQuestionCard key={props.question.revision} {...props} />
}

function ChoiceQuestionCard({ question: q, agentName, initials, hue, nudgeHours, compact, onChanged, onOverruled, onOpenConversation, onOpenDiscussion, inConversationId, server }: Props) {
  const discussion = useQuestionDiscussion(q, onOpenDiscussion, inConversationId)
  const recommended = q.recommendation && q.options.some(o => o.id === q.recommendation) ? q.recommendation : null
  const previous = q.answer_history?.[0]
  const delegate = delegateBy(q)
  const addressed = addresseeNote(q)
  const [jobLog, setJobLog] = useState<string | null>(null)
  const [picks, setPicks] = useState<string[]>(q.status === 'open' && !previous && q.answer_type === 'single_choice' && recommended ? [recommended] : [])
  const [text, setText] = useState('')
  const [showNote, setShowNote] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // In a chat (compact) a long explanation folds to a few lines, so the options stay in view.
  const longContext = !!q.context && (q.context.length > 320 || q.context.split('\n').length > 4)
  const [contextOpen, setContextOpen] = useState(!compact)

  const open = q.status === 'open'
  const late = open && minutesSince(q.created_at) >= nudgeHours * 60
  const age = relativeTime(q.created_at)
  const canSend = q.answer_type === 'free_text' ? text.trim().length > 0 : picks.length > 0

  function toggle(id: string) {
    if (q.answer_type === 'multi_choice') setPicks(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id])
    else setPicks([id])
  }

  async function send() {
    if (!canSend || busy) return
    setBusy(true); setError(null)
    try {
      await answerQuestion(q.id, { choices: q.answer_type === 'free_text' ? [] : picks, text: text.trim() || null, revision: q.revision ?? null })
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function dismiss() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      await withdrawQuestion(q.id, 'Dismissed by the owner')
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function overrule() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const reopened = await overruleQuestion(q.id)
      onOverruled?.(reopened)
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const cls = `aw-tile aw-question${open ? '' : ' is-done'}${late ? ' is-late' : open ? ' is-attention' : ''}`
  return (
    <article className={cls} style={{ '--hue': hue } as CSSProperties} aria-label={`Question from ${agentName}`}>
      {!compact && (
        <div className="aw-question-head">
          <AgentAvatar initials={initials} hue={hue} size={40} />
          <div className="aw-question-who">
            <span className="aw-strong">{agentName}{server && <span className="aw-dim aw-small"> · {server}</span>}</span>
            <span className="aw-dim">{q.blocking ? 'Blocking its work' : 'Not blocking'}{q.verified ? '' : ' · self-reported'}</span>
          </div>
          {open && <span className={`aw-pill${late ? ' is-late' : ''}`}>{late ? `Waiting ${age}` : age}</span>}
        </div>
      )}
      {open && <DiscussionPill discussion={discussion} />}
      <h3 className="aw-question-title">{q.title}</h3>
      {addressed && <div className={`aw-addressed${q.returned_at ? ' is-returned' : ''}`}>{addressed}</div>}
      {previous && (
        <div className="aw-decision is-overruled">
          <strong>You overruled {delegateBy(previous)}</strong>
          <span>{answerText(previous.answer)}</span>
          <span className="aw-dim">{previous.answer.delegate_reason}</span>
          {open && previous.delivered_at && <span>The agent received this answer. Send your correction below.</span>}
        </div>
      )}

      {open ? (
        <>
          {q.agent_path === 'qalatra:incidents' && q.job_id && (
            <div>
              <button type="button" className="aw-btn" onClick={async () => {
                if (jobLog) return setJobLog(null)
                try { setJobLog(await incidentJobLog(q.id, q.job_id!)) }
                catch { setJobLog('The job log is no longer available.') }
              }}>{jobLog ? 'Hide job log' : 'View job log'}</button>
              {jobLog && <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' }}>{jobLog}</pre>}
            </div>
          )}
          {q.context && (
            <div className="aw-question-context-wrap">
              <div className={`aw-question-context is-md${longContext && !contextOpen ? ' is-clamped' : ''}`}><ChatMarkdown text={q.context} onOpenPath={openQuestionPath} /></div>
              {longContext && compact && (
                <button type="button" className="aw-link aw-small aw-self-start" onClick={() => setContextOpen(v => !v)}>
                  {contextOpen ? 'Show less' : 'Show more'}
                </button>
              )}
            </div>
          )}
          {q.answer_type !== 'free_text' && (
            <div className="aw-options" role={q.answer_type === 'multi_choice' ? 'group' : 'radiogroup'}>
              {q.options.map(o => {
                const on = picks.includes(o.id)
                return (
                  <button
                    key={o.id}
                    type="button"
                    role={q.answer_type === 'multi_choice' ? 'checkbox' : 'radio'}
                    aria-checked={on}
                    className={`aw-option${on ? ' is-on' : ''}`}
                    onClick={() => toggle(o.id)}
                    title={o.description}
                  >
                    {o.id === recommended && <span className="aw-rec" aria-label="Recommended">★</span>}
                    {o.label}
                  </button>
                )
              })}
            </div>
          )}
          {(q.answer_type === 'free_text' || showNote) && (
            <textarea
              className="aw-input"
              rows={q.answer_type === 'free_text' ? 3 : 2}
              placeholder={q.answer_type === 'free_text' ? 'Type your answer' : 'Anything the agent should know'}
              aria-label={q.answer_type === 'free_text' ? 'Your answer' : 'Note for the agent'}
              value={text}
              onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send() }}
            />
          )}
          {q.default_if_unanswered && <div className="aw-dim aw-small">If nobody answers: {q.default_if_unanswered}</div>}
          <div className="aw-question-actions">
            <button type="button" className="aw-btn primary" disabled={!canSend || busy} onClick={() => void send()}>
              {busy ? 'Sending…' : previous ? 'Send correction' : 'Answer'}
            </button>
            {q.answer_type !== 'free_text' && !showNote && (
              <button type="button" className="aw-btn ghost" onClick={() => setShowNote(true)}>Add a note</button>
            )}
            {onOpenConversation && q.conversation_id && (
              <button type="button" className="aw-btn ghost" onClick={onOpenConversation}>Open conversation</button>
            )}
            <DiscussionButton discussion={discussion} />
            <button type="button" className="aw-btn ghost aw-push-right" disabled={busy} onClick={() => void dismiss()}>Dismiss</button>
          </div>
        </>
      ) : delegate && q.status === 'answered' ? (
        <div className="aw-decision">
          <div className="aw-question-actions">
            <span className="aw-badge">Answered by {delegate}</span>
            <span className="aw-dim aw-small">{q.delivered_at ? 'Delivered' : 'Waiting for pickup'}</span>
            <button type="button" className="aw-btn aw-push-right" disabled={busy} onClick={() => void overrule()}>
              {busy ? 'Reopening…' : 'Overrule'}
            </button>
          </div>
          <strong>{answerText(q.answer)}</strong>
          <span>{q.answer?.delegate_reason}</span>
        </div>
      ) : (
        <div className={`aw-answered${q.status === 'withdrawn' ? ' is-withdrawn' : ''}`}>
          {q.status === 'withdrawn'
            ? 'Withdrawn'
            : <>✓ {answerSummary(q)} · {q.delivered_at ? 'delivered' : 'waiting for the agent to pick it up'}</>}
          {q.status === 'answered' && q.answer?.relayed_from && (
            <blockquote className="aw-relayed-from" aria-label="What you said">“{q.answer.relayed_from}”</blockquote>
          )}
        </div>
      )}
      {q.status === 'answered' && q.override_reason_allowed && <OverrideReasonButtons question={q} onSaved={() => onChanged?.()} />}
      {(error || discussion.error) && <div className="aw-error" role="alert">{error || discussion.error}</div>}
    </article>
  )
}

/** The agent that relayed the answer for the owner (answer_question), or null. */
function relayedBy(q: Question): string | null {
  const by = q.answered_by
  return by?.startsWith('relay:') ? by.slice(6) || 'an agent' : null
}

function answerSummary(q: Question): string {
  const a = q.answer
  const relay = relayedBy(q)
  if (!a) return relay ? `Answered by ${relay} for you` : 'Answered'
  const parts = [a.labels?.join(', '), a.text].filter(Boolean)
  const what = parts.length ? ` “${parts.join(' — ')}”` : ''
  if (relay) return `Answered by ${relay} for you${what}`
  return parts.length ? `You answered${what}` : 'Answered'
}
