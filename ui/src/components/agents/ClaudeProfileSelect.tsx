import { profileLabel } from './useServerRuntimes'

/** Empty means leave the agent's command and environment in charge. */
export default function ClaudeProfileSelect({ profiles, value, onChange, disabled, layout = 'inline' }: {
  profiles?: string[]
  value?: string | null
  onChange: (profile: string | null) => void
  disabled?: boolean
  layout?: 'inline' | 'task' | 'terminal'
}) {
  if (!value && !profiles?.some(p => p !== '.claude')) return null
  const className = { task: 'detail-select', terminal: 'ide-input', inline: 'aw-input aw-model-select' }[layout]
  const select = (
    <select className={className} aria-label="Claude profile"
      title="Choose the Claude account for this run and its follow-ups. Each profile has separate sessions."
      disabled={disabled} value={value ?? ''} onChange={e => onChange(e.target.value || null)}>
      <option value="">Use agent default</option>
      {value && !profiles?.includes(value) && (
        <option value={value} disabled>{profileLabel(value)}{profiles ? ' (unavailable)' : ''}</option>
      )}
      {profiles?.map(p => <option key={p} value={p}>{profileLabel(p)}</option>)}
    </select>
  )
  if (layout === 'terminal') return <label className="ide-profile">Claude profile {select}</label>
  return layout === 'task'
    ? <label className="detail-field-row"><span className="detail-field-label">Claude profile</span>{select}</label>
    : <label className="aw-inline-field aw-small">Profile {select}</label>
}
