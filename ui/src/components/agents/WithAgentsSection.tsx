import type { ReactNode } from 'react'
import { groupByAddressee, type Question } from '../../api'

/**
 * Cards an agent addressed to another agent ("With Ivy"), one closed section per agent, below the
 * person's own inbox. They are not waiting on the person and are not counted as theirs; the
 * section is there so they can look, and answer from it if they want to.
 */
export default function WithAgentsSection<T>({ items, questionOf, card, layout = 'grid' }: {
  items: T[]
  questionOf: (item: T) => Question
  card: (item: T) => ReactNode
  /** Matches the page the section sits on: a grid of tiles, or one column. */
  layout?: 'grid' | 'list'
}) {
  const groups = groupByAddressee(items, questionOf)
  if (!groups.length) return null
  return (
    <div className={`aw-with-agents${layout === 'list' ? ' is-list' : ''}`}>
      {groups.map(g => {
        const open = g.items.filter(i => questionOf(i).status === 'open').length
        return (
          <details key={g.name} className="aw-with-agent">
            <summary>
              <span className="aw-strong">With {g.name}</span>
              <span className="aw-tab-count">{g.items.length}</span>
              <span className="aw-dim aw-small">
                {open ? `${open} open · not waiting on you` : 'answered'}
              </span>
            </summary>
            <div className={layout === 'list' ? 'aw-with-agent-list' : 'aw-question-grid'}>{g.items.map(card)}</div>
          </details>
        )
      })}
    </div>
  )
}
