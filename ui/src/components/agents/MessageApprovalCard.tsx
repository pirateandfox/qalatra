import { useState, type CSSProperties } from 'react'
import { answerQuestion, type ApprovalMessage, type Question } from '../../api'
import AgentAvatar from './AgentAvatar'
import { minutesSince, relativeTime } from './useAgentWorkspace'
import OverrideReasonButtons from './OverrideReasonButtons'
import ChatMarkdown from './ChatMarkdown'
import { openQuestionPath } from './openChatPath'
import { useQuestionDiscussion, useSeenRevision, type OpenDiscussion } from './useQuestionDiscussion'
import { DiscussionButton, DiscussionPill } from './QuestionDiscussion'

interface Props {
  question: Question
  agentName: string
  initials: string
  hue: string
  nudgeHours: number
  /** Inside a chat: start folded to the newest message and the draft's opening lines. */
  compact?: boolean
  onChanged?: () => void
  onOpenConversation?: () => void
  onOpenDiscussion?: OpenDiscussion
  inConversationId?: string | null
  /** The server the question is on, shown beside the agent's name (All questions). */
  server?: string
}

type Mode = 'idle' | 'editing' | 'changes'

const KIND: Record<ApprovalMessage['channel'], { eyebrow: string; verb: string; skip: string }> = {
  email: { eyebrow: 'Approve email', verb: 'Send', skip: "Don't send" },
  slack: { eyebrow: 'Approve Slack message', verb: 'Post', skip: "Don't post" },
  other: { eyebrow: 'Approve message', verb: 'Send', skip: "Don't send" },
}

/**
 * A message_approval question (server/questions.js): what the agent is replying to, laid out like
 * the real thread, and its draft. Send / Send my edit / Ask for changes / Don't send; the agent
 * sends exactly the approved text, and a redraft comes back into this same card.
 *
 * Mount it with key={question.revision} (QuestionCard does): a new draft then starts a fresh card,
 * so the edit box holds the new draft and nothing typed against the old one can be sent. A draft
 * that changed since the person last saw it must be acknowledged before it can be answered, and
 * every answer names the revision shown, which the server checks.
 */
export default function MessageApprovalCard({ question: q, agentName, initials, hue, nudgeHours, compact, onChanged, onOpenConversation, onOpenDiscussion, inConversationId, server }: Props) {
  const m = q.message
  const kind = KIND[m?.channel ?? 'other']
  const discussion = useQuestionDiscussion(q, onOpenDiscussion, inConversationId)
  const { changed, acknowledge } = useSeenRevision(q)
  const [mode, setMode] = useState<Mode>('idle')
  const [full, setFull] = useState(!compact)
  const [earlier, setEarlier] = useState(false)
  const [edited, setEdited] = useState(m?.draft.body ?? '')
  const [changes, setChanges] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const open = q.status === 'open'
  const late = open && minutesSince(q.created_at) >= nudgeHours * 60
  const age = relativeTime(q.updated_at || q.created_at)

  async function answer(choice: string, text: string | null = null) {
    if (busy) return
    setBusy(true); setError(null)
    try {
      await answerQuestion(q.id, { choices: [choice], text, revision: q.revision ?? 1 })
      setMode('idle')
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const primary = () => {
    if (mode === 'editing') return void answer('send_edited', edited.trim())
    if (mode === 'changes') return void answer('revise', changes.trim())
    return void answer('send')
  }
  const primaryLabel = busy ? 'Sending…'
    : mode === 'editing' ? `${kind.verb} my version`
    : mode === 'changes' ? `Ask ${agentName} to redo it`
    : kind.verb
  const primaryOff = busy || changed || (mode === 'editing' && !edited.trim()) || (mode === 'changes' && !changes.trim())

  const cls = `aw-tile aw-question aw-approval${open ? '' : ' is-done'}${late ? ' is-late' : open ? ' is-attention' : ''}`
  if (!m) return null
  const thread = m.thread ?? []
  const shownThread = full ? (earlier ? thread : thread.slice(-(m.channel === 'slack' ? 4 : 1))) : thread.slice(-1)
  const hidden = thread.length - shownThread.length

  return (
    <article className={cls} style={{ '--hue': hue } as CSSProperties} aria-label={`${kind.eyebrow} from ${agentName}`}>
      {!compact && (
        <div className="aw-question-head">
          <AgentAvatar initials={initials} hue={hue} size={40} />
          <div className="aw-question-who">
            <span className="aw-strong">{agentName}{server && <span className="aw-dim aw-small"> · {server}</span>}</span>
            <span className="aw-dim">{open ? 'Waiting on your OK' : 'Answered'}{q.verified ? '' : ' · self-reported'}</span>
          </div>
          {open && <span className={`aw-pill${late ? ' is-late' : ''}`}>{late ? `Waiting ${age}` : age}</span>}
        </div>
      )}
      <div className="aw-approval-eyebrow">
        <span className="aw-approval-kind">{kind.eyebrow}</span>
        {m.channel_label && <span className="aw-dim">{m.channel_label}</span>}
        {(q.revision ?? 1) > 1 && <span className="aw-dim">· draft {q.revision}</span>}
        {open && <DiscussionPill discussion={discussion} />}
      </div>
      <h3 className="aw-question-title">{q.title}</h3>

      {open && (
        <>
          {changed && (
            <div className="aw-changed" role="status">
              <span><strong>This text changed since you last saw it.</strong> {agentName} posted a new draft. Read it before you answer.</span>
              {/* Shown whole once asked for: it is what has to be read. */}
              <button type="button" className="aw-btn" onClick={() => { setFull(true); acknowledge() }}>Show me the new text</button>
            </div>
          )}
          {thread.length > 0 && (
            <section className={`aw-approval-thread is-${m.channel}`} aria-label="Replying to">
              <div className="aw-approval-label">Replying to</div>
              {hidden > 0 && full && (
                <button type="button" className="aw-link-btn" onClick={() => setEarlier(true)}>Show {hidden} earlier message{hidden === 1 ? '' : 's'}</button>
              )}
              {earlier && full && hidden === 0 && thread.length > 1 && (
                <button type="button" className="aw-link-btn" onClick={() => setEarlier(false)}>Hide earlier messages</button>
              )}
              {shownThread.map((t, i) => (
                <div key={i} className="aw-approval-msg">
                  {m.channel === 'slack' && <span className="aw-approval-initials" aria-hidden="true">{initialsOf(t.from)}</span>}
                  <div className="aw-approval-msg-body">
                    <div className="aw-approval-meta"><span className="aw-strong">{t.from}</span>{t.at && <span className="aw-dim">{t.at}</span>}</div>
                    {t.subject && <div className="aw-strong aw-small">{t.subject}</div>}
                    <div className={`aw-pre${full ? '' : ' aw-clamp-3'}`}>{t.text}</div>
                  </div>
                </div>
              ))}
              {m.link && full && <a className="aw-small" href={m.link} target="_blank" rel="noreferrer noopener">Open in {m.channel === 'slack' ? 'Slack' : m.channel === 'email' ? 'your mail' : 'its app'}</a>}
            </section>
          )}

          {!changed && <section className="aw-approval-draft" aria-label={`${agentName}'s draft`}>
            <div className="aw-approval-label is-accent">
              <span>{agentName}'s draft</span>
              {m.send_as && <span className="aw-dim">Sends as {m.send_as}</span>}
            </div>
            {m.previous_feedback && <div className="aw-dim aw-small">You asked: “{m.previous_feedback}”</div>}
            {(m.draft.to || m.draft.subject) && full && (
              <div className="aw-dim aw-small">{[m.draft.to && `To ${m.draft.to}`, m.draft.cc && `Cc ${m.draft.cc}`, m.draft.subject].filter(Boolean).join(' · ')}</div>
            )}
            {mode === 'editing' ? (
              <textarea
                className="aw-input"
                rows={Math.min(14, Math.max(4, edited.split('\n').length + 1))}
                aria-label="Your version"
                value={edited}
                onChange={e => setEdited(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) primary() }}
              />
            ) : (
              <div className={`aw-approval-body aw-pre${full ? '' : ' aw-clamp-3'}`}>{m.draft.body}</div>
            )}
            {!full && <button type="button" className="aw-link-btn" onClick={() => setFull(true)}>Show the whole thing</button>}
          </section>}

          {full && q.context && <div className="aw-question-context is-md"><ChatMarkdown text={q.context} onOpenPath={openQuestionPath} /></div>}
          {mode === 'changes' && (
            <textarea
              className="aw-input"
              rows={2}
              placeholder="Shorter, and don't promise a time"
              aria-label="What should change?"
              value={changes}
              onChange={e => setChanges(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) primary() }}
            />
          )}
          <div className="aw-dim aw-small">If you don't answer: {q.default_if_unanswered || 'nothing is sent.'}</div>
          <div className="aw-question-actions">
            <button type="button" className="aw-btn primary" disabled={primaryOff} onClick={primary}>{primaryLabel}</button>
            <button type="button" className="aw-btn ghost" disabled={busy || changed} onClick={() => { setFull(true); setMode(mode === 'editing' ? 'idle' : 'editing') }}>
              {mode === 'editing' ? 'Cancel edit' : 'Edit'}
            </button>
            <button type="button" className="aw-btn ghost" disabled={busy || changed} onClick={() => setMode(mode === 'changes' ? 'idle' : 'changes')}>
              {mode === 'changes' ? 'Cancel' : 'Ask for changes'}
            </button>
            {onOpenConversation && q.conversation_id && (
              <button type="button" className="aw-btn ghost" onClick={onOpenConversation}>Open conversation</button>
            )}
            <DiscussionButton discussion={discussion} />
            <button type="button" className="aw-btn ghost aw-push-right" disabled={busy || changed} onClick={() => void answer('dont_send')}>{kind.skip}</button>
          </div>
          {(error || discussion.error) && <div className="aw-error" role="alert">{error || discussion.error}</div>}
        </>
      )}

      {!open && (
        <div className={`aw-answered${q.status === 'withdrawn' ? ' is-withdrawn' : ''}`}>
          {q.status === 'withdrawn'
            ? 'Withdrawn'
            : <>✓ {approvalSummary(q, agentName)} · {q.delivered_at ? 'delivered' : 'waiting for the agent to pick it up'}</>}
        </div>
      )}
      {q.status === 'answered' && q.override_reason_allowed && <OverrideReasonButtons question={q} onSaved={() => onChanged?.()} />}
    </article>
  )
}

function initialsOf(name: string): string {
  const parts = name.replace(/<[^>]*>/g, '').trim().split(/\s+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase()
}

function approvalSummary(q: Question, agentName: string): string {
  switch (q.answer?.choices?.[0]) {
    case 'send': return 'Approved as written'
    case 'send_edited': return 'Approved with your edits'
    case 'revise': return `Sent back: “${q.answer?.text ?? ''}”. ${agentName} will post a new draft here`
    case 'dont_send': return 'Not sent'
    default: return 'Answered'
  }
}
