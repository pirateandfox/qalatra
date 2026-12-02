import type { DirectoryAgent } from '../../api'

const LABEL: Record<DirectoryAgent['state'], string> = { needs_you: 'for you', working: 'Working', queued: 'Queued', idle: 'Free' }

export default function StateBadge({ agent: a }: { agent: DirectoryAgent }) {
  if (a.missing && a.state !== 'needs_you') {
    return <span className="aw-badge state-missing" title={`${a.path} no longer exists`}>Folder missing</span>
  }
  return (
    <span className={`aw-badge state-${a.state}`}>
      {a.state === 'working' && <span className="aw-spin" aria-hidden="true" />}
      {a.state === 'needs_you' ? `${a.open_questions} for you` : LABEL[a.state]}
    </span>
  )
}
