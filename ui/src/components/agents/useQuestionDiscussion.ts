import { useState } from 'react'
import {
  canDiscussQuestion, discussQuestion, markRevisionSeen, questionChangedSince, seenRevision,
  type Conversation, type QalatraInstance, type Question,
} from '../../api'

/** Opens the chat a card is being discussed in; `server` is where it runs when not the active one. */
export type OpenDiscussion = (conversation: Conversation, server: QalatraInstance | null) => void

export interface CardDiscussion {
  /** Offer the button: an open card from an agent folder, with somewhere to open the chat. */
  show: boolean
  /** The card already has a discussion chat. */
  linked: boolean
  /** The card is being shown inside its own discussion chat. */
  here: boolean
  opening: boolean
  error: string | null
  open: () => void
}

/**
 * "Talk about this" for one card. Pressing it opens (or reopens) the card's discussion chat on the
 * server that holds the card; the card itself stays open and is answered only with its buttons.
 */
export function useQuestionDiscussion(q: Question, onOpenDiscussion?: OpenDiscussion, inConversationId?: string | null): CardDiscussion {
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const linked = !!q.discussion_conversation_id
  const here = linked && !!inConversationId && q.discussion_conversation_id === inConversationId

  function open() {
    if (opening || !onOpenDiscussion) return
    setOpening(true); setError(null)
    discussQuestion(q.id)
      .then(r => onOpenDiscussion(r.conversation, r.server))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setOpening(false))
  }

  return { show: canDiscussQuestion(q) && !here && !!onOpenDiscussion, linked, here, opening, error, open }
}

/**
 * Whether a card's text changed since the person last saw it, and the way to say "I've read it".
 * Meant for a component that remounts when the revision changes (key={revision}): each revision
 * starts unread if an older one was seen, and is recorded as seen once it is shown unchallenged or
 * acknowledged.
 */
export function useSeenRevision(q: Question): { changed: boolean; acknowledge: () => void } {
  const revision = q.revision ?? 1
  const [changed, setChanged] = useState(() => {
    const unread = questionChangedSince(q, seenRevision(q.id))
    if (!unread && q.status === 'open') markRevisionSeen(q.id, revision)
    return unread
  })
  return {
    changed,
    acknowledge: () => { markRevisionSeen(q.id, revision); setChanged(false) },
  }
}
