import { useEffect, useState } from 'react'
import type { Question } from '../../api'
import QuestionCard from './QuestionCard'
import { getNudgeHours } from './agentIdentity'

/**
 * The chat's open questions, pinned at the top like its tasks: one at a time, oldest first, so
 * the one being answered stays put when another arrives. Answering moves on to the next.
 */
export default function ChatQuestions({ questions, conversationId, agentName, initials, hue, onChanged }: {
  questions: Question[]
  /** This chat: a card being discussed here ("Talk about this") is headed as such. */
  conversationId?: string
  agentName: string
  initials: string
  hue: string
  onChanged: () => void
}) {
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const index = Math.max(0, questions.findIndex(q => q.id === currentId))
  const current = questions[index] ?? null

  // Keep showing the same question while it is open; when it goes, show the one now in its place.
  useEffect(() => {
    if (current && current.id !== currentId) setCurrentId(current.id)
  }, [current, currentId])

  if (!current) return null
  const many = questions.length > 1

  if (collapsed) {
    return (
      <button type="button" className="aw-chat-qbar is-collapsed" onClick={() => setCollapsed(false)}>
        <span className="aw-chat-qbar-dot" aria-hidden="true" />
        {questions.length === 1 ? '1 question for you' : `${questions.length} questions for you`}
        <span className="aw-dim aw-small">Show</span>
      </button>
    )
  }

  return (
    <div className="aw-chat-qbar" role="region" aria-label="Questions from this conversation">
      <div className="aw-chat-qbar-head">
        <span className="aw-chat-qbar-dot" aria-hidden="true" />
        {/* No "n of m": answered questions leave the list, so it always read "1 of" a shrinking count. */}
        <span className="aw-h3">{conversationId && current.discussion_conversation_id === conversationId ? 'You are discussing this card' : 'Question for you'}</span>
        <span className="aw-chat-qbar-nav">
          {many && (
            <>
              <button type="button" className="aw-btn ghost" disabled={index === 0} aria-label="Previous question"
                onClick={() => setCurrentId(questions[index - 1].id)}>‹</button>
              <button type="button" className="aw-btn ghost" disabled={index === questions.length - 1} aria-label="Next question"
                onClick={() => setCurrentId(questions[index + 1].id)}>›</button>
            </>
          )}
          <button type="button" className="aw-link aw-small" onClick={() => setCollapsed(true)}>Hide</button>
        </span>
      </div>
      <div className="aw-chat-qbar-scroll">
        <QuestionCard key={current.id} question={current} agentName={agentName} initials={initials} hue={hue}
          nudgeHours={getNudgeHours()} compact onChanged={onChanged} inConversationId={conversationId} />
      </div>
    </div>
  )
}
