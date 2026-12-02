import { useInstanceInfo } from './useAgentWorkspace'

/**
 * 💻 Laptop / ☁ <box>: where the agents, conversations and terminals on screen run. Everything shown
 * comes from the one server the app is connected to, so the badge is that server's location.
 */
export default function LocationBadge({ compact = false }: { compact?: boolean }) {
  const info = useInstanceInfo()
  if (!info) return null
  const cloud = info.location === 'cloud'
  const label = cloud ? info.name : 'Laptop'
  return (
    <span className={`aw-loc ${cloud ? 'is-cloud' : 'is-laptop'}`} title={cloud ? `Runs on the cloud box “${info.name}”` : `Runs on this laptop (${info.name})`}>
      <span aria-hidden="true">{cloud ? '☁' : '💻'}</span>{!compact && <span>{label}</span>}
      {compact && <span className="aw-sr-only">{cloud ? `Cloud: ${info.name}` : 'Laptop'}</span>}
    </span>
  )
}
