import { canRunLocally, getHideLocalInstance, getInstances, localServerInstance, type QalatraInstance } from '../../api'

/**
 * Every server this app is connected to, as one place. The list shows the instances in their tab
 * order, then this computer's own server (when its tab is shown, or when a server has a local copy
 * here, since laptop chats run on it).
 */
export async function listServers(): Promise<QalatraInstance[]> {
  const instances = getInstances()
  const wantLocal = canRunLocally() && (!getHideLocalInstance() || instances.some(i => i.localFolder?.trim()))
  const local = wantLocal ? await localServerInstance().catch(() => null) : null
  return local ? [...instances, local] : instances
}
