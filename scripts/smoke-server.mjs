#!/usr/bin/env node
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : null
      server.close(() => port ? resolve(port) : reject(new Error('No free port found')))
    })
    server.on('error', reject)
  })
}

async function waitForJson(url, options = {}, attempts = 80) {
  let lastError = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(url, options)
      const data = await res.json().catch(() => ({}))
      return { res, data }
    } catch (e) {
      lastError = e
      await new Promise(resolve => setTimeout(resolve, 125))
    }
  }
  throw lastError || new Error(`Timed out waiting for ${url}`)
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-smoke-'))
  const apiPort = await freePort()
  const mcpPort = await freePort()
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      QALATRA_DATA_DIR: dataDir,
      QALATRA_API_HOST: '127.0.0.1',
      QALATRA_API_PORT: String(apiPort),
      QALATRA_MCP_HOST: '127.0.0.1',
      QALATRA_MCP_PORT: String(mcpPort),
      QALATRA_START_MCP: '0',
      QALATRA_START_WORKERS: '0',
      QALATRA_BACKUP_ON_SHUTDOWN: '0',
      QALATRA_BOOTSTRAP_TOKEN_FILE: '1',
    },
  })

  let output = ''
  let childExit = null
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  child.once('exit', (code, signal) => { childExit = { code, signal } })

  try {
    const health = await waitForJson(`http://127.0.0.1:${apiPort}/health`)
    if (!health.res.ok || health.data.ok !== true) throw new Error(`Health check failed: ${health.res.status}`)

    // Unauthenticated static shells the mobile WebView loads. They run BEFORE auth,
    // so a route-level error (e.g. a missing import) crashes the whole process —
    // exactly the 1.9.13 regression. Hit them so that fails the smoke, not the fleet.
    for (const route of ['/terminal', '/mdpdf']) {
      const res = await fetch(`http://127.0.0.1:${apiPort}${route}`)
      if (res.status !== 200) throw new Error(`${route} expected 200, got ${res.status}`)
    }

    const tokenPath = path.join(dataDir, 'admin-token.txt')
    const token = fs.readFileSync(tokenPath, 'utf8').trim()
    if (!token.startsWith('qalatra_')) throw new Error('Bootstrap token was not written')

    const instance = await waitForJson(`http://127.0.0.1:${apiPort}/api/instance`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!instance.res.ok || instance.data.ok !== true) throw new Error(`Authenticated API check failed: ${instance.res.status}`)

    const created = await fetch(`http://127.0.0.1:${apiPort}/api/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Smoke token', scopes: 'full_access', expiresInDays: 1 }),
    }).then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!created.res.ok || !created.data.token?.expires_at) throw new Error('Expiring token creation failed')

    const rpc = await fetch(`http://127.0.0.1:${apiPort}/api/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'tasks:get' }),
    })
    if (rpc.status !== 404) throw new Error(`/api/rpc expected 404, got ${rpc.status}`)

    const authJson = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

    // C16: PATCH/DELETE of a nonexistent task must be 404, not 200 { ok:true }.
    const patchMissing = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/does-not-exist`, {
      method: 'PATCH', headers: authJson, body: JSON.stringify({ title: 'x' }),
    })
    if (patchMissing.status !== 404) throw new Error(`PATCH missing task expected 404, got ${patchMissing.status}`)
    const deleteMissing = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/does-not-exist`, {
      method: 'DELETE', headers: authJson,
    })
    if (deleteMissing.status !== 404) throw new Error(`DELETE missing task expected 404, got ${deleteMissing.status}`)

    // C17: validation errors must be 4xx, not 500.
    const badCreate = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks`, {
      method: 'POST', headers: authJson, body: JSON.stringify({}),
    })
    if (badCreate.status !== 400) throw new Error(`POST task with no title expected 400, got ${badCreate.status}`)
    const badPort = await fetch(`http://127.0.0.1:${apiPort}/api/v1/mcp`, {
      method: 'PUT', headers: authJson, body: JSON.stringify({ port: 999999 }),
    })
    if (badPort.status !== 400) throw new Error(`PUT mcp bad port expected 400, got ${badPort.status}`)

    // Questions inbox routes: schema exists, list/counts answer, a missing question is 404.
    const qList = await fetch(`http://127.0.0.1:${apiPort}/api/v1/questions`, { headers: authJson })
      .then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!qList.res.ok || !Array.isArray(qList.data.questions)) throw new Error(`GET questions failed: ${qList.res.status}`)
    const qCounts = await fetch(`http://127.0.0.1:${apiPort}/api/v1/questions/counts`, { headers: authJson })
      .then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!qCounts.res.ok || qCounts.data.counts?.open !== 0) throw new Error(`GET questions/counts failed: ${qCounts.res.status}`)
    const qMissing = await fetch(`http://127.0.0.1:${apiPort}/api/v1/questions/nope/answer`, {
      method: 'POST', headers: authJson, body: JSON.stringify({ text: 'x' }),
    })
    if (qMissing.status !== 404) throw new Error(`Answer missing question expected 404, got ${qMissing.status}`)
    const dir = await fetch(`http://127.0.0.1:${apiPort}/api/v1/agent-directory`, { headers: authJson })
      .then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!dir.res.ok || !Array.isArray(dir.data.directory?.agents) || dir.data.directory?.categories?.length !== 3) {
      throw new Error(`GET agent-directory failed: ${dir.res.status}`)
    }
    const cat = await fetch(`http://127.0.0.1:${apiPort}/api/v1/agent-categories`, {
      method: 'POST', headers: authJson, body: JSON.stringify({ name: 'Smoke' }),
    }).then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!cat.res.ok || cat.data.category?.id !== 'smoke') throw new Error(`POST agent-categories failed: ${cat.res.status}`)
    const badPrimary = await fetch(`http://127.0.0.1:${apiPort}/api/v1/agent-categories/assistants`, { method: 'DELETE', headers: authJson })
    if (badPrimary.status !== 400) throw new Error(`DELETE primary category expected 400, got ${badPrimary.status}`)
    const badProfile = await fetch(`http://127.0.0.1:${apiPort}/api/v1/agent-directory/profile`, {
      method: 'PATCH', headers: authJson, body: JSON.stringify({ agent_path: '/x', hue: 'red' }),
    })
    if (badProfile.status !== 400) throw new Error(`PATCH profile bad hue expected 400, got ${badProfile.status}`)
    const convApi = (p, init = {}) => fetch(`http://127.0.0.1:${apiPort}/api/v1${p}`, { headers: authJson, ...init })
      .then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    // A conversation needs a folder that exists (a missing one is refused up front).
    const smokeAgent = path.join(dataDir, 'smoke-agent')
    fs.mkdirSync(smokeAgent, { recursive: true })
    const conv = await convApi('/conversations', { method: 'POST', body: JSON.stringify({ agent_path: smokeAgent, title: 'Smoke chat' }) })
    if (!conv.res.ok || conv.data.conversation?.state !== 'paused') throw new Error(`POST conversations failed: ${conv.res.status}`)
    const convId = conv.data.conversation.id
    const convList = await convApi(`/conversations?agent_path=${encodeURIComponent(smokeAgent)}`)
    if (!convList.res.ok || convList.data.conversations?.length !== 1) throw new Error(`GET conversations failed: ${convList.res.status}`)
    const chat = await convApi(`/conversations/${convId}/transcript`)
    if (!chat.res.ok || chat.data.chat?.transcript?.total !== 0) throw new Error(`GET conversation transcript failed: ${chat.res.status}`)
    const sessions = await convApi(`/conversations/sessions?agent_path=${encodeURIComponent(smokeAgent)}`)
    if (!sessions.res.ok || !Array.isArray(sessions.data.sessions)) throw new Error(`GET conversation sessions failed: ${sessions.res.status}`)
    const emptyMsg = await convApi(`/conversations/${convId}/messages`, { method: 'POST', body: JSON.stringify({ text: ' ' }) })
    if (emptyMsg.res.status !== 400) throw new Error(`Empty conversation message expected 400, got ${emptyMsg.res.status}`)
    const closed = await convApi(`/conversations/${convId}/close`, { method: 'POST', body: JSON.stringify({ force: true }) })
    if (!closed.res.ok || closed.data.conversation?.state !== 'closed') throw new Error(`Force close conversation failed: ${closed.res.status}`)
    const cleared = await convApi('/conversations/clear-closed', { method: 'POST', body: JSON.stringify({ agent_path: smokeAgent }) })
    if (!cleared.res.ok || cleared.data.cleared?.cleared !== 1) throw new Error(`Clear closed conversations failed: ${cleared.res.status}`)
    const missingConv = await convApi('/conversations/nope')
    if (missingConv.res.status !== 404) throw new Error(`Missing conversation expected 404, got ${missingConv.res.status}`)
    const badSettings = await fetch(`http://127.0.0.1:${apiPort}/api/v1/settings/import`, {
      method: 'POST', headers: authJson, body: JSON.stringify({ json: 'not json' }),
    })
    if (badSettings.status !== 400) throw new Error(`POST settings/import bad json expected 400, got ${badSettings.status}`)

    // Habit range history (year view): authenticated, validated, 404 for a missing habit.
    const habitsUrl = `http://127.0.0.1:${apiPort}/api/v1/habits`
    const habit = await fetch(habitsUrl, {
      method: 'POST', headers: authJson, body: JSON.stringify({ title: 'Smoke habit', recurrence: 'daily' }),
    }).then(res => res.json())
    const habitId = habit.habit?.id
    if (!habitId) throw new Error('Habit creation failed')
    await fetch(`${habitsUrl}/${habitId}/log`, { method: 'POST', headers: authJson, body: JSON.stringify({ date: '2026-03-04', status: 'done', notes: 'smoke' }) })
    const history = await fetch(`${habitsUrl}/${habitId}/history?start=2026-01-01&end=2026-12-31`, { headers: authJson })
      .then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    const h = history.data.history
    if (!history.res.ok || h?.days?.length !== 365 || h.days_done !== 1) throw new Error(`Habit history expected 365 days with 1 done, got ${history.res.status}`)
    if (h.days.find(d => d.date === '2026-03-04')?.notes !== 'smoke') throw new Error('Habit history dropped log notes')
    const historyUnauth = await fetch(`${habitsUrl}/${habitId}/history?start=2026-01-01&end=2026-12-31`)
    if (historyUnauth.status !== 401) throw new Error(`Unauthenticated habit history expected 401, got ${historyUnauth.status}`)
    const historyBad = await fetch(`${habitsUrl}/${habitId}/history?start=2026-12-31&end=2026-01-01`, { headers: authJson })
    if (historyBad.status !== 400) throw new Error(`Reversed habit history range expected 400, got ${historyBad.status}`)
    const historyMissing = await fetch(`${habitsUrl}/does-not-exist/history?start=2026-01-01&end=2026-01-31`, { headers: authJson })
    if (historyMissing.status !== 404) throw new Error(`Missing habit history expected 404, got ${historyMissing.status}`)

    // Threads: routed, authenticated, and validation errors are 4xx (full flow: test-threads.mjs).
    const threadsUrl = `http://127.0.0.1:${apiPort}/api/v1/threads`
    const threadList = await fetch(threadsUrl, { headers: authJson }).then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!threadList.res.ok || !Array.isArray(threadList.data.threads)) throw new Error(`GET threads expected a list, got ${threadList.res.status}`)
    const threadsUnauth = await fetch(threadsUrl)
    if (threadsUnauth.status !== 401) throw new Error(`Unauthenticated threads expected 401, got ${threadsUnauth.status}`)
    const threadMissing = await fetch(`${threadsUrl}/thr_missing`, { headers: authJson })
    if (threadMissing.status !== 404) throw new Error(`Missing thread expected 404, got ${threadMissing.status}`)
    const threadAlone = await fetch(threadsUrl, { method: 'POST', headers: authJson, body: JSON.stringify({ subject: 'alone', participants: [] }) })
    if (threadAlone.status !== 400) throw new Error(`Thread with no other participant expected 400, got ${threadAlone.status}`)
    // Cross-box peer keys (full flow: test-thread-peers.mjs). The gate is what this checks: a
    // thread_peer key opens the peer routes and nothing else, and an owner key cannot act as a peer.
    const issued = await fetch(`${threadsUrl}/peers/SmokePeer/issue`, { method: 'POST', headers: authJson }).then(r => r.json())
    if (!issued.key) throw new Error('issuing a thread peer key returned no key')
    const peerAuth = { Authorization: `Bearer ${issued.key}` }
    const hello = await fetch(`${threadsUrl}/peer/hello`, { headers: peerAuth }).then(async res => ({ res, data: await res.json().catch(() => ({})) }))
    if (!hello.res.ok || hello.data.you !== 'SmokePeer') throw new Error(`peer hello expected 200 naming the peer, got ${hello.res.status} ${JSON.stringify(hello.data)}`)
    const peerThreads = await fetch(`${threadsUrl}/peer/threads`, { headers: peerAuth }).then(r => r.json())
    if (!Array.isArray(peerThreads.threads) || peerThreads.threads.length) throw new Error('a new peer should see no threads')
    for (const route of ['/api/v1/threads', '/api/v1/tasks', '/api/v1/settings', '/api/events', '/api/tokens']) {
      const res = await fetch(`http://127.0.0.1:${apiPort}${route}`, { headers: peerAuth })
      if (res.status !== 403) throw new Error(`peer key on ${route} expected 403, got ${res.status}`)
    }
    const ownerAsPeer = await fetch(`${threadsUrl}/peer/threads`, { headers: authJson })
    if (ownerAsPeer.status !== 403) throw new Error(`full_access key on a peer route expected 403, got ${ownerAsPeer.status}`)
    const peerListing = await fetch(`${threadsUrl}/peers`, { headers: authJson }).then(r => r.json())
    if (!peerListing.issued?.some(k => k.peer === 'SmokePeer') || JSON.stringify(peerListing).includes(issued.key)) {
      throw new Error('peer listing should name the issued key without revealing it')
    }
    const reissued = await fetch(`${threadsUrl}/peers/SmokePeer/issue`, { method: 'POST', headers: authJson }).then(r => r.json())
    const oldKey = await fetch(`${threadsUrl}/peer/hello`, { headers: peerAuth })
    if (oldKey.status !== 401) throw new Error(`a replaced peer key expected 401, got ${oldKey.status}`)
    const removed = await fetch(`${threadsUrl}/peers/SmokePeer`, { method: 'DELETE', headers: authJson }).then(r => r.json())
    const afterRemove = await fetch(`${threadsUrl}/peer/hello`, { headers: { Authorization: `Bearer ${reissued.key}` } })
    if (removed.revoked_keys !== 1 || afterRemove.status !== 401) throw new Error(`removing a peer should revoke its key (revoked ${removed.revoked_keys}, then ${afterRemove.status})`)

    // The worker policy is authenticated, persisted, validated, and PATCH preserves other keys.
    const settingsUrl = `http://127.0.0.1:${apiPort}/api/v1/settings`
    const unauthorizedPolicy = await fetch(settingsUrl, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"maxConcurrentJobs":0}',
    })
    if (unauthorizedPolicy.status !== 401) throw new Error('worker policy write must require authentication')
    for (const body of [{ smokeKeep: 'preserved' }, { maxConcurrentJobs: 0 }]) {
      const saved = await fetch(settingsUrl, { method: 'PATCH', headers: authJson, body: JSON.stringify(body) })
      if (!saved.ok) throw new Error(`settings PATCH failed: ${saved.status}`)
    }
    const policy = await fetch(`${settingsUrl}/worker`, { headers: authJson }).then(r => r.json())
    if (!policy.worker?.paused || policy.worker.maxConcurrentJobs !== 0 || policy.worker.admittedJobs !== 0) {
      throw new Error('worker status does not reflect the live drain setting')
    }
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
    if (persisted.maxConcurrentJobs !== 0 || persisted.smokeKeep !== 'preserved') throw new Error('settings PATCH lost persisted properties')
    for (const value of [-1, 0.5, '2', null, true]) {
      const invalid = await fetch(settingsUrl, { method: 'PUT', headers: authJson, body: JSON.stringify({ maxConcurrentJobs: value }) })
      if (invalid.status !== 400) throw new Error(`invalid worker limit accepted: ${JSON.stringify(value)}`)
    }

    // Sanity: a valid create still returns 200, and DELETE of a real task is 200 — the latter
    // exercises deleteTask's sync_log path with MCP disabled (bug C19: db-worker must create
    // sync_log itself, else this throws 'no such table').
    const goodCreate = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks`, {
      method: 'POST', headers: authJson, body: JSON.stringify({ title: 'smoke task' }),
    }).then(async r => ({ res: r, data: await r.json().catch(() => ({})) }))
    if (!goodCreate.res.ok || !goodCreate.data.task?.id) throw new Error('valid task create failed')

    // Timestamps must leave the API with an explicit offset. Stored columns are naive and mix zones
    // by design (tasks local, agent_jobs UTC), so an unstamped value lets a caller compare across
    // zones and be wrong by the box offset (docs/bug-heartbeat-timezone-mismatch.md). This asserts
    // the db-worker chokepoints actually cover the live route, not just the unit-tested helper.
    const OFFSET_STAMPED = /(Z|[+-]\d{2}:\d{2})$/
    const createdTask = goodCreate.data.task
    for (const column of ['created_at', 'updated_at']) {
      if (!OFFSET_STAMPED.test(createdTask[column] ?? '')) {
        throw new Error(`POST /tasks returned unstamped ${column}: ${createdTask[column]}`)
      }
    }
    const fetched = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/${createdTask.id}`, { headers: authJson })
      .then(async r => (await r.json().catch(() => ({}))).task)
    if (!OFFSET_STAMPED.test(fetched?.created_at ?? '')) {
      throw new Error(`GET /tasks/:id returned unstamped created_at: ${fetched?.created_at}`)
    }
    // A stamped local timestamp must still resolve to the wall-clock time it was written at.
    if (Math.abs(new Date(fetched.created_at).getTime() - Date.now()) > 5 * 60_000) {
      throw new Error(`created_at resolved to the wrong instant: ${fetched.created_at}`)
    }

    // Cron heartbeats over HTTP: bad cron / unknown timezone are 400s with the reason, the preview
    // returns the next three runs, and a created cron heartbeat serves next_run_at in UTC.
    const postJson = (route, body) => fetch(`http://127.0.0.1:${apiPort}/api/v1${route}`, {
      method: 'POST', headers: authJson, body: JSON.stringify(body),
    }).then(async r => ({ res: r, data: await r.json().catch(() => ({})) }))
    const badCron = await postJson('/heartbeats/schedule-preview', { cron_expression: '0 5 * *' })
    if (badCron.res.status !== 400 || !/expected 5 fields/.test(badCron.data.error ?? '')) {
      throw new Error(`bad cron preview expected 400, got ${badCron.res.status} ${JSON.stringify(badCron.data)}`)
    }
    const preview = await postJson('/heartbeats/schedule-preview', { cron_expression: '0 5 * * 2-5', timezone: 'America/Puerto_Rico' })
    if (!preview.res.ok || preview.data.preview?.upcoming_runs?.length !== 3 || !preview.data.preview.server_timezone) {
      throw new Error(`schedule preview failed: ${JSON.stringify(preview.data)}`)
    }
    const badZone = await postJson('/heartbeats', { title: 'hb', agent_path: dataDir, prompt: 'x', cron_expression: '0 5 * * 2-5', timezone: 'Nowhere/Land' })
    if (badZone.res.status !== 400 || !/Unknown timezone/.test(badZone.data.error ?? '')) {
      throw new Error(`unknown timezone expected 400, got ${badZone.res.status} ${JSON.stringify(badZone.data)}`)
    }
    const cronHb = await postJson('/heartbeats', { title: 'hb', agent_path: dataDir, prompt: 'x', cron_expression: '0 5 * * 2-5', timezone: 'America/Puerto_Rico' })
    if (!cronHb.res.ok || !/T09:00:00Z$/.test(cronHb.data.heartbeat?.next_run_at ?? '')) {
      throw new Error(`cron heartbeat create failed: ${JSON.stringify(cronHb.data)}`)
    }

    // C26: GET a nonexistent task must be 404, not 200 { task:null }.
    const getMissing = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/does-not-exist`, { headers: authJson })
    if (getMissing.status !== 404) throw new Error(`GET missing task expected 404, got ${getMissing.status}`)

    // C25: snooze with no `until` must be 400, not a 500 null-deref.
    const badSnooze = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/${goodCreate.data.task.id}/actions/snooze`, {
      method: 'POST', headers: authJson, body: JSON.stringify({}),
    })
    if (badSnooze.status !== 400) throw new Error(`snooze with no until expected 400, got ${badSnooze.status}`)

    // Manual completion controls: /complete takes an optional `note` (ai_context + notes thread),
    // still works with no body, rejects a non-string note, and a recurring event can be skipped.
    const api = (route, method = 'GET', body) => fetch(`http://127.0.0.1:${apiPort}/api/v1${route}`, {
      method, headers: authJson, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then(async r => ({ res: r, data: await r.json().catch(() => ({})) }))
    const recurring = await api('/tasks', 'POST', { title: 'smoke weekly sync', task_type: 'event', recurrence: 'weekly', due_date: '2026-01-05' })
    const recurringId = recurring.data.task?.id
    if (!recurringId) throw new Error('recurring event create failed')
    const badNote = await api(`/tasks/${recurringId}/actions/complete`, 'POST', { note: 42 })
    if (badNote.res.status !== 400) throw new Error(`complete with non-string note expected 400, got ${badNote.res.status}`)
    const completed = await api(`/tasks/${recurringId}/actions/complete`, 'POST', { note: '  Agreed to ship Friday  ' })
    if (!completed.res.ok || completed.data.result?.ok !== true) throw new Error(`complete with note failed: ${JSON.stringify(completed.data)}`)
    const doneTask = (await api(`/tasks/${recurringId}?fields=*`)).data.task
    if (doneTask?.status !== 'done' || !String(doneTask.ai_context ?? '').includes('Completed via UI: Agreed to ship Friday')) {
      throw new Error(`completion note missing from ai_context: ${JSON.stringify(doneTask?.ai_context)}`)
    }
    const doneNotes = (await api(`/tasks/${recurringId}/notes`)).data.notes ?? []
    if (!doneNotes.some(n => n.body === 'Completed — Agreed to ship Friday' && n.author === 'user')) {
      throw new Error(`completion note missing from notes thread: ${JSON.stringify(doneNotes)}`)
    }
    const nextOccurrence = (await api(`/tasks/search?query=${encodeURIComponent('smoke weekly sync')}&scope=open`)).data.tasks ?? []
    const next = nextOccurrence.find(t => t.id !== recurringId && t.status === 'active')
    if (!next) throw new Error('completing a recurring event did not spawn the next occurrence')
    const skipped = await api(`/tasks/${next.id}/actions/skip`, 'POST', {})
    if (skipped.data.result?.ok !== true) throw new Error(`skip of recurring event failed: ${JSON.stringify(skipped.data)}`)
    const plain = await api('/tasks', 'POST', { title: 'smoke plain complete' })
    const plainDone = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/${plain.data.task.id}/actions/complete`, { method: 'POST', headers: { Authorization: authJson.Authorization } })
      .then(r => r.json())
    if (plainDone.result?.ok !== true) throw new Error(`complete with no body failed: ${JSON.stringify(plainDone)}`)

    const delReal = await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks/${goodCreate.data.task.id}`, {
      method: 'DELETE', headers: authJson,
    })
    if (delReal.status !== 200) throw new Error(`DELETE real task expected 200, got ${delReal.status}`)

    console.log(`Server smoke passed on port ${apiPort}`)
  } catch (e) {
    console.error(output)
    if (childExit) console.error(`Server process exited early: code=${childExit.code} signal=${childExit.signal}`)
    throw e
  } finally {
    if (!childExit) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('exit', resolve))
    }
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
