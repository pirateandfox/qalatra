/** Keep the regular inbox available alongside each delegate's decisions for the local day. */
export default function QuestionFilters({ delegates, selected, onSelect, showAnswered, onShowAnswered }: {
  delegates: string[]
  selected: string | null
  onSelect: (name: string | null) => void
  showAnswered: boolean
  onShowAnswered: (show: boolean) => void
}) {
  return (
    <>
      {Array.from(new Set(selected ? [...delegates, selected] : delegates)).map(name => (
        <button key={name} type="button" className={`aw-btn${selected === name ? ' primary' : ''}`}
          aria-pressed={selected === name} onClick={() => onSelect(selected === name ? null : name)}>
          Decided by {name} today
        </button>
      ))}
      <label className="aw-check">
        <input type="checkbox" checked={!selected && showAnswered}
          onChange={e => { onSelect(null); onShowAnswered(e.target.checked) }} /> Show answered
      </label>
    </>
  )
}
