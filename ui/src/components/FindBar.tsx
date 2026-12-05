import { useEffect, useRef, type ReactNode } from 'react'
import './FindBar.css'

interface Props {
  query: string
  onQuery: (q: string) => void
  /** 0-based index of the current match, and how many there are (null: not known yet). */
  current: number
  total: number | null
  onNext: () => void
  onPrev: () => void
  onClose: () => void
  /** Bumped each time ⌘F is pressed again, to refocus and select the query. */
  focusKey?: number
  /** Shown after the count (e.g. a "Load earlier" link). */
  extra?: ReactNode
}

/** The small search bar used by the chat and the terminal: Enter next, Shift+Enter previous, Esc closes. */
export default function FindBar({ query, onQuery, current, total, onNext, onPrev, onClose, focusKey = 0, extra }: Props) {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { input.current?.focus(); input.current?.select() }, [focusKey])

  const count = !query ? '' : total === null ? '…' : total === 0 ? 'No results' : `${current + 1} of ${total}`
  return (
    <div className="find-bar" role="search" onMouseDown={e => e.stopPropagation()}>
      <input
        ref={input}
        className="find-bar-input"
        type="text"
        placeholder="Find"
        aria-label="Find"
        value={query}
        spellCheck={false}
        onChange={e => onQuery(e.target.value)}
        onKeyDown={e => {
          // Keep these from the app's own shortcuts (Escape closes panels there).
          if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (e.shiftKey) onPrev(); else onNext() }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
          else if (e.key === 'g' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); if (e.shiftKey) onPrev(); else onNext() }
        }}
      />
      <span className="find-bar-count" aria-live="polite">{count}</span>
      {extra}
      <button type="button" className="find-bar-btn" title="Previous (Shift+Enter)" aria-label="Previous match" disabled={!total} onClick={onPrev}>↑</button>
      <button type="button" className="find-bar-btn" title="Next (Enter)" aria-label="Next match" disabled={!total} onClick={onNext}>↓</button>
      <button type="button" className="find-bar-btn" title="Close (Esc)" aria-label="Close find" onClick={onClose}>✕</button>
    </div>
  )
}
