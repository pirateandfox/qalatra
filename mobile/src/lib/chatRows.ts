import type { ChatItem, ConversationChat } from '@qalatra/shared'

/**
 * The chat screen's list data. No React Native imports: scripts/test-mobile-chat-rows.mjs runs
 * this file under Node.
 */

export type ChatRowData =
  | { key: string; type: 'item'; item: ChatItem }
  | { key: string; type: 'pending'; text: string }

/** How many transcript items the screen keeps once the server's window has moved past them. */
export const MAX_KEPT_ITEMS = 400

function sameItem(a: ChatItem, b: ChatItem): boolean {
  if (a.index !== b.index || a.kind !== b.kind || a.at !== b.at) return false
  if (a.kind === 'tools' && b.kind === 'tools') {
    if (a.calls.length !== b.calls.length) return false
    return a.calls.every((c, i) => c.name === b.calls[i].name && c.summary === b.calls[i].summary && c.ok === b.calls[i].ok)
  }
  if ((a.kind === 'user' || a.kind === 'assistant') && (b.kind === 'user' || b.kind === 'assistant')) return a.text === b.text
  return true
}

/**
 * Fold a freshly polled window (the newest N items, numbered from `start`) into what the screen
 * already holds.
 *
 * - Items older than the new window are kept, so a row never disappears while it is being read.
 * - An item that did not change keeps its previous object, so memoized rows skip rendering.
 * - A different session, or a window that does not join up with what is held, starts over.
 * - When nothing changed at all, `prev` itself is returned.
 */
export function mergeTranscriptItems(
  prev: ChatItem[],
  next: { start: number; items: ChatItem[] },
  sessionChanged = false,
): ChatItem[] {
  if (sessionChanged || prev.length === 0) return next.items.slice(-MAX_KEPT_ITEMS)
  const kept = prev.filter(item => item.index < next.start)
  const joins = kept.length === 0 || kept[kept.length - 1].index === next.start - 1
  const before = new Map(prev.map(item => [item.index, item]))
  const fresh = next.items.map(item => {
    const old = before.get(item.index)
    return old && sameItem(old, item) ? old : item
  })
  const merged = (joins ? [...kept, ...fresh] : fresh).slice(-MAX_KEPT_ITEMS)
  if (merged.length === prev.length && merged.every((item, i) => item === prev[i])) return prev
  return merged
}

/**
 * Rows for an inverted list: newest first. Messages still being sent are the newest of all, then
 * the transcript from its last item back to its first.
 */
export function buildRows(items: ChatItem[], pending: ConversationChat['pending']): ChatRowData[] {
  const rows: ChatRowData[] = []
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i]
    if (p.text) rows.push({ key: `p${p.job_id}`, type: 'pending', text: p.text })
  }
  for (let i = items.length - 1; i >= 0; i--) rows.push({ key: `i${items[i].index}`, type: 'item', item: items[i] })
  return rows
}
