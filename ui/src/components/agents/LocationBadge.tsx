import { LOCAL_INSTANCE_ID, type QalatraInstance } from '../../api'
import { useInstanceInfo } from './useAgentWorkspace'

/**
 * 💻 Laptop / ☁ <box>: where the agents, conversations and terminals on screen run. That is the
 * server the app is connected to, unless `laptop` says this item runs on this computer's own
 * server (a chat on a local copy of the agent's folder), or `on` names the server it runs on.
 */
export default function LocationBadge({ compact = false, laptop = false, on }: { compact?: boolean; laptop?: boolean; on?: QalatraInstance | null }) {
  const info = useInstanceInfo()
  if (on && on.id !== LOCAL_INSTANCE_ID) {
    return (
      <span className="aw-loc is-cloud" title={`Runs on “${on.name}”`}>
        <span aria-hidden="true">☁</span>{compact ? <span className="aw-sr-only">{on.name}</span> : <span>{on.name}</span>}
      </span>
    )
  }
  if (on) laptop = true
  if (!info && !laptop) return null
  if (laptop) {
    return (
      <span className="aw-loc is-laptop" title="Runs on this computer, in its copy of the agent's folder">
        <span aria-hidden="true">💻</span>{!compact && <span>Laptop</span>}
        {compact && <span className="aw-sr-only">Laptop</span>}
      </span>
    )
  }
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
