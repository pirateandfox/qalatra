import { getS3Client } from '../s3.js'
import { backupStatus, listBackups, restoreBackup, runBackup } from './backups.js'
import { syncPendingAttachments } from './attachments.js'
import { availableAgents } from './cli-runtimes.js'
import { exportKey, generateKey, importKey, keyStatus } from './keys.js'
import { inferRuntime } from './agent-runtimes.js'
import { commandHasPlaceholder, runAgentScan, scanConfiguredAgents, agentWorkerStatus, wakeAgentJobs } from './workers.js'
import { validateSettings } from './settings.js'
import { serverTimeZone } from './cron.js'
import { heartbeatUpcomingRuns, resolveHeartbeatSchedule } from './task-logic.js'
import { threadSettings, validatePeerName } from './threads.js'
import { testThreadPeer } from './thread-peers.js'
import { assertFolder, saveConversationFile, MAX_CONVERSATION_FILE_BYTES } from './conversation-service.js'
import { parseRawBody } from './http.js'
import { addAgentFolder } from './add-agent.js'
import { checkFolders } from './folders.js'
import { discussable, discussionOpeningMessage } from './questions.js'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function today() {
  // Local date, not UTC (bug C23): db-worker's today() is local, so a date-less API request in the
  // evening on a negative-UTC box used to default to tomorrow, dropping the caller into the 'future'
  // branch (no inbox/overdue/active, and the today-only side effects skipped).
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function json(body, status = 200) {
  return { status, body }
}

function data(name, value) {
  return json({ ok: true, [name]: value })
}

function result(value) {
  return json({ ok: true, result: value })
}

// Map a db-worker result of { ok:false, reason:'not_found' } to HTTP 404 (bug C16); otherwise
// wrap normally. Without this, PATCH/DELETE on a missing task returned 200 { ok:true }.
function resultOr404(value) {
  if (value && value.ok === false && value.reason === 'not_found') {
    return json({ error: 'Task not found' }, 404)
  }
  return result(value)
}

// Validation error → HTTP 400 (bug C17): thrown from v1.js handlers, honored by index.js's
// `e.status || 500` catch, instead of surfacing malformed input as a 500.
function badRequest(message) {
  const e = new Error(message)
  e.status = 400
  return e
}

function ok(extra = {}) {
  return json({ ok: true, ...extra })
}

function partsFor(url) {
  return url.pathname
    .replace(/^\/api\/v1\/?/, '')
    .split('/')
    .filter(Boolean)
    .map(part => decodeURIComponent(part))
}

function boolParam(value) {
  return value === '1' || value === 'true' || value === 'yes'
}

function optionalBoolParam(value) {
  if (value == null) return undefined
  return boolParam(value)
}

function dateParam(value) {
  return value && DATE_RE.test(value) ? value : today()
}

function requireBodyId(id, body) {
  return { ...body, id: body.id ?? id }
}

async function agentsForSettings(ctx) {
  const { agents } = await scanConfiguredAgents(ctx)
  const fallback = ctx.loadSettings().defaultAgentCommand || 'claude'
  return agents.map(({ capability, runtime, ...agent }) => {
    const taskRuntime = commandHasPlaceholder(agent.command || fallback) ? 'raw' : runtime || inferRuntime(fallback, { onWarn: () => {} })
    return { ...agent, taskRuntime }
  })
}

async function testS3Connection(creds) {
  const client = getS3Client({
    s3Endpoint: creds.s3Endpoint,
    s3AccessKey: creds.s3AccessKey,
    s3SecretKey: creds.s3SecretKey,
  })
  if (!client) return { ok: false, error: 'Missing credentials' }
  try {
    const { HeadBucketCommand } = await import('@aws-sdk/client-s3')
    await client.send(new HeadBucketCommand({ Bucket: creds.s3Bucket }))
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

// Peer-facing thread routes: /api/v1/threads/peer/... A request reaches this only with a token
// scoped thread_peer:<name> (server/index.js), and peerName is that <name> — never something the
// caller sent. Everything here is limited to threads this box hosts that list the caller.
export async function handleThreadPeer(req, url, ctx, peerName, { parseBody }) {
  const cfg = threadSettings(ctx.loadSettings())
  if (!cfg.enabled) return json({ error: 'Threads are disabled on this box' }, 403)
  const method = req.method
  const [, , what, id, action] = partsFor(url) // threads, peer, <what>, <id>, <action>
  const sp = url.searchParams
  if (what === 'hello' && !id && method === 'GET') {
    return ok({ name: cfg.instanceName, you: peerName })
  }
  if (what !== 'threads') return null
  if (!id && method === 'GET') {
    return ok(await ctx.dbCall('peerListThreadsDb', peerName, { since: sp.get('since') || null, limit: sp.get('limit') ?? undefined }))
  }
  if (!id) return null
  if (action === 'messages' && method === 'GET') {
    return ok(await ctx.dbCall('peerReadMessagesDb', peerName, id, { since_seq: sp.get('since_seq') ?? 0, limit: sp.get('limit') ?? undefined }))
  }
  if (action === 'messages' && method === 'POST') {
    const body = await parseBody(req)
    const posted = await ctx.dbCall('peerPostMessageDb', peerName, id, { body: body.body, idempotency_key: body.idempotency_key ?? null })
    ctx.notify?.({ type: 'thread:message', threadId: id })
    return ok(posted)
  }
  if (action === 'accept' && method === 'POST') {
    const accepted = await ctx.dbCall('peerAcceptThreadDb', peerName, id)
    ctx.notify?.({ type: 'thread:message', threadId: id })
    return ok(accepted)
  }
  return null
}


/**
 * What follows an answer, however it was given (the owner's tap here, a relay, or a delegate
 * decision through MCP answer_question, which reaches this over the MCP child's IPC):
 * asked from a conversation that's still open, the answer goes straight into it; asked by an agent
 * working a task whose run has ended, the answer wakes the task. Returns the question as it now
 * stands, and whether it was delivered into a chat or woke a task.
 */
export async function finishAnsweredQuestion(ctx, id, answered = null, revision = answered?.revision) {
  let question = answered ?? await ctx.dbCall('getQuestionDb', id)
  let delivered = false
  let wokeTask = false
  if (question.status !== 'answered' || (revision != null && question.revision !== revision)) {
    return { question, delivered, woke_task: false }
  }
  // A failure card Qalatra raised: act on the button (run again, dismiss, pause). The owner's own
  // answer was already acted on in its transaction; this covers one recorded by the MCP process.
  if (question.agent_path === 'qalatra:incidents') {
    try {
      const acted = await ctx.dbCall('applyIncidentAnswerDb', id)
      if (acted && !acted.already) question = await ctx.dbCall('getQuestionDb', id)
      const queued = question.answer?.choices?.[0] === 'run_again'
      if (queued) {
        void wakeAgentJobs()
        if (question.task_id) ctx.notify?.({ type: 'task:changed', taskId: question.task_id })
      }
    } catch (err) {
      console.error(`[alerts] could not act on the answer to failure card ${id}: ${err.message}`)
    }
    ctx.notify?.({ type: 'question:changed', questionId: id })
    return { question, delivered, woke_task: false }
  }
  try {
    if (await ctx.conversations?.deliverAnswer(question)) {
      delivered = true
      question = await ctx.dbCall('getQuestionDb', id)
    }
  } catch (err) {
    console.error(`[questions] could not deliver answer ${id} into its conversation: ${err.message}`)
  }
  if (!question.delivered_at) {
    try {
      const woke = await ctx.dbCall('wakeTaskForAnswerDb', id, revision ?? question.revision)
      if (woke?.woke) {
        wokeTask = true
        question = await ctx.dbCall('getQuestionDb', id)
        void wakeAgentJobs()
        ctx.notify?.({ type: 'task:changed', taskId: question.task_id })
      }
    } catch (err) {
      console.error(`[questions] could not wake the task for answer ${id}: ${err.message}`)
    }
  }
  ctx.notify?.({ type: 'question:changed', questionId: id })
  return { question, delivered, woke_task: wokeTask }
}

// One discussion being opened per question at a time, so a double press makes one chat and sends
// the card into it once. The owner API is this one process, so an in-memory lock is enough.
const discussing = new Map() // question id -> promise

/**
 * Open the chat an open card is discussed in: reuse it, reopen it, or create it and send the card
 * as its first message. Returns { question, conversation, created }. The card is not answered and
 * its asker is not changed; the answer still goes only to whoever asked (finishAnsweredQuestion).
 */
export function discussQuestion(ctx, id) {
  const running = discussing.get(id)
  if (running) return running
  const work = (async () => {
    const q = await ctx.dbCall('getQuestionDb', id)
    if (q.status !== 'open') throw Object.assign(new Error(`Question is ${q.status}; only an open question can be discussed`), { status: 409 })
    if (!discussable(q)) throw badRequest('This card has no agent to talk to')
    assertFolder(q.agent_path)
    // Used only when the asker's own chat or job doesn't say what it runs.
    let runtime = 'claude'
    try {
      const offered = (await availableAgents(ctx.loadSettings())).filter(a => a.chat && a.available)
      if (offered.length && !offered.some(a => a.id === 'claude')) runtime = offered[0].id
    } catch { /* detection failed: Claude, as a new chat defaults to */ }
    const opened = await ctx.dbCall('discussQuestionDb', id, { runtime })
    let { question, conversation } = opened
    if (opened.needs_opening) {
      conversation = await ctx.conversations.send(conversation.id, discussionOpeningMessage(question))
      question = await ctx.dbCall('markDiscussionOpenedDb', id)
    } else {
      conversation = await ctx.conversations.get(conversation.id)
    }
    ctx.notify?.({ type: 'question:changed', questionId: id })
    ctx.notify?.({ type: 'conversation:changed', conversationId: conversation.id })
    return { question, conversation, created: opened.created }
  })().finally(() => discussing.delete(id))
  discussing.set(id, work)
  return work
}

export async function handleV1(req, url, ctx, { parseBody }) {
  if (!url.pathname.startsWith('/api/v1')) return null

  const method = req.method
  const parts = partsFor(url)
  const [resource, id, action] = parts

  if (!resource) {
    return ok({ version: 1 })
  }

  if (resource === 'tasks') {
    if (!id && method === 'GET') {
      return data('data', await ctx.dbCall('getTasksForDate', dateParam(url.searchParams.get('date'))))
    }
    if (!id && method === 'POST') {
      return data('task', await ctx.dbCall('createTask', await parseBody(req)))
    }
    if (id === 'backlog' && method === 'GET') return data('tasks', await ctx.dbCall('getBacklog'))
    if (id === 'coding' && method === 'GET') return data('tasks', await ctx.dbCall('getCodingTasks'))
    if (id === 'reading' && method === 'GET') return data('tasks', await ctx.dbCall('getReadingTasks'))
    if (id === 'stale' && method === 'GET') return data('tasks', await ctx.dbCall('getStaleTasks', url.searchParams.get('days')))
    if (id === 'search' && method === 'GET') {
      return data('tasks', await ctx.dbCall('searchTasks', {
        query: url.searchParams.get('query') ?? url.searchParams.get('q') ?? '',
        scope: url.searchParams.get('scope') ?? 'open',
        limit: url.searchParams.get('limit') ?? undefined,
      }))
    }
    if (id === 'reorder' && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('reorderTasks', body.ids ?? []))
    }

    if (!id) return null
    if (!action && method === 'GET') {
      const task = await ctx.dbCall('getTask', id)
      if (!task) return json({ error: 'Task not found' }, 404) // bug C26: was 200 { task:null }
      return data('task', task)
    }
    if (!action && method === 'PATCH') return resultOr404(await ctx.dbCall('updateTask', id, await parseBody(req)))
    if (!action && method === 'DELETE') return resultOr404(await ctx.dbCall('deleteTask', id))
    if (action === 'reviewed' && (method === 'POST' || method === 'PATCH')) return result(await ctx.dbCall('markReviewed', id))
    if (action === 'dependencies' && method === 'GET') return data('dependencies', await ctx.dbCall('getTaskDependencies', id))
    if (action === 'dependencies' && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('addTaskDependency', id, body.blocked_by_task_id ?? body.blockedByTaskId))
    }
    if (action === 'dependencies' && method === 'DELETE') {
      const blockedBy = parts[3] ?? url.searchParams.get('blocked_by_task_id') ?? url.searchParams.get('blockedByTaskId')
      return result(await ctx.dbCall('removeTaskDependency', id, blockedBy))
    }
    if (action === 'subtasks' && method === 'GET') return data('tasks', await ctx.dbCall('getSubtasks', id))
    if (action === 'meeting' && method === 'GET') {
      const meeting = await ctx.dbCall('getMeeting', id)
      if (!meeting) return json({ error: 'Meeting not found' }, 404)
      return data('meeting', meeting)
    }
    if (action === 'meeting-finish' && method === 'POST') {
      const meeting = await ctx.dbCall('finishMeeting', id)
      if (!meeting) return json({ error: 'Meeting not found' }, 404)
      return data('meeting', meeting)
    }
    if (action === 'subtasks' && method === 'POST') {
      const body = await parseBody(req)
      return data('task', await ctx.dbCall('createSubtask', id, body.title))
    }
    if (action === 'notes' && method === 'GET') return data('notes', await ctx.dbCall('listNotes', id))
    if (action === 'notes' && method === 'POST') {
      const body = await parseBody(req)
      return data('note', await ctx.dbCall('addNote', id, body.body))
    }
    if (action === 'agent-jobs' && method === 'GET') return data('jobs', await ctx.dbCall('listAgentJobs', id))
    if (action === 'agent-jobs' && method === 'POST') {
      const body = await parseBody(req)
      return data('job', await ctx.dbCall('createAgentJob', id, body.userMessage ?? null))
    }
    if (action === 'title' && method === 'PATCH') {
      const body = await parseBody(req)
      return resultOr404(await ctx.dbCall('updateTaskTitle', id, body.title))
    }
    if (action === 'description' && method === 'PATCH') {
      const body = await parseBody(req)
      return resultOr404(await ctx.dbCall('updateTaskDescription', id, body.description ?? null))
    }
    if (action === 'due-date' && method === 'PATCH') {
      const body = await parseBody(req)
      return resultOr404(await ctx.dbCall('updateTaskDueDate', id, body.due_date ?? body.dueDate ?? null))
    }
    if (action === 'recurrence' && method === 'PATCH') {
      const body = await parseBody(req)
      return resultOr404(await ctx.dbCall('updateTaskRecurrence', id, body.recurrence ?? null))
    }
    if (action === 'links' && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('addTaskLink', id, body.url))
    }
    if (action === 'actions' && method === 'POST') {
      const body = await parseBody(req)
      const verb = parts[3]
      if (verb === 'complete') return result(await ctx.dbCall('completeTask', id, body.note ?? null))
      if (verb === 'complete-with-subtasks') return result(await ctx.dbCall('completeTaskWithSubtasks', id, body.note ?? null))
      if (verb === 'uncomplete') return result(await ctx.dbCall('uncompleteTask', id))
      if (verb === 'skip') return result(await ctx.dbCall('skipTask', id))
      if (verb === 'activate') return result(await ctx.dbCall('activateTask', id))
      if (verb === 'snooze') return result(await ctx.dbCall('snoozeTask', id, body.until))
    }
  }

  if (resource === 'daily-notes' && id === 'search' && method === 'POST') {
    return data('results', await ctx.dbCall('searchDailyNotesDb', await parseBody(req)))
  }

  if (resource === 'daily-notes' && !id && method === 'GET') {
    return data('results', await ctx.dbCall('searchDailyNotesDb', {
      query: url.searchParams.get('query') ?? '',
      date_from: url.searchParams.get('date_from') ?? url.searchParams.get('from') ?? undefined,
      date_to: url.searchParams.get('date_to') ?? url.searchParams.get('to') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
    }))
  }

  if (resource === 'daily-notes' && id) {
    if (method === 'GET') return data('note', await ctx.dbCall('getDailyNote', id))
    if (method === 'PUT') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('saveDailyNote', id, body.content ?? ''))
    }
  }

  if (resource === 'contexts') {
    if (!id && method === 'GET') return data('contexts', await ctx.dbCall('listContexts'))
    if (!id && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('createContext', body.slug, body.label, body.color))
    }
    if (id && method === 'PATCH') return result(await ctx.dbCall('updateContext', id, await parseBody(req)))
    if (id && method === 'DELETE') return result(await ctx.dbCall('deleteContext', id))
  }

  if (resource === 'projects') {
    if (!id && method === 'GET') {
      return data('projects', await ctx.dbCall('listProjects', boolParam(url.searchParams.get('includeArchived'))))
    }
    if (!id && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('createProjectExplicit', body.name))
    }
    if (id === 'summaries' && method === 'GET') return data('summaries', await ctx.dbCall('getProjectSummaries'))
    if (!id) return null
    if (!action && method === 'GET') return data('project', await ctx.dbCall('getProjectDetail', id))
    if (!action && method === 'PATCH') return result(await ctx.dbCall('updateProject', id, await parseBody(req)))
    if (!action && method === 'DELETE') return result(await ctx.dbCall('deleteProject', id))
    if (action === 'rename' && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('renameProject', id, body.name))
    }
    if (action === 'context' && method === 'PUT') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('setProjectContext', id, body.context))
    }
    if (action === 'archive' && method === 'POST') return result(await ctx.dbCall('archiveProject', id))
    if (action === 'unarchive' && method === 'POST') return result(await ctx.dbCall('unarchiveProject', id))
  }

  if (resource === 'agents') {
    if (!id && method === 'GET') return data('agents', await agentsForSettings(ctx))
    if (id === 'rescan' && method === 'POST') {
      await runAgentScan(ctx)
      return ok()
    }
    if (id === 'db' && method === 'GET') return data('agents', await ctx.dbCall('listAgentsDb'))
  }

  if (resource === 'integrations') {
    if (!id && method === 'GET') return data('integrations', ctx.integrations?.status() ?? {})
    if (id && !action && method === 'GET') {
      const integration = ctx.integrations?.get(id)
      return integration ? data('integration', integration.status()) : json({ error: 'Not found' }, 404)
    }
    if (id && action === 'poll' && method === 'POST') {
      const integration = ctx.integrations?.get(id)
      if (!integration?.tick) return json({ error: 'Not found' }, 404)
      await (integration.pollNow ?? integration.tick)()
      return data('integration', integration.status())
    }
  }

  if (resource === 'capabilities') {
    const filterFromQuery = () => ({
      context: url.searchParams.get('context') ?? undefined,
      project: url.searchParams.get('project') ?? undefined,
      kind: url.searchParams.get('kind') ?? undefined,
      active: optionalBoolParam(url.searchParams.get('active')),
    })
    if (!id && method === 'GET') {
      const query = url.searchParams.get('query') ?? url.searchParams.get('q')
      if (query) {
        return data('capabilities', await ctx.dbCall('searchCapabilitiesDb', {
          ...filterFromQuery(),
          query,
          limit: parseInt(url.searchParams.get('limit') ?? '20', 10),
        }))
      }
      return data('capabilities', await ctx.dbCall('listCapabilitiesDb', filterFromQuery()))
    }
    if (id === 'search' && method === 'POST') {
      return data('capabilities', await ctx.dbCall('searchCapabilitiesDb', await parseBody(req)))
    }
    if (id === 'rescan' && method === 'POST') {
      const agents = await runAgentScan(ctx)
      return ok({ count: agents.length })
    }
    if (id && !action && method === 'GET') {
      const capability = await ctx.dbCall('getCapabilityDb', { id })
      if (!capability) return json({ error: 'Capability not found' }, 404)
      return data('capability', capability)
    }
  }

  if (resource === 'agent-jobs' && !id && method === 'GET' && url.searchParams.get('active') === '1') {
    return data('jobs', await ctx.dbCall('listActiveAgentJobs'))
  }

  if (resource === 'agent-jobs' && id && method === 'GET') {
    return data('job', await ctx.dbCall('getAgentJob', id))
  }

  if (resource === 'habits') {
    if (!id && method === 'GET') return data('habits', await ctx.dbCall('listHabits', dateParam(url.searchParams.get('date'))))
    if (!id && method === 'POST') return data('habit', await ctx.dbCall('createHabit', await parseBody(req)))
    if (id && !action && method === 'PATCH') return result(await ctx.dbCall('updateHabit', requireBodyId(id, await parseBody(req))))
    if (id && action === 'history' && method === 'GET') {
      const start = url.searchParams.get('start')
      const end = url.searchParams.get('end')
      if (!start || !end) throw badRequest('start and end (YYYY-MM-DD) are required')
      return data('history', await ctx.dbCall('getHabitHistory', id, start, end))
    }
    if (id && action === 'log' && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('logHabit', id, body.date, body.status, body.notes ?? null))
    }
    if (id && action === 'log' && method === 'DELETE') {
      return result(await ctx.dbCall('unlogHabit', id, url.searchParams.get('date')))
    }
  }

  if (resource === 'incidents' && method === 'GET') {
    if (id) return data('incident', await ctx.dbCall('getIncident',id))
    return data('incidents',await ctx.dbCall('listIncidents',{status:url.searchParams.get('status') ?? 'open'}))
  }

  if (resource === 'heartbeats') {
    if (!id && method === 'GET') return data('heartbeats', await ctx.dbCall('listHeartbeats'))
    if (!id && method === 'POST') return data('heartbeat', await ctx.dbCall('createHeartbeat', await parseBody(req)))
    // Validate a schedule without saving it: the normalized fields, the next three cron runs, and the
    // server's timezone (the default for a new cron schedule). An empty body returns just the default.
    if (id === 'schedule-preview' && !action && method === 'POST') {
      const schedule = resolveHeartbeatSchedule(await parseBody(req))
      return data('preview', { ...schedule, server_timezone: serverTimeZone(), upcoming_runs: heartbeatUpcomingRuns(schedule) })
    }
    if (id && !action && method === 'PATCH') return data('heartbeat', await ctx.dbCall('updateHeartbeat', id, await parseBody(req)))
    if (id && !action && method === 'DELETE') return result(await ctx.dbCall('deleteHeartbeat', id))
    if (id && action === 'toggle' && method === 'POST') return data('heartbeat', await ctx.dbCall('toggleHeartbeat', id))
    if (id && action === 'jobs' && method === 'GET') {
      return data('jobs', await ctx.dbCall('listHeartbeatJobs', id, parseInt(url.searchParams.get('limit') ?? '10', 10)))
    }
  }

  // Agent-to-agent threads (docs/agent-to-agent-threads.md). Owner-facing: these routes sit behind
  // the full_access gate in server/index.js and act as the human participant. Agents use the MCP
  // tools in mcp/tools/threads.js, which resolve their identity from the job they run in.
  if (resource === 'threads') {
    const sp = url.searchParams
    // Cross-box peers (step 3). Outbound keys (the ones peers issued this box) are write-only here:
    // stored by PUT, never returned. Inbound keys (the ones this box issues) are created by
    // .../issue, shown once, and are ordinary auth_tokens rows scoped thread_peer:<name>.
    if (id === 'peers') {
      const name = action ? validatePeerName(action) : null
      const verb = parts[3]
      if (!name && method === 'GET') {
        return ok({
          instance_name: threadSettings(ctx.loadSettings()).instanceName,
          peers: await ctx.dbCall('listThreadPeersDb'),
          issued: ctx.peerKeys?.list() ?? [],
        })
      }
      if (name && !verb && method === 'PUT') {
        const body = await parseBody(req)
        return data('peer', await ctx.dbCall('upsertThreadPeerDb', { name, url: body.url, token: body.token }))
      }
      if (name && !verb && method === 'DELETE') {
        const removed = await ctx.dbCall('removeThreadPeerDb', name)
        const revoked = ctx.peerKeys?.revoke(name) ?? 0
        return ok({ ...removed, revoked_keys: revoked })
      }
      if (name && verb === 'issue' && method === 'POST') {
        if (!ctx.peerKeys) throw badRequest('Peer keys are unavailable on this server')
        // One key per direction per pair: issuing again replaces (revokes) the previous key.
        return ok({ peer: name, key: ctx.peerKeys.issue(name) })
      }
      if (name && verb === 'test' && method === 'POST') {
        return ok({ result: await testThreadPeer({ dbCall: ctx.dbCall, name }) })
      }
      return null
    }
    if (!id && method === 'GET') {
      return data('threads', await ctx.dbCall('listThreadsDb', {
        status: sp.get('status') || null,
        task_id: sp.get('task_id') || null,
        project: sp.get('project') || null,
        limit: sp.get('limit') ?? undefined,
      }))
    }
    if (!id && method === 'POST') {
      const body = await parseBody(req)
      const opened = await ctx.dbCall('openThreadDb', {
        subject: body.subject,
        task_id: body.task_id ?? body.taskId ?? null,
        participants: body.participants ?? [],
      }, ctx.loadSettings())
      ctx.notify?.({ type: 'thread:message', threadId: opened.thread.id })
      return data('thread', opened)
    }
    if (!id) return null
    if (!action && method === 'GET') {
      return data('thread', await ctx.dbCall('getThreadDb', id, { tail: sp.get('tail') ?? undefined }))
    }
    if (action === 'messages' && method === 'GET') {
      return data('messages', await ctx.dbCall('readThreadMessagesDb', id, {
        since_seq: sp.get('since_seq') ?? 0,
        limit: sp.get('limit') ?? undefined,
        markRead: sp.get('mark_read') !== '0',
      }))
    }
    if (action === 'messages' && method === 'POST') {
      const body = await parseBody(req)
      const posted = await ctx.dbCall('postThreadMessageDb', id, { body: body.body, idempotency_key: body.idempotency_key ?? null })
      ctx.notify?.({ type: 'thread:message', threadId: id })
      return data('message', posted.message)
    }
    if (action === 'read' && method === 'POST') {
      const body = await parseBody(req)
      return result(await ctx.dbCall('markThreadReadDb', id, body.seq))
    }
    if (action === 'actions' && method === 'POST') {
      const verb = parts[3]
      const body = await parseBody(req)
      if (verb === 'close') {
        const closed = await ctx.dbCall('closeThreadDb', id, body.decision)
        ctx.notify?.({ type: 'thread:message', threadId: id })
        return data('thread', closed)
      }
      if (verb === 'freeze') {
        const frozen = await ctx.dbCall('freezeThreadDb', id)
        ctx.notify?.({ type: 'thread:message', threadId: id })
        return data('thread', frozen)
      }
    }
  }

  // Questions inbox (server/questions.js). Owner-facing: list, answer, withdraw. Agents ask and
  // collect answers through the MCP tools in mcp/tools/questions.js.
  if (resource === 'questions') {
    const sp = url.searchParams
    if (!id && method === 'GET') {
      // Cards addressed to an agent are left out unless asked for (audience=agents, or all), so an
      // app from before they existed never shows one. The echo tells a newer app the server
      // understood; an older server sends none and the app shows no "With <agent>" section.
      const audience = sp.get('audience') || 'person'
      return json({ ok: true, audience, ...await ctx.dbCall('listQuestionsDb', {
        audience,
        addressed_to: sp.get('addressed_to') || null,
        status: sp.get('status') || (sp.get('decided_by') ? 'all' : 'open'),
        agent_path: sp.get('agent_path') || null,
        task_id: sp.get('task_id') || null,
        session_id: sp.get('session_id') || null,
        decided_by: sp.get('decided_by'),
        decided_from: sp.get('decided_from'),
        decided_before: sp.get('decided_before'),
        limit: sp.get('limit') ?? undefined,
      }) })
    }
    if (id === 'counts' && !action && method === 'GET') return data('counts', await ctx.dbCall('countOpenQuestionsDb'))
    if (!id) return null
    if (!action && method === 'GET') return data('question', await ctx.dbCall('getQuestionDb', id))
    if ((action === 'answer' || action === 'overrule' || action === 'reason') && method === 'POST') {
      const body = await parseBody(req)
      // A delegate call accidentally aimed at the owner API must never become a human tap.
      if (req.headers?.['x-qalatra-delegate-key'] !== undefined || body.as_delegate) {
        return json({ error: 'Delegates must use MCP answer_question. Only the owner may overrule or give a reason.' }, 403)
      }
      // Why the owner edited, declined or overrode the card. Stored beside the answer and nothing
      // more: no finishAnsweredQuestion, so the answer is never delivered or acted on a second time.
      if (action === 'reason') {
        const question = await ctx.dbCall('setQuestionReasonDb', id, { reason: body.reason ?? null, revision: body.revision ?? null })
        ctx.notify?.({ type: 'question:changed', questionId: id })
        return data('question', question)
      }
      if (action === 'overrule') {
        const reopened = await ctx.dbCall('overruleQuestionDb', id)
        ctx.notify?.({ type: 'question:changed', questionId: id })
        return data('question', reopened)
      }
      // `revision` is the one the person's card was showing; a stale one is refused (questions.js).
      const answered = await ctx.dbCall('answerQuestionDb', id, { choices: body.choices ?? [], text: body.text ?? null, revision: body.revision ?? null })
      return data('question', (await finishAnsweredQuestion(ctx, id, answered)).question)
    }
    // "Talk about this": open (or reopen) the chat this card is discussed in. The card stays open.
    if (action === 'discuss' && method === 'POST' && ctx.conversations) {
      if (req.headers?.['x-qalatra-delegate-key'] !== undefined) {
        return json({ error: 'Only the owner starts a discussion about a card.' }, 403)
      }
      const opened = await discussQuestion(ctx, id)
      return json({ ok: true, ...opened })
    }
    // The app typed this answer into a chat running on another server (a laptop copy): record it
    // as delivered here, where the question lives.
    if (action === 'delivered' && method === 'POST') {
      const q = await ctx.dbCall('getQuestionDb', id)
      if (q.status !== 'answered') throw badRequest('Only an answered question can be delivered')
      const body = await parseBody(req)
      const receipt = await ctx.dbCall('markQuestionDeliveredDb', id, body.revision ?? q.revision)
      if (!receipt.ok) return json({ error: 'The answer has changed' }, 409)
      ctx.notify?.({ type: 'question:changed', questionId: id })
      return data('question', await ctx.dbCall('getQuestionDb', id))
    }
    if (action === 'withdraw' && method === 'POST') {
      const body = await parseBody(req)
      const withdrawn = await ctx.dbCall('withdrawQuestionDb', id, body.reason ?? null)
      ctx.notify?.({ type: 'question:changed', questionId: id })
      return data('question', withdrawn)
    }
  }

  // Agent directory (server/agent-profiles.js): the Agents tab's tiles, categories and per-agent
  // profile. The path travels in the query/body, never the URL path, since it contains slashes.
  if (resource === 'agent-directory') {
    if (!id && method === 'GET') return data('directory', await ctx.dbCall('getAgentDirectoryDb', url.searchParams.get('agent_path') || null))
    // Add agent: give a folder under the agents root an agent.config, rescan, return it as listed.
    if (id === 'agents' && !action && method === 'POST') {
      const added = addAgentFolder(await parseBody(req), ctx.loadSettings())
      await runAgentScan(ctx)
      ctx.notify?.({ type: 'agent-directory:changed' })
      const directory = await ctx.dbCall('getAgentDirectoryDb', added.path)
      return data('added', { ...added, agent: directory.agents?.[0] ?? null })
    }
    // Which of these folders exist on this machine: the app pairs a remote server's agents with
    // their copies here (Settings → Instances → local copy) before offering "Run on: Laptop".
    if (id === 'folders' && !action && method === 'POST') {
      return data('folders', checkFolders((await parseBody(req)).paths))
    }
    if (id === 'profile' && !action && method === 'PATCH') {
      const profile = await ctx.dbCall('updateAgentProfileDb', await parseBody(req))
      ctx.notify?.({ type: 'agent-directory:changed' })
      return data('agent', profile)
    }
  }
  if (resource === 'agent-categories') {
    if (!id && method === 'POST') {
      const created = await ctx.dbCall('createAgentCategoryDb', await parseBody(req))
      ctx.notify?.({ type: 'agent-directory:changed' })
      return data('category', created)
    }
    if (id && !action && method === 'PATCH') {
      const updated = await ctx.dbCall('updateAgentCategoryDb', id, await parseBody(req))
      ctx.notify?.({ type: 'agent-directory:changed' })
      return data('category', updated)
    }
    if (id && !action && method === 'DELETE') {
      const deleted = await ctx.dbCall('deleteAgentCategoryDb', id)
      ctx.notify?.({ type: 'agent-directory:changed' })
      return data('deleted', deleted)
    }
  }

  // Conversations (server/conversations.js + server/conversation-service.js): long free-form chats
  // with an agent, kept apart from tasks. Agent paths travel in query/body, never the URL path.
  if (resource === 'conversations' && ctx.conversations) {
    const svc = ctx.conversations
    if (!id && method === 'GET') {
      return data('conversations', await svc.list({ agent_path: url.searchParams.get('agent_path') || null, status: url.searchParams.get('status') || 'open' }))
    }
    if (!id && method === 'POST') {
      const body = await parseBody(req)
      assertFolder(body.agent_path)
      const created = await ctx.dbCall('createConversationDb', body)
      ctx.notify?.({ type: 'conversation:changed', conversationId: created.id })
      const conv = typeof body.message === 'string' && body.message.trim()
        ? await svc.send(created.id, body.message)
        : await svc.get(created.id)
      return data('conversation', conv)
    }
    if (id === 'clear-closed' && !action && method === 'POST') {
      const cleared = await ctx.dbCall('clearClosedConversationsDb', await parseBody(req))
      ctx.notify?.({ type: 'conversation:changed' })
      return data('cleared', cleared)
    }
    // Which agents this machine can run (installed, signed in, OpenCode's models), plus settings' choices.
    if (id === 'runtimes' && !action && method === 'GET') return data('agents', await availableAgents(ctx.loadSettings(), { fresh: url.searchParams.get('fresh') === '1' }))
    if (id === 'sessions' && !action && method === 'GET') {
      return data('sessions', await svc.sessionsForFolder(url.searchParams.get('agent_path'), url.searchParams.get('runtime') || 'claude', url.searchParams.get('claude_profile')))
    }
    if (id && !action && method === 'GET') return data('conversation', await svc.get(id, { withTranscript: true }))
    if (id && !action && method === 'PATCH') return data('conversation', await svc.update(id, await parseBody(req)))
    if (id && action === 'transcript' && method === 'GET') {
      const p = url.searchParams
      return data('chat', await svc.transcript(id, {
        limit: p.get('limit') ? Number(p.get('limit')) : 150,
        before: p.get('before') != null ? Number(p.get('before')) : null,
        after: p.get('after') != null ? Number(p.get('after')) : null,
      }))
    }
    if (id && action === 'questions' && method === 'GET') {
      return data('questions', await ctx.dbCall('listConversationQuestionsDb', id, { sessionId: url.searchParams.get('session_id') || null }))
    }
    // An answer given on another server (where this chat's agent asked it) typed into this chat.
    if (id && action === 'deliver-answer' && method === 'POST') {
      const body = await parseBody(req)
      return data('conversation', await svc.deliverForeignAnswer(id, body.question))
    }
    if (id && action === 'tasks' && method === 'GET') return data('tasks', await ctx.dbCall('listConversationTasksDb', id))
    // Raw file body (the composer's attach). Stored in the agent's folder on this server; the
    // composer then names the saved path in the message so the agent can open it.
    if (id && action === 'files' && method === 'POST') {
      const declared = Number(req.headers['content-length'] || 0)
      if (declared > MAX_CONVERSATION_FILE_BYTES) {
        const err = new Error(`Files are limited to ${MAX_CONVERSATION_FILE_BYTES / 1024 / 1024} MB`); err.status = 413; throw err
      }
      const conv = await ctx.dbCall('getConversationDb', id)
      const buffer = await parseRawBody(req)
      return data('file', saveConversationFile(conv, url.searchParams.get('name'), buffer))
    }
    if (id && action === 'messages' && method === 'POST') {
      const body = await parseBody(req)
      return data('conversation', await svc.send(id, body.text))
    }
    // Answer the question a Live terminal's Claude is waiting on (AskUserQuestion), by keystroke.
    if (id && action === 'answer-prompt' && method === 'POST') return data('conversation', await svc.answerPrompt(id, await parseBody(req)))
    // Claude exited in the Live terminal: run it again on a session picked from the folder's recent ones.
    if (id && action === 'resume-live' && method === 'POST') return data('conversation', await svc.resumeLive(id, await parseBody(req)))
    if (id && action === 'pause' && method === 'POST') return data('conversation', await svc.pause(id))
    if (id && action === 'close' && method === 'POST') {
      const body = await parseBody(req)
      return data('conversation', await svc.close(id, { force: body.force === true }))
    }
    if (id && action === 'reopen' && method === 'POST') {
      const conv = await ctx.dbCall('reopenConversationDb', id)
      ctx.notify?.({ type: 'conversation:changed', conversationId: id })
      return data('conversation', svc.enrich(conv))
    }
    if (id && action === 'terminal' && method === 'POST') return data('terminal', await svc.openTerminal(id))
  }

  if (resource === 'settings') {
    if (!id && method === 'GET') return data('settings', ctx.loadSettings())
    if (id === 'worker' && method === 'GET') return data('worker', agentWorkerStatus(ctx.loadSettings()))
    if (!id && (method === 'PUT' || method === 'PATCH')) {
      const body = await parseBody(req)
      validateSettings(body)
      // Merge synchronously after parsing, preserving other settings even across parallel PATCHes.
      ctx.saveSettings(method === 'PATCH' ? { ...ctx.loadSettings(), ...body } : body)
      return ok()
    }
    if (id === 'export' && method === 'GET') return ok({ json: JSON.stringify(ctx.loadSettings(), null, 2) })
    if (id === 'import' && method === 'POST') {
      const body = await parseBody(req)
      let parsed
      try { parsed = JSON.parse(body.json) } catch { throw badRequest('Invalid settings JSON') }
      validateSettings(parsed)
      ctx.saveSettings(parsed)
      return ok()
    }
  }

  if (resource === 'mcp') {
    if (!id && method === 'GET') {
      const settings = ctx.loadSettings()
      return ok({ port: parseInt(settings.mcpPort ?? '3457', 10), isHttpConfigured: false, currentEntry: null })
    }
    if (!id && method === 'PUT') {
      const body = await parseBody(req)
      const port = parseInt(body.port, 10)
      if (Number.isNaN(port) || port < 1024 || port > 65535) throw badRequest('Invalid port')
      const settings = ctx.loadSettings()
      settings.mcpPort = port
      ctx.saveSettings(settings)
      return ok({ port, url: `http://127.0.0.1:${port}/mcp`, restartRequired: true })
    }
  }

  if (resource === 's3' && id === 'test' && method === 'POST') {
    return result(await testS3Connection(await parseBody(req)))
  }

  if (resource === 'attachments' && id === 'sync' && method === 'POST') {
    return result(await syncPendingAttachments(ctx))
  }

  if (resource === 'key') {
    if (!id && method === 'GET') return ok(keyStatus(ctx.dataDir))
    if (!id && method === 'POST') return result(generateKey(ctx.dataDir))
    if (id === 'export' && method === 'GET') return result(exportKey(ctx.dataDir))
    if (id === 'import' && method === 'PUT') {
      const body = await parseBody(req)
      return result(importKey(ctx.dataDir, body.base64))
    }
  }

  if (resource === 'backup') {
    if (!id && method === 'POST') return result(await runBackup(ctx))
    if (!id && method === 'GET') return result(await listBackups(ctx))
    if (id === 'status' && method === 'GET') return ok(backupStatus())
    if (id === 'restore' && method === 'POST') {
      const body = await parseBody(req)
      return result(await restoreBackup(ctx, body.key))
    }
  }

  return null
}
