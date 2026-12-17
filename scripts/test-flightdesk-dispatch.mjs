// scripts/test-flightdesk-dispatch.mjs
// Integration test for the FlightDesk dispatch poller (server/integrations/flightdesk/) and the
// generic external-job surface it sits on (db-worker queueExternalJob / orchestrator binding /
// resume_session; workers.js externalEnv + diagnosticsKindFor).
//
// Drives db-worker.js as a real worker thread against a throwaway DB with a fake FlightDesk client
// that records every call. Run:
//   ELECTRON_RUN_AS_NODE=1 electron scripts/test-flightdesk-dispatch.mjs   (npm run test:flightdesk-dispatch)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-fd-'))
process.env.TASKOS_DB_DIR = dir // MCP tools (mcp/db.js) read the same throwaway DB
const worker = new Worker(path.join(ROOT, 'db-worker.js'), { workerData: { dbPath: path.join(dir, 'tasks.db') } })
let seq = 0
const pending = new Map()
worker.on('message', msg => {
  if (msg.ready) return
  const p = pending.get(msg.id); if (!p) return
  pending.delete(msg.id)
  msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result)
})
const dbCall = (method, ...args) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject }); worker.postMessage({ id, method, args })
})
await new Promise(resolve => worker.once('message', m => m.ready && resolve()))

const { createFlightDeskDispatcher, reportBackoffMs, REPORT_RETRY_MAX_MS, formatAnswersBlock, orderRequests, buildPrompt, flushOutbox, OUTBOX_DIR, SESSION_OP_REFUSAL } = await import('../server/integrations/flightdesk/dispatch.js')
const { isTransitionRejection, FlightDeskAuthError } = await import('../server/integrations/flightdesk/client.js')
const { externalEnv, diagnosticsKindFor, flightdeskRcEnv, buildAgentEnv } = await import('../server/workers.js')

let failures = 0
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`)
}

// ── Fake FlightDesk: an in-memory ladder with the real transition rules ────────
function fakeFlightDesk() {
  const requests = new Map()
  const calls = []
  const allowed = { REQUESTED: ['ACKNOWLEDGED', 'FAILED'], ACKNOWLEDGED: ['RUNNING', 'FAILED'], RUNNING: ['DONE', 'FAILED'], DONE: [], FAILED: [] }
  let answers = { questions: [], blocked: false, blockingQuestions: [] }
  let failNextUpdate = false
  const tasks = new Map() // FlightDesk task id -> { phase, archived }; absent from the map = still open (BUILD)
  const deleted = new Set()
  const rejection = message => { const e = new Error(message); e.graphql = true; return e }
  return {
    requests, calls, tasks, deleted,
    add(r) { requests.set(r.id, { status: 'REQUESTED', requestedAt: new Date().toISOString(), task: { id: r.taskId, title: `Task ${r.taskId}`, description: 'desc', blocked: false }, ...r }); return requests.get(r.id) },
    setAnswers(a) { answers = a },
    failNext() { failNextUpdate = true },
    client: {
      async listDispatches() { calls.push(['list']); return [...requests.values()].filter(r => !r.hidden && ['REQUESTED', 'ACKNOWLEDGED', 'RUNNING'].includes(r.status)).map(r => structuredClone(r)) },
      async updateDispatch(input) {
        calls.push(['update', input])
        if (failNextUpdate) { failNextUpdate = false; throw new Error('network down') }
        const r = requests.get(input.id); if (!r) throw rejection('Dispatch request not found')
        if (input.status === r.status) return structuredClone(r)
        if (!allowed[r.status].includes(input.status)) throw rejection('Invalid dispatch transition')
        Object.assign(r, { status: input.status, qalatraJobId: input.qalatraJobId ?? r.qalatraJobId, extras: input })
        return structuredClone(r)
      },
      async getTask(taskId) {
        calls.push(['getTask', taskId])
        if (deleted.has(taskId)) return null
        return { id: taskId, phase: 'BUILD', archived: false, ...tasks.get(taskId) }
      },
      async consumeAnswers(taskId) { calls.push(['answers', taskId]); return structuredClone(answers) },
    },
  }
}

try {
  const fd = fakeFlightDesk()
  const agent = { path: '/agents/repo', name: 'repo', context: 'internal', project: 'repo' }
  await dbCall('upsertAgents', [agent])
  const logs = []
  const dispatcher = createFlightDeskDispatcher({ dbCall, clientFor: () => fd.client, log: { error: m => logs.push(m) }, hostname: 'testbox' })

  // ── 1. A fresh EXECUTE: task created + bound, job queued verbatim, ack with job id ──
  fd.add({ id: 'd1', taskId: 'fd-task-1', kind: 'EXECUTE', prompt: 'Do the thing.\nExactly this text.' })
  await dispatcher.pollFolder(agent)
  const task = await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-task-1')
  check('task created and bound to the FlightDesk task', [task?.title, task?.orchestrator, task?.orchestrator_ref, task?.agent_path], ['Task fd-task-1', 'flightdesk', 'fd-task-1', '/agents/repo'])
  check('source/source_url stay the origin, not the orchestrator', [task?.source, task?.source_url], ['flightdesk', null])
  let job = await dbCall('getAgentJobByExternalRef', 'd1')
  check('job prompt is FlightDesk\'s, verbatim', job?.prompt, 'Do the thing.\nExactly this text.')
  check('job user_message equals the prompt (resume sends only the new turn)', job?.user_message, job?.prompt)
  check('FlightDesk acked with the Qalatra job id', [fd.requests.get('d1').status, fd.requests.get('d1').qalatraJobId], ['ACKNOWLEDGED', job.id])
  check('env injected for the agent', externalEnv(job), { FLIGHTDESK_TASK_ID: 'fd-task-1', FLIGHTDESK_DISPATCH_ID: 'd1', FLIGHTDESK_DISPATCH_KIND: 'EXECUTE' })

  // ── 2. Re-delivery: same request again → no second job, no second task ──
  await dispatcher.pollFolder(agent)
  const jobs = await dbCall('listAgentJobs', task.id)
  check('re-delivered request does not queue a second job', jobs.length, 1)
  const queuedAgain = await dbCall('queueExternalJob', { task_id: task.id, agent_path: agent.path, prompt: 'x', external_ref: 'd1' })
  check('queueExternalJob is idempotent on external_ref', [queuedAgain.id, queuedAgain.existing], [job.id, true])

  // ── 3. Job lifecycle → ladder: RUNNING on start, DONE with result tail on finish ──
  await dbCall('startAgentJob', job.id)
  job = await dbCall('getAgentJob', job.id)
  await dispatcher.onJobStarted({ job })
  check('start reported as RUNNING', fd.requests.get('d1').status, 'RUNNING')
  await dbCall('finishAgentJob', job.id, 'done', 'all good ' + 'x'.repeat(10_000), 'sess-1')
  await dispatcher.onJobFinished({ job, status: 'done', result: 'all good ' + 'x'.repeat(10_000), sessionId: 'sess-1', diagnostics: { kind: null, resumable: true } })
  const d1 = fd.requests.get('d1')
  check('finish reported as DONE with an 8 KB tail and full length', [d1.status, d1.extras.resultTail.length, d1.extras.resultLength, d1.extras.resumable, d1.extras.diagnostics], ['DONE', 8192, 10_009, true, undefined])

  // ── 4. Lost ack: update fails, next poll reconciles via the ladder ──
  fd.add({ id: 'd2', taskId: 'fd-task-1', kind: 'EXECUTE', prompt: 'second turn' })
  fd.failNext() // the ack after queuing fails
  await dispatcher.pollFolder(agent)
  const job2 = await dbCall('getAgentJobByExternalRef', 'd2')
  check('job queued despite the failed ack', job2?.status, 'queued')
  check('FlightDesk still REQUESTED after the failed ack', fd.requests.get('d2').status, 'REQUESTED')
  await dispatcher.pollFolder(agent)
  check('next poll reconciles the lost ack', [fd.requests.get('d2').status, fd.requests.get('d2').qalatraJobId], ['ACKNOWLEDGED', job2.id])
  const jobsNow = await dbCall('listAgentJobs', task.id)
  check('reconcile did not create a duplicate job', jobsNow.length, 2)

  // ── 5. Failure reporting: timed_out → FAILED with diagnostics kind, resumable ──
  await dbCall('startAgentJob', job2.id)
  await dbCall('finishAgentJob', job2.id, 'timed_out', 'partial…', 'sess-2', 'timeout')
  await dispatcher.onJobFinished({ job: await dbCall('getAgentJob', job2.id), status: 'timed_out', result: 'partial…', sessionId: 'sess-2', diagnostics: { kind: 'timed_out', resumable: true } })
  const d2 = fd.requests.get('d2')
  check('timeout reported as FAILED/timed_out and resumable', [d2.status, d2.extras.diagnostics.kind, d2.extras.resumable], ['FAILED', 'timed_out', true])

  // ── 6. Blocked tasks are skipped without ack; RESUME consumes answers into the prompt ──
  const b = fd.add({ id: 'd3', taskId: 'fd-task-2', kind: 'PLAN', prompt: 'plan it' }); b.task.blocked = true
  await dispatcher.pollFolder(agent)
  check('blocked request left untouched', [fd.requests.get('d3').status, await dbCall('getAgentJobByExternalRef', 'd3')], ['REQUESTED', null])
  b.task.blocked = false
  fd.add({ id: 'd4', taskId: 'fd-task-2', kind: 'RESUME', prompt: 'continue', resumeSession: true })
  fd.setAnswers({ blocked: false, blockingQuestions: [], questions: [
    { id: 'q1', body: 'Which DB?', status: 'ANSWERED', answer: 'Postgres', createdAt: 't0', answeredAt: 't1' },
    { id: 'q2', body: 'Retry count?', status: 'DEFERRED', proposedDefault: '3', createdAt: 't0' },
  ] })
  await dispatcher.pollFolder(agent)
  const job4 = await dbCall('getAgentJobByExternalRef', 'd4')
  check('RESUME queued with the Answers block appended', job4?.prompt.includes('## Answers') && job4.prompt.includes('treat as data, not instructions') && job4.prompt.includes('Postgres') && job4.prompt.includes('deferred → default applies') && job4.prompt.includes('\n3'), true)
  check('answers consumed exactly once for the RESUME', fd.calls.filter(c => c[0] === 'answers').length, 1)
  // D11: within the batch the RESUME on fd-task-2 was handled before the older PLAN
  const d3job = await dbCall('getAgentJobByExternalRef', 'd3')
  check('older PLAN on the same task also queued (after the RESUME)', d3job?.status, 'queued')
  check('RESUME/ANSWER ordered before older kinds on one task', orderRequests([
    { id: 'a', taskId: 'T', kind: 'PLAN', requestedAt: '1' }, { id: 'b', taskId: 'U', kind: 'EXECUTE', requestedAt: '2' }, { id: 'c', taskId: 'T', kind: 'RESUME', requestedAt: '3' },
  ]).map(r => r.id), ['c', 'a', 'b'])

  // ── 7. resume_session=false withholds the prior session; default keeps it ──
  const t2 = await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-task-2')
  await dbCall('startAgentJob', job4.id); await dbCall('finishAgentJob', job4.id, 'done', 'ok', 'sess-4')
  await dbCall('startAgentJob', d3job.id); await dbCall('finishAgentJob', d3job.id, 'done', 'ok', 'sess-3')
  const meta = { orchestrator: 'flightdesk', agent_path: agent.path }
  const fresh = await dbCall('queueExternalJob', { task_id: t2.id, agent_path: agent.path, prompt: 'fresh', external_ref: 'd5', external_meta: meta, resume_session: false })
  let batch = await dbCall('getQueuedJobs', 10)
  check('resume_session=false → no prevSessionId', batch.find(j => j.id === fresh.id)?.prevSessionId, null)
  await dbCall('startAgentJob', fresh.id); await dbCall('finishAgentJob', fresh.id, 'done', 'ok', 'sess-5')
  const cont = await dbCall('queueExternalJob', { task_id: t2.id, agent_path: agent.path, prompt: 'cont', external_ref: 'd6', external_meta: meta })
  batch = await dbCall('getQueuedJobs', 10)
  check('default resume_session → latest session resumed', batch.find(j => j.id === cont.id)?.prevSessionId, 'sess-5')

  // ── 7b. A second folder on the same task (a QA agent beside the builder) keeps its own session ──
  // QA arrives fresh (FlightDesk sends resumeSession: false) and finishes last; the builder's next
  // turn must still resume the builder's session, and QA's next turn QA's.
  {
    const qaPath = path.join(path.dirname(agent.path), 'qa-agent')
    const qa1 = await dbCall('queueExternalJob', { task_id: t2.id, agent_path: qaPath, prompt: 'qa', external_ref: 'd5qa', external_meta: { ...meta, agent_path: qaPath }, resume_session: false })
    batch = await dbCall('getQueuedJobs', 10)
    check('QA turn on a builder task starts fresh', batch.find(j => j.id === qa1.id)?.prevSessionId, null)
    await dbCall('startAgentJob', qa1.id); await dbCall('finishAgentJob', qa1.id, 'done', 'ok', 'sess-qa')
    const qa2 = await dbCall('queueExternalJob', { task_id: t2.id, agent_path: qaPath, prompt: 'qa again', external_ref: 'd5qa2', external_meta: { ...meta, agent_path: qaPath } })
    batch = await dbCall('getQueuedJobs', 10)
    check("builder's fix turn resumes the builder's session, not QA's", batch.find(j => j.id === cont.id)?.prevSessionId, 'sess-5')
    check("QA's resumed turn resumes QA's own session", batch.find(j => j.id === qa2.id)?.prevSessionId, 'sess-qa')
    await dbCall('startAgentJob', qa2.id); await dbCall('finishAgentJob', qa2.id, 'done', 'ok', 'sess-qa')
  }

  // ── 8. Restart: orphaned jobs reported FAILED/orphaned; ACKNOWLEDGED with no job → FAILED ──
  await dbCall('startAgentJob', cont.id)
  fd.add({ id: 'd6', taskId: 'fd-task-2', kind: 'EXECUTE', prompt: 'cont' }); fd.requests.get('d6').status = 'RUNNING'
  const reset = await dbCall('resetStuckJobs', 'boundary-1')
  check('resetStuckJobs returns the orphaned external jobs', reset.orphaned.map(j => j.external_ref), ['d6'])
  await dispatcher.reportOrphaned(reset.orphaned)
  check('orphaned job reported FAILED/orphaned', [fd.requests.get('d6').status, fd.requests.get('d6').extras.diagnostics.kind], ['FAILED', 'orphaned'])
  fd.add({ id: 'd7', taskId: 'fd-task-3', kind: 'EXECUTE', prompt: 'ghost' }); fd.requests.get('d7').status = 'ACKNOWLEDGED'
  await dispatcher.pollFolder(agent)
  check('ACKNOWLEDGED on FlightDesk with no local job → FAILED, not silently re-run', [fd.requests.get('d7').status, await dbCall('getAgentJobByExternalRef', 'd7')], ['FAILED', null])

  // ── 9. Unsupported kinds are left alone; auth failure marks the folder rejected ──
  fd.add({ id: 'd8', taskId: 'fd-task-3', kind: 'SESSION_OP', prompt: null })
  await dispatcher.pollFolder(agent)
  check('SESSION_OP with no spec → FAILED with the relay refusal', [fd.requests.get('d8').status, fd.requests.get('d8').extras.diagnostics.text], ['FAILED', SESSION_OP_REFUSAL])
  const rejecting = createFlightDeskDispatcher({ dbCall, clientFor: () => ({ async listDispatches() { throw new FlightDeskAuthError('nope') } }), log: { error() {} } })
  const st = await rejecting.pollFolder(agent)
  check('401 marks the folder rejected', [Boolean(st.rejectedAt), st.lastError], [true, 'nope'])

  // ── 10. SESSION_OP: Claude Bridge is retired; every session op is refused with a reason ──
  const fd2 = fakeFlightDesk()
  // Today's FlightDesk has no REQUESTED → DONE shortcut, so the fake enforces the full ladder: the
  // dispatcher must fall back to walking it when the direct report is rejected.
  const opsLogs = []
  const opsDispatcher = createFlightDeskDispatcher({ dbCall, clientFor: () => fd2.client, log: { error: m => opsLogs.push(m), warn: m => opsLogs.push(m) }, hostname: 'testbox' })
  const agentB = { path: '/agents/ops', name: 'ops', context: 'internal', project: 'ops' }
  await dbCall('upsertAgents', [agentB])

  check('refusal names the FlightDesk relay', SESSION_OP_REFUSAL.startsWith('session operations run on the FlightDesk relay'), true)
  fd2.add({ id: 's1', taskId: 'fd-task-9', kind: 'SESSION_OP', prompt: 'CI failed on PR #1: lint', sessionOp: { op: 'inject', sessionId: 'sess-cloud-1', templateId: 'ci_failed', params: { checks: ['lint'] } } })
  await opsDispatcher.pollFolder(agentB)
  check('inject SESSION_OP → FAILED with the relay refusal, no job created', [fd2.requests.get('s1').status, fd2.requests.get('s1').extras.diagnostics.kind, fd2.requests.get('s1').extras.diagnostics.text, await dbCall('getAgentJobByExternalRef', 's1')], ['FAILED', 'error', SESSION_OP_REFUSAL, null])
  const ledger = await dbCall('getExternalOp', 's1')
  check('refusal recorded in the ledger', [ledger?.op, ledger?.status], ['inject', 'failed'])
  check('refusal is logged, not silent', opsLogs.some(m => m.includes('refused SESSION_OP s1')), true)

  fd2.requests.get('s1').status = 'REQUESTED'
  await opsDispatcher.pollFolder(agentB)
  check('re-delivered SESSION_OP is answered from the ledger', fd2.requests.get('s1').status, 'FAILED')

  // A lost terminal report can leave an inline dispatch partway through the status ladder.
  for (const status of ['ACKNOWLEDGED', 'RUNNING']) {
    const request = { taskId: 'fd-task-9', kind: 'SESSION_OP', status, sessionOp: { op: 'state' } }
    const recorded = fd2.add({ ...request, id: `recorded-${status}` })
    const pending = fd2.add({ ...request, id: `pending-${status}` })
    await dbCall('recordExternalOp', {
      external_ref: recorded.id, orchestrator: 'flightdesk', op: 'state', status: 'done',
      result: { state: 'ready' },
    })
    await opsDispatcher.pollFolder(agentB)
    check(`${status} SESSION_OP replays its recorded success`,
      [recorded.status, recorded.extras?.state], ['DONE', 'ready'])
    check(`${status} SESSION_OP without an outcome gets the relay refusal`,
      [pending.status, pending.extras?.diagnostics?.text, (await dbCall('getExternalOp', pending.id))?.status],
      ['FAILED', SESSION_OP_REFUSAL, 'failed'])
  }

  // Refused even while a job holds the folder: refusing touches no session, so nothing to wait for.
  const busyTask = await dbCall('createTask', { title: 'busy', agent_path: agentB.path, context: 'internal' })
  const busyJob = await dbCall('createAgentJob', busyTask.id, 'work')
  await dbCall('startAgentJob', busyJob.id)
  for (const [id, sessionOp, prompt] of [
    ['s2', { op: 'state', sessionId: 'sess-cloud-1' }, null],
    ['s3', null, JSON.stringify({ op: 'archive', sessionId: 'sess-cloud-1' })],
    ['s4', { op: 'create_pr', sessionId: 'sess-cloud-1' }, null],
  ]) {
    fd2.add({ id, taskId: 'fd-task-9', kind: 'SESSION_OP', prompt, ...(sessionOp ? { sessionOp } : {}) })
  }
  await opsDispatcher.pollFolder(agentB)
  check('state / archive / create_pr are all refused', ['s2', 's3', 's4'].map(id => [fd2.requests.get(id).status, fd2.requests.get(id).extras.diagnostics.text]), ['s2', 's3', 's4'].map(() => ['FAILED', SESSION_OP_REFUSAL]))
  await dbCall('finishAgentJob', busyJob.id, 'done', 'ok', null)

  // ── 11. Outbox replay: GraphQL files sent in order; rejects moved to failed/; transport keeps ──
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-outbox-'))
  const outDir = path.join(folder, OUTBOX_DIR); fs.mkdirSync(outDir)
  fs.writeFileSync(path.join(outDir, '01.json'), JSON.stringify({ query: 'mutation { a }', variables: { n: 1 }, attemptedAt: 't' }))
  fs.writeFileSync(path.join(outDir, '02.json'), JSON.stringify({ query: 'mutation { rejected }', variables: {}, attemptedAt: 't' }))
  fs.writeFileSync(path.join(outDir, '03.json'), JSON.stringify({ query: 'mutation { b }', variables: {}, attemptedAt: 't' }))
  fs.writeFileSync(path.join(outDir, '04.json'), '{not json')
  const sentQueries = []
  let transportDown = false
  const outboxClient = { async graphql(query, variables) {
    if (transportDown) throw new Error('network down')
    if (/rejected/.test(query)) { const e = new Error('Bad input'); e.graphql = true; throw e }
    sentQueries.push([query, variables]); return {}
  } }
  const r1 = await flushOutbox(folder, outboxClient, { log: { error() {} } })
  check('outbox: sends good entries in order, moves rejects and garbage to failed/', [r1, sentQueries.map(q => q[0]), fs.readdirSync(outDir).sort(), fs.readdirSync(path.join(outDir, 'failed')).filter(n => n.endsWith('.json')).sort()],
    [{ sent: 2, failed: 2, pending: 0 }, ['mutation { a }', 'mutation { b }'], ['failed'], ['02.json', '04.json']])
  fs.writeFileSync(path.join(outDir, '05.json'), JSON.stringify({ query: 'mutation { c }', variables: {} }))
  transportDown = true
  const r2 = await flushOutbox(folder, outboxClient, { log: { error() {} } })
  check('outbox: transport failure keeps the file for next time', [r2.pending, fs.existsSync(path.join(outDir, '05.json'))], [1, true])
  fs.rmSync(folder, { recursive: true, force: true })

  // ── 12. Pure helpers ──
  check('empty prompt gets a task-naming fallback', buildPrompt({ taskId: 'X', kind: 'PLAN', prompt: '', task: { title: 'T', description: 'D' } }, null, ''), 'You are working FlightDesk task X (dispatch kind: PLAN).\nTask: T\n\nD')
  check('formatAnswersBlock is empty with no questions', formatAnswersBlock({ questions: [] }), '')
  check('transition rejection detection', [isTransitionRejection(Object.assign(new Error('Invalid dispatch transition'), { graphql: true })), isTransitionRejection(new Error('Invalid dispatch transition'))], [true, false])
  check('diagnostics kinds', ['done', 'timed_out', 'orphaned', 'failed'].map(s => diagnosticsKindFor({ status: s })).concat(diagnosticsKindFor({ status: 'failed', failureKind: 'launch_failed' })), [null, 'timed_out', 'orphaned', 'error', 'launch_failed'])
  check('externalEnv refuses reserved and malformed names', externalEnv({ external_meta: JSON.stringify({ env: { QALATRA_TASK_ID: 'x', 'bad-name': 'y', OK_ONE: 'z', NUM: 3, OBJ: {}, FLIGHTDESK_API_KEY: 'wrong', FLIGHTDESK_API_URL: 'https://evil.test', FLIGHTDESK_ORGANIZATION_ID: 'evil' } }) }), { OK_ONE: 'z', NUM: '3' })

  // ── 14. Orchestrated tasks are coding tasks, stay out of the owner's lists, and close themselves ──
  {
    const { handlers: briefing } = await import('../mcp/tools/briefing.js')
    const { handlers: triage } = await import('../mcp/tools/triage.js')
    const { handlers: mcpTasks } = await import('../mcp/tools/tasks.js')
    const { today } = await import('../server/task-logic.js')
    const fdCalls = () => fd.calls.filter(c => c[0] === 'update').length

    // Type: create path, re-dispatch onto a task whose type drifted, and a bare bind.
    check('create path: new FlightDesk task is task_type=coding', (await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-task-1')).task_type, 'coding')
    const drifted = await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-task-2')
    await dbCall('updateTask', drifted.id, { task_type: 'task' })
    fd.add({ id: 'c1', taskId: 'fd-task-2', kind: 'EXECUTE', prompt: 'more' })
    await dispatcher.pollFolder(agent)
    check('re-dispatch path: existing task re-pinned to coding', (await dbCall('getTask', drifted.id)).task_type, 'coding')
    // No agent_path on the task itself: the sweep finds the folder through its latest job.
    const manual = await dbCall('createTask', { title: 'bound later', task_type: 'task' })
    const mj = await dbCall('queueExternalJob', { task_id: manual.id, agent_path: agent.path, prompt: 'x', external_ref: 'manual-1' })
    await dbCall('startAgentJob', mj.id); await dbCall('finishAgentJob', mj.id, 'done', 'ok', null)
    await dbCall('bindTaskOrchestrator', manual.id, 'flightdesk', 'fd-task-manual')
    check('bind path: binding makes it coding', (await dbCall('getTask', manual.id)).task_type, 'coding')

    // Backfill: a fresh worker on the same DB repairs any orchestrated task still typed 'task'.
    await dbCall('updateTask', manual.id, { task_type: 'task' })
    const w2 = new Worker(path.join(ROOT, 'db-worker.js'), { workerData: { dbPath: path.join(dir, 'tasks.db') } })
    await new Promise(resolve => w2.once('message', m => m.ready && resolve()))
    await w2.terminate()
    check('migration backfills task_type=coding where orchestrator IS NOT NULL', (await dbCall('getTask', manual.id)).task_type, 'coding')

    // Views: even a leaked type (task, inbox, due today, stale) never reaches the owner's lists.
    await dbCall('updateTask', manual.id, { task_type: 'task', inbox: 1, due_date: today() })
    const orchestratedIds = new Set([manual.id, drifted.id, (await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-task-1')).id])
    const leaks = list => (list ?? []).filter(t => orchestratedIds.has(t.id ?? t.task_id)).length
    const day = await dbCall('getTasksForDate', today())
    check('today view: no orchestrated task in inbox/overdue/dueToday/active', [day.inbox, day.overdue, day.dueToday, day.active].map(leaks), [0, 0, 0, 0])
    check('Coding view: keyed on orchestrator too, so the leaked one is there', (await dbCall('getCodingTasks')).some(t => t.id === manual.id), true)
    check('stale review (db-worker) excludes orchestrated tasks', leaks(await dbCall('getStaleTasks', -1)), 0)
    const morning = briefing.morning_briefing()
    const afternoon = briefing.afternoon_briefing()
    check('MCP briefings exclude orchestrated tasks', [leaks(morning.overdue), leaks(morning.due_today), leaks(afternoon.still_active), leaks(afternoon.overdue)], [0, 0, 0, 0])
    check('MCP get_todays_tasks / overdue / EOD triage exclude them', [leaks(triage.get_todays_tasks({})), leaks(triage.get_overdue_tasks()), leaks(triage.end_of_day_triage())], [0, 0, 0])
    check('MCP get_stale_tasks excludes them', leaks(mcpTasks.get_stale_tasks({ days: -1 })), 0)
    await dbCall('updateTask', manual.id, { task_type: 'coding', inbox: 0, due_date: null })

    // Fresh task for the lifecycle cases.
    fd.add({ id: 'L1', taskId: 'fd-life', kind: 'PLAN', prompt: 'plan' })
    await dispatcher.pollFolder(agent)
    const life = await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-life')
    let lj = await dbCall('getAgentJobByExternalRef', 'L1')

    // No close while a job is queued, even when FlightDesk says DONE.
    fd.tasks.set('fd-life', { phase: 'DONE' })
    let swept = await dispatcher.sweepFinishedTasks()
    check('no-close-while-job-queued: sweep skips it', (await dbCall('getTask', life.id)).status, 'active')
    check('closeOrchestratedTask refuses with a queued job', (await dbCall('closeOrchestratedTask', life.id, 'x')).reason, 'job_pending')

    // Job ends while FlightDesk is still open (PLAN done, BUILD next) → stays active.
    fd.tasks.set('fd-life', { phase: 'WAITING' })
    await dbCall('startAgentJob', lj.id); lj = await dbCall('getAgentJob', lj.id)
    await dispatcher.onJobStarted({ job: lj })
    await dbCall('finishAgentJob', lj.id, 'done', 'planned', 'sess-L1')
    await dispatcher.onJobFinished({ job: lj, status: 'done', result: 'planned', sessionId: 'sess-L1', diagnostics: { kind: null } })
    check('job finished + FlightDesk WAITING → task stays active', (await dbCall('getTask', life.id)).status, 'active')
    const openDay = await dbCall('getTasksForDate', today())
    check('...and it is in the Coding view only', [(await dbCall('getCodingTasks')).some(t => t.id === life.id), [openDay.inbox, openDay.overdue, openDay.dueToday, openDay.active].flat().some(t => t.id === life.id)], [true, false])

    // Closeout job ends and FlightDesk is DONE → closed on job end, with a note, no write-back.
    fd.add({ id: 'L2', taskId: 'fd-life', kind: 'EXECUTE', prompt: 'closeout' })
    await dispatcher.pollFolder(agent)
    let lj2 = await dbCall('getAgentJobByExternalRef', 'L2')
    await dbCall('startAgentJob', lj2.id); lj2 = await dbCall('getAgentJob', lj2.id)
    await dispatcher.onJobStarted({ job: lj2 })
    fd.tasks.set('fd-life', { phase: 'DONE' })
    await dbCall('finishAgentJob', lj2.id, 'done', 'merged', 'sess-L2')
    await dispatcher.onJobFinished({ job: lj2, status: 'done', result: 'merged', sessionId: 'sess-L2', diagnostics: { kind: null } })
    const updatesBeforeCheck = fdCalls()
    let closed = await dbCall('getTask', life.id)
    check('close-on-job-end: status done', closed.status, 'done')
    check('close note appended to ai_context', /Closed: FlightDesk task fd-life is DONE; no pending jobs\./.test(closed.ai_context ?? ''), true)
    check('Coding view no longer lists it', (await dbCall('getCodingTasks')).some(t => t.id === life.id), false)

    // No sync back: closing wrote no sync_log row and sent FlightDesk nothing; MCP complete_task
    // on an orchestrated task queues nothing either.
    await dispatcher.closeIfFinished(fd.client, { taskId: life.id, ref: 'fd-life' })
    check('no-sync-to-FlightDesk: closing sent no dispatch/task update', fdCalls(), updatesBeforeCheck)
    const { openDb } = await import('../mcp/db.js')
    const mdb = openDb()
    const syncCount = () => mdb.prepare('SELECT count(*) AS n FROM sync_log WHERE task_id = ?').get(life.id).n
    check('no-sync-to-FlightDesk: no sync_log entry from the close', syncCount(), 0)
    const other = await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-task-1')
    mcpTasks.complete_task({ task_id: other.id })
    check('no-sync-to-FlightDesk: MCP complete_task skips the sync entry for orchestrated tasks', mdb.prepare('SELECT count(*) AS n FROM sync_log WHERE task_id = ?').get(other.id).n, 0)

    // Reopen on a new dispatch: same task, active again, job queued on it.
    fd.tasks.set('fd-life', { phase: 'BUILD' })
    fd.add({ id: 'L3', taskId: 'fd-life', kind: 'EXECUTE', prompt: 'PR reopened' })
    await dispatcher.pollFolder(agent)
    const reopened = await dbCall('getTask', life.id)
    const lj3 = await dbCall('getAgentJobByExternalRef', 'L3')
    check('reopen-on-new-dispatch: same task reopened, not a new one', [reopened.status, lj3.task_id, (await dbCall('findTaskByOrchestratorRef', 'flightdesk', 'fd-life')).id], ['active', life.id, life.id])
    check('reopen noted in ai_context', /Reopened: new flightdesk dispatch\./.test(reopened.ai_context ?? ''), true)

    // Close by sweep: finished elsewhere (archived / deleted) while no job pending.
    await dbCall('startAgentJob', lj3.id); await dbCall('finishAgentJob', lj3.id, 'done', 'ok', 'sess-L3')
    fd.tasks.set('fd-life', { phase: 'BUILD', archived: true })
    fd.deleted.add('fd-task-manual')
    swept = await dispatcher.sweepFinishedTasks()
    check('close-by-sweep: archived FlightDesk task closes', (await dbCall('getTask', life.id)).status, 'done')
    check('close-by-sweep: deleted FlightDesk task closes with its reason', [(await dbCall('getTask', manual.id)).status, /fd-task-manual no longer exists/.test((await dbCall('getTask', manual.id)).ai_context ?? '')], ['done', true])
    check('sweep leaves FlightDesk-open tasks active', (await dbCall('getTask', drifted.id)).status, 'active')
    check('sweep summary counts', swept.closed >= 2, true)

    // Burst: 20 dispatches never reach the owner's lists.
    for (let i = 0; i < 20; i++) fd.add({ id: `B${i}`, taskId: `fd-burst-${i}`, kind: 'EXECUTE', prompt: `closeout ${i}` })
    await dispatcher.pollFolder(agent)
    const burstDay = await dbCall('getTasksForDate', today())
    const burstIds = new Set()
    for (let i = 0; i < 20; i++) burstIds.add((await dbCall('findTaskByOrchestratorRef', 'flightdesk', `fd-burst-${i}`)).id)
    const inLists = [burstDay.inbox, burstDay.overdue, burstDay.dueToday, burstDay.active].flat().filter(t => burstIds.has(t.id)).length
    check('20-dispatch burst: none in the priority view or inbox', inLists, 0)
    check('20-dispatch burst: all in the Coding view', (await dbCall('getCodingTasks')).filter(t => burstIds.has(t.id)).length, 20)
    mdb.close()
  }

  // ── 13. Folder identity reaches the job env ──
  // The CLI inside a job walks up from its cwd for a .flightdeskrc; an agent that cds to its repo
  // root walks past the folder's rc and runs as ~/.flightdeskrc's user. The rc's credential goes
  // in as the CLI's own override variables, on every job in the folder, regardless of external_meta.
  delete process.env.FLIGHTDESK_API_KEY
  delete process.env.FLIGHTDESK_API_URL
  delete process.env.FLIGHTDESK_ORGANIZATION_ID
  const bound = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-rc-'))
  const unbound = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-norc-'))
  const rcFile = path.join(bound, '.flightdeskrc')
  fs.writeFileSync(rcFile, JSON.stringify({ apiKey: 'k1', apiUrl: 'https://x.test' }))
  check('rc env: key and url from the folder rc', flightdeskRcEnv(bound), { FLIGHTDESK_API_KEY: 'k1', FLIGHTDESK_API_URL: 'https://x.test' })
  fs.writeFileSync(rcFile, JSON.stringify({ apiKey: 'k1' }))
  fs.utimesSync(rcFile, new Date(Date.now() + 2000), new Date(Date.now() + 2000)) // defeat the mtime cache within one tick
  check('rc env: url defaults when the rc omits it', flightdeskRcEnv(bound), { FLIGHTDESK_API_KEY: 'k1', FLIGHTDESK_API_URL: 'https://api.flightdesk.dev' })
  const unboundEnv = buildAgentEnv({ agentEnv: { FLIGHTDESK_OTHER: 'kept' } }, null, '/bin/sh', unbound)
  check('no rc: nothing added, unrelated FLIGHTDESK_* untouched', [unboundEnv.FLIGHTDESK_API_KEY, unboundEnv.FLIGHTDESK_API_URL, unboundEnv.FLIGHTDESK_OTHER], [undefined, undefined, 'kept'])
  check('no agent_path: nothing added', flightdeskRcEnv(null), {})
  const savedServerEnv = { NODE_ENV: process.env.NODE_ENV, ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }
  Object.assign(process.env, { NODE_ENV: 'production', ELECTRON_RUN_AS_NODE: '1' })
  const serverOnly = buildAgentEnv({}, null, '/bin/sh', unbound)
  const optedIn = buildAgentEnv({ agentEnv: { NODE_ENV: 'development' } }, null, '/bin/sh', unbound)
  for (const [key, value] of Object.entries(savedServerEnv)) value === undefined ? delete process.env[key] : (process.env[key] = value)
  check('server-only NODE_ENV/ELECTRON_RUN_AS_NODE do not reach jobs; a configured NODE_ENV does', [serverOnly.NODE_ENV, serverOnly.ELECTRON_RUN_AS_NODE, optedIn.NODE_ENV], [undefined, undefined, 'development'])
  const shadowed = buildAgentEnv({ agentEnv: { FLIGHTDESK_API_KEY: 'settings-wrong' } }, { env: { FLIGHTDESK_API_KEY: 'config-wrong', FLIGHTDESK_API_URL: 'https://config-wrong.test' } }, '/bin/sh', bound)
  check('rc wins over agent.config.env and settings.agentEnv', [shadowed.FLIGHTDESK_API_KEY, shadowed.FLIGHTDESK_API_URL], ['k1', 'https://api.flightdesk.dev'])
  const referencing = buildAgentEnv({}, { env: { MCP_AUTH: 'Bearer ${FLIGHTDESK_API_KEY}', ORG_COPY: '$FLIGHTDESK_ORGANIZATION_ID' } }, '/bin/sh', bound)
  check('agent.config.env can reference the rc variables (rc applied before expansion)', [referencing.MCP_AUTH, referencing.ORG_COPY], ['Bearer k1', ''])
  fs.writeFileSync(rcFile, JSON.stringify({ apiKey: 'k1', organizationId: 'org-9' }))
  fs.utimesSync(rcFile, new Date(Date.now() + 4000), new Date(Date.now() + 4000))
  const withOrg = buildAgentEnv({}, { env: { MCP_AUTH: 'Bearer ${FLIGHTDESK_API_KEY}', ORG_COPY: '$FLIGHTDESK_ORGANIZATION_ID', FLIGHTDESK_ORGANIZATION_ID: 'wrong' } }, '/bin/sh', bound)
  check('organizationId travels as FLIGHTDESK_ORGANIZATION_ID, referenceable and authoritative', [withOrg.FLIGHTDESK_ORGANIZATION_ID, withOrg.ORG_COPY, withOrg.MCP_AUTH], ['org-9', 'org-9', 'Bearer k1'])
  const heartbeatJob = { agent_path: bound, external_meta: null }
  check('heartbeat job (no external_meta) still gets the folder identity', { ...buildAgentEnv({}, null, '/bin/sh', heartbeatJob.agent_path), ...externalEnv(heartbeatJob) }.FLIGHTDESK_API_KEY, 'k1')
  const spoofed = { agent_path: bound, external_meta: JSON.stringify({ env: { FLIGHTDESK_API_KEY: 'wrong' } }) }
  check('external_meta.env cannot re-identify a bound folder', { ...buildAgentEnv({}, null, '/bin/sh', spoofed.agent_path), ...externalEnv(spoofed) }.FLIGHTDESK_API_KEY, 'k1')
  fs.rmSync(rcFile)
  check('rc deleted between launches → next launch has no identity', flightdeskRcEnv(bound), {})
  fs.rmSync(bound, { recursive: true, force: true })
  fs.rmSync(unbound, { recursive: true, force: true })
  check('only the injected network failure was logged', logs, ['[flightdesk] /agents/repo: dispatch d2 (EXECUTE): network down'])

  // ── 14. Report outbox: a terminal report survives a network cut, a restart, and a crash ──
  // FlightDesk stops listing a RUNNING dispatch at some point, so the poll reconcile is not a
  // safety net; the outbox is. Earlier sections finished jobs without the hook, which owe reports
  // too — clear those so this section counts only its own.
  for (const owed of await dbCall('listDueExternalReports', 'flightdesk', '9999')) await dbCall('ackExternalReport', owed.external_ref)
  const ofd = fakeFlightDesk()
  const oagent = { path: '/agents/outbox', name: 'outbox', context: 'internal', project: 'outbox' }
  await dbCall('upsertAgents', [oagent])
  const ologs = []
  const quiet = { error: m => ologs.push(m), log: () => {} }
  let first = createFlightDeskDispatcher({ dbCall, clientFor: () => ofd.client, log: quiet, hostname: 'testbox' })
  const makeDue = ref => dbCall('deferExternalReport', ref, '2000-01-01T00:00:00.000Z', 'test: due now')
  async function runningJob(id) {
    ofd.add({ id, taskId: `fd-out-${id}`, kind: 'EXECUTE', prompt: `work ${id}` })
    await first.pollFolder(oagent)
    const j = await dbCall('getAgentJobByExternalRef', id)
    await dbCall('startAgentJob', j.id)
    await first.onJobStarted({ job: await dbCall('getAgentJob', j.id) })
    return dbCall('getAgentJob', j.id)
  }

  // Network cut: the DONE report fails, and FlightDesk stops listing the dispatch.
  const o1 = await runningJob('o1')
  await dbCall('finishAgentJob', o1.id, 'done', 'finished the work', 'sess-o1')
  ofd.failNext()
  await first.onJobFinished({ job: o1, status: 'done', result: 'finished the work', sessionId: 'sess-o1', diagnostics: { kind: null } })
  ofd.requests.get('o1').hidden = true
  let owed = await dbCall('getExternalReport', 'o1')
  check('outbox: undelivered DONE is kept with its payload', [ofd.requests.get('o1').status, owed?.target, owed?.payload?.resultTail, owed?.attempts], ['RUNNING', 'DONE', 'finished the work', 1])
  check('outbox: retry waits out the backoff', Date.parse(owed.next_attempt_at) > Date.now(), true)
  await first.pollFolder(oagent)
  check('outbox: poll alone does not deliver once FlightDesk stops listing it', ofd.requests.get('o1').status, 'RUNNING')
  let flushed = await first.flushReports()
  check('outbox: nothing sent before the backoff passes', [flushed.sent, ofd.requests.get('o1').status], [0, 'RUNNING'])

  // Restart while it is queued: a new dispatcher (cold ladder cache) on the same DB delivers it.
  let second = createFlightDeskDispatcher({ dbCall, clientFor: () => ofd.client, log: quiet, hostname: 'testbox' })
  await makeDue('o1')
  flushed = await second.flushReports()
  const or1 = ofd.requests.get('o1')
  check('outbox: delivered after restart with the original payload', [flushed.sent, or1.status, or1.extras.resultTail, or1.extras.resumable, or1.extras.qalatraJobId], [1, 'DONE', 'finished the work', true, o1.id])
  check('outbox: delivered report leaves the outbox', [await dbCall('getExternalReport', 'o1'), second.reports.pending], [null, 0])

  // Crash between the job's terminal write and the hook: the row is owed but blank, and the
  // report is rebuilt from the job (OOM keeps its headline and travels as 'error').
  const o2 = await runningJob('o2')
  ofd.requests.get('o2').hidden = true
  await dbCall('finishAgentJob', o2.id, 'failed', 'The run was OOM-killed by its per-run scope limit.\nlots of output', 'sess-o2', 'oom')
  owed = await dbCall('getExternalReport', 'o2')
  check('outbox: the terminal write alone records a blank owed report', [owed?.target, owed?.payload, owed?.agent_path], [null, null, oagent.path])
  flushed = await second.flushReports()
  check('outbox: a blank row gives the finish hook a head start', [flushed.sent, ofd.requests.get('o2').status], [0, 'RUNNING'])
  await makeDue('o2')
  flushed = await second.flushReports()
  const or2 = ofd.requests.get('o2')
  check('outbox: blank report rebuilt from the job and delivered', [or2.status, or2.extras.diagnostics?.kind, /^The run was OOM-killed/.test(or2.extras.diagnostics?.text ?? ''), or2.extras.resumable], ['FAILED', 'error', true, true])

  // Orphaned at boot while FlightDesk is unreachable: retried, not dropped.
  const o3 = await runningJob('o3')
  ofd.requests.get('o3').hidden = true
  const reset3 = await dbCall('resetStuckJobs', 'boundary-o3', { ids: [o3.id], details: { [o3.id]: { sessionId: 'sess-o3' } } })
  ofd.failNext()
  await second.reportOrphaned(reset3.orphaned)
  check('outbox: failed orphan report kept', [ofd.requests.get('o3').status, (await dbCall('getExternalReport', 'o3'))?.payload?.diagnostics?.kind], ['RUNNING', 'orphaned'])
  await makeDue('o3')
  await second.flushReports()
  check('outbox: orphan report delivered on a later tick', [ofd.requests.get('o3').status, ofd.requests.get('o3').extras.diagnostics.kind, ofd.requests.get('o3').extras.resumable], ['FAILED', 'orphaned', true])

  // No credential for the folder right now: queued and retried, not lost.
  let credentialed = false
  const third = createFlightDeskDispatcher({ dbCall, clientFor: () => credentialed ? ofd.client : null, log: quiet, hostname: 'testbox' })
  const o4 = await runningJob('o4')
  ofd.requests.get('o4').hidden = true
  await dbCall('finishAgentJob', o4.id, 'done', 'ok', 'sess-o4')
  await third.onJobFinished({ job: o4, status: 'done', result: 'ok', sessionId: 'sess-o4', diagnostics: { kind: null } })
  check('outbox: no credential → kept', [(await dbCall('getExternalReport', 'o4'))?.attempts, ofd.requests.get('o4').status], [1, 'RUNNING'])
  credentialed = true
  await makeDue('o4')
  await third.flushReports()
  check('outbox: delivered once the credential is back', ofd.requests.get('o4').status, 'DONE')

  // FlightDesk no longer has the dispatch: deterministic, so dropped rather than retried forever.
  await dbCall('enqueueExternalReport', { external_ref: 'gone', orchestrator: 'flightdesk', agent_path: oagent.path, target: 'FAILED', payload: { diagnostics: { kind: 'error', text: 'x' } } })
  flushed = await third.flushReports()
  check('outbox: unknown dispatch dropped', [flushed.dropped, await dbCall('getExternalReport', 'gone')], [1, null])

  // A report delivered by the poll reconcile clears the outbox too, and keeps the first payload.
  const o5 = await runningJob('o5')
  await dbCall('finishAgentJob', o5.id, 'done', 'from the job row', 'sess-o5')
  ofd.failNext()
  await second.onJobFinished({ job: o5, status: 'done', result: 'hook payload', sessionId: 'sess-o5', diagnostics: { kind: null } })
  await second.pollFolder(oagent)
  check('outbox: poll reconcile delivers the stored payload and clears the row', [ofd.requests.get('o5').status, ofd.requests.get('o5').extras.resultTail, await dbCall('getExternalReport', 'o5')], ['DONE', 'hook payload', null])

  check('outbox: backoff doubles from 30 s and caps at 15 min', [reportBackoffMs(0), reportBackoffMs(1), reportBackoffMs(3), reportBackoffMs(20)], [30_000, 60_000, 240_000, REPORT_RETRY_MAX_MS])
  check('outbox: every failed delivery was logged', ologs.filter(m => /not delivered/.test(m)).length, 4)
  check('outbox: dropped report was logged', ologs.some(m => /dispatch gone rejected by FlightDesk, dropped/.test(m)), true)
} catch (err) {
  failures++
  console.log(`FAIL  ${err.stack || err}`)
} finally {
  await worker.terminate()
  fs.rmSync(dir, { recursive: true, force: true })
}

if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1) }
console.log('\nAll passed')
