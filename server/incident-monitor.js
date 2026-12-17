import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHmac } from 'node:crypto'
import { isAbsolute, join } from 'node:path'

const run = promisify(execFile)
const HOUR = 3600000

async function authStatus(config, env, execute) {
  const args = ['auth', 'status', '--json']
  const options = { env, timeout: 20000, maxBuffer: 65536, windowsHide: true }
  try {
    return await execute(config.claudeBin || 'claude', args, options)
  } catch (error) {
    // A user service usually does not inherit the login shell's ~/.local/bin.
    // Honor explicit overrides and never retry an actual login failure.
    if (error.code !== 'ENOENT' || config.claudeBin || !env.HOME || !isAbsolute(env.HOME)) throw error
    return execute(join(env.HOME, '.local', 'bin', 'claude'), args, options)
  }
}

// No prompt or model spend. A missing CLI, a timeout or an unfamiliar reply does not prove expiry.
export async function probeLogin(config, env, execute = run, now = Date.now()) {
  let stdout
  try {
    ;({ stdout } = await authStatus(config, env, execute))
  } catch (err) {
    if (/OAuth session expired|failed to authenticate|not logged in/i.test(err.stderr || ''))
      return { expired: true }
    stdout = err.stdout
  }
  let info
  try {
    info = JSON.parse(stdout)
  } catch {
    return null
  }
  if (typeof info?.loggedIn !== 'boolean') return null
  const raw = env.CLAUDE_CODE_OAUTH_TOKEN
    ? env.QALATRA_CLAUDE_TOKEN_EXPIRES_AT || info.loginExpiresAt
    : info.loginExpiresAt
  const expiry = typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw)
  if (!info.loggedIn || expiry <= now) return { expired: true }
  return { expired: false, expiresSoon: expiry - now <= 14 * 24 * HOUR, known: Number.isFinite(expiry) }
}

export async function deliverIncident(item, env = process.env, send = fetch) {
  const init = {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json' },
  }
  let response
  if (item.channel === 'webhook') {
    const url = new URL(env.QALATRA_ALERT_WEBHOOK_URL)
    if (url.protocol !== 'https:' || !env.QALATRA_ALERT_WEBHOOK_SECRET) throw Error('Missing secure endpoint')
    init.body = item.payload
    init.headers['x-qalatra-event-id'] = item.id
    init.headers['x-qalatra-signature'] =
      'sha256=' + createHmac('sha256', env.QALATRA_ALERT_WEBHOOK_SECRET).update(item.payload).digest('hex')
    response = await send(url, init)
  } else {
    const event = JSON.parse(item.payload)
    const tokens = [
      ...new Set(
        (env.QALATRA_ALERT_EXPO_TOKENS || '')
          .split(',')
          .map(t => t.trim())
          .filter(Boolean),
      ),
    ]
    if (!tokens.length) throw Error('Missing push destination')
    const body =
      event.state === 'recovered'
        ? 'Recovered'
        : event.state === 'reminder'
          ? 'Incident still open'
          : 'Agent alert'
    init.body = JSON.stringify(
      tokens.map(to => ({
        to,
        title: 'Qalatra · ' + event.box,
        body: body + ' · ' + event.failure_class,
        data: { incidentId: event.incident_id },
      })),
    )
    response = await send('https://exp.host/--/api/v2/push/send', init)
    if (response.ok && !(await response.json()).data?.every(ticket => ticket.status === 'ok'))
      throw Error('Push delivery failed')
  }
  if (!response.ok) throw Error('Delivery failed')
}

export function startIncidentMonitor({ dbCall, loadSettings, notify }, buildEnv) {
  let busy = false,
    stopped = false
  async function tick() {
    if (busy || stopped) return
    busy = true
    try {
      const settings = loadSettings()
      const config = settings.jobAlerts || {}
      if (
        config.loginProbe !== false &&
        (await dbCall('claimLoginProbe', Math.max(0.1, Number(config.probeHours) || 6) * HOUR))
      ) {
        const check = await probeLogin(config, buildEnv(settings, {}, null))
        if (!check) console.warn('[alerts] Claude status inconclusive. Check jobAlerts.claudeBin and the service environment.')
        if (check && !stopped) {
          await dbCall('incidentProbe', check)
          notify({ type: 'question:changed' })
        }
      }
      const { deliveries, changed } = await dbCall('incidentSweep')
      if (changed) notify({ type: 'question:changed' })
      for (const item of deliveries) {
        if (stopped) return
        try {
          if (config[item.channel] !== false) await deliverIncident(item)
          await dbCall('finishIncidentDelivery', item.id, true)
        } catch {
          console.warn('[alerts] ' + item.channel + ' delivery failed')
          await dbCall('finishIncidentDelivery', item.id, false)
        }
      }
    } catch {
      if (!stopped) console.warn('[alerts] monitor tick failed')
    } finally {
      busy = false
    }
  }
  const timer = setInterval(tick, 30000)
  timer.unref()
  void tick()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}
