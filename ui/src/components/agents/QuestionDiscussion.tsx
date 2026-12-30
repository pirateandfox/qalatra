import type { CardDiscussion } from './useQuestionDiscussion'

/** "In discussion" on a card that has a discussion chat; pressing it opens that chat. */
export function DiscussionPill({ discussion: d }: { discussion: CardDiscussion }) {
  if (!d.linked || d.here) return null
  if (!d.show) return <span className="aw-pill aw-discussion-pill">In discussion</span>
  return (
    <button type="button" className="aw-pill aw-discussion-pill is-link" disabled={d.opening} onClick={d.open}
      title="Open the chat where you are discussing this card">
      In discussion
    </button>
  )
}

/** The card's "Talk about this" action. The card stays open; only its own buttons answer it. */
export function DiscussionButton({ discussion: d }: { discussion: CardDiscussion }) {
  if (!d.show) return null
  return (
    <button type="button" className="aw-btn ghost" disabled={d.opening} onClick={d.open}
      title={d.linked ? 'Open the chat where you are discussing this card' : 'Open a chat with this agent about this card. The card stays open.'}>
      {d.opening ? 'Opening…' : d.linked ? 'Open discussion' : 'Talk about this'}
    </button>
  )
}
