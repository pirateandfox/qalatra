#!/usr/bin/env node
// End to end: MCP answer_question through a real Qalatra Server and its MCP child. An agent job
// asks a blocking question about its task and its run ends; another agent relays the human's answer
// over MCP. The answer is recorded in the human's name with their words, and the server (reached over
// the MCP child's IPC) wakes the task with a follow-up job, exactly as the owner's own answer does.
// Also exercises signed-in delegate decisions, gate refusals, audit and owner corrections.
//
// Run: node scripts/test-question-relay-e2e.mjs   (Electron's Node on a Mac, like the other tests)

import { spawn } from 'child_process'
import { createHash, randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'
import { askQuestion, resolveQuestionAsker } from '../server/questions.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
    srv.on('error', reject)
  })
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-relay-e2e-'))
  const dataDir = path.join(tmp, 'data')
  const agentDir = path.join(tmp, 'agents', 'nova')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(agentDir, { recursive: true })
  fs.mkdirSync(path.join(tmp, '.claude-work', 'projects'), { recursive: true })
  // The woken job only needs to exist; a command that does nothing keeps the run harmless.
  fs.writeFileSync(path.join(agentDir, 'agent.config'), JSON.stringify({ name: 'Nova', runtime: 'raw', command: ['/usr/bin/true'] }))
  const apiPort = await freePort()
  const mcpPort = await freePort()
  const delegateKey = randomBytes(32).toString('base64url')
  const sha256 = createHash('sha256').update(delegateKey).digest('hex')
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: tmp,
      NODE_ENV: 'test',
      QALATRA_DATA_DIR: dataDir,
      QALATRA_API_HOST: '127.0.0.1',
      QALATRA_API_PORT: String(apiPort),
      QALATRA_MCP_HOST: '127.0.0.1',
      QALATRA_MCP_PORT: String(mcpPort),
      QALATRA_MCP_AUTH: 'local-bypass',
      QALATRA_DELEGATES: JSON.stringify([{ name: 'Ivy', principal: 'Morgan', sha256 }]),
      QALATRA_START_MCP: '1',
      QALATRA_START_WORKERS: '0',
      QALATRA_BACKUP_ON_SHUTDOWN: '0',
      QALATRA_BOOTSTRAP_TOKEN_FILE: '1',
    },
  })
  let output = ''
  child.stdout.on('data', c => { output += c })
  child.stderr.on('data', c => { output += c })

  const base = `http://127.0.0.1:${apiPort}`
  let token = null
  const api = async (p, init = {}) => {
    const res = await fetch(`${base}/api/v1${p}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${p} → ${res.status} ${JSON.stringify(body)}`)
    return body
  }
  const waitFor = async (what, fn, ms = 30000) => {
    const until = Date.now() + ms
    for (;;) {
      const v = await fn()
      if (v) return v
      if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`)
      await new Promise(r => setTimeout(r, 300))
    }
  }
  const check = (cond, msg) => { if (!cond) throw new Error(msg) }

  // A minimal Streamable HTTP MCP client: initialize once, then tools/call.
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
  let sessionId = null
  let rpcId = 0
  const rpc = async (method, params, key) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        ...(key ? { 'X-Qalatra-Delegate-Key': key } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    })
    sessionId = res.headers.get('mcp-session-id') ?? sessionId
    const text = await res.text()
    const json = text.trim().startsWith('{') ? text : text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)).pop()
    const msg = JSON.parse(json)
    if (msg.error) throw Object.assign(new Error(`${method}: ${JSON.stringify(msg.error)}`), { status: res.status })
    return msg.result
  }
  const callTool = async (name, args, key) => {
    const result = await rpc('tools/call', { name, arguments: args }, key)
    return { isError: !!result.isError, body: JSON.parse(result.content[0].text) }
  }

  try {
    await waitFor('server', async () => { try { return (await fetch(`${base}/health`)).ok } catch { return false } })
    token = fs.readFileSync(path.join(dataDir, 'admin-token.txt'), 'utf8').trim()
    await waitFor('MCP', async () => {
      try { await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'relay-e2e', version: '1' } }); return true } catch { return false }
    })
    const { tools } = await rpc('tools/list', {})
    check(tools.some(t => t.name === 'answer_question'), 'answer_question is listed')

    // A task worked by Nova, whose run asked a blocking question and then ended.
    const { task } = await api('/tasks', { method: 'POST', body: JSON.stringify({ title: 'Tidy Asana', agent_path: agentDir }) })
    const db = new Database(path.join(dataDir, 'tasks.db'))
    let question, approval
    try {
      db.prepare(`INSERT INTO agent_jobs (id, task_id, agent_path, prompt, status, claude_profile) VALUES ('job-nova', ?, ?, 'p', 'done', '.claude-work')`).run(task.id, agentDir)
      const nova = resolveQuestionAsker(db, { job_id: 'job-nova' })
      question = askQuestion(db, { asker: nova, title: 'Approve the cleanup?', answer_type: 'single_choice', options: [{ id: 'a', label: 'Approve' }, { id: 'b', label: 'Hold' }], task_id: task.id })
      approval = askQuestion(db, { asker: nova, title: 'Reply to Casey?', message: { channel: 'email', draft: { body: 'Sounds good.' } } })
    } finally {
      db.close()
    }

    const said = 'approve it, and tell Nova to go ahead'
    const relay = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'ivy'), question_id: question.id, choices: ['a'], relayed_from: said })
    check(!relay.isError, `answer_question failed: ${JSON.stringify(relay.body)}`)
    check(relay.body.status === 'answered', 'answered')
    check(relay.body.answered_by === 'relay:ivy', `answered_by relay:ivy, got ${relay.body.answered_by}`)
    check(relay.body.answer.relayed_from === said, 'relayed_from stored')
    check(relay.body.woke_task === true, `woke the task (got ${JSON.stringify(relay.body)})`)
    check(relay.body.delivered === false, 'not delivered into a chat')

    const { question: stored } = await api(`/questions/${question.id}`)
    check(stored.delivered_at, 'marked delivered once the task was woken')
    const woken = new Database(path.join(dataDir, 'tasks.db'), { readonly: true })
    try {
      const job = woken.prepare(`SELECT * FROM agent_jobs WHERE task_id = ? AND id != 'job-nova'`).get(task.id)
      check(job, 'a follow-up job was queued for the task')
      check(job.claude_profile === '.claude-work', 'answer follows the asking job even when the current task profile differs')
      check(/Relayed by ivy for the human, who said: “approve it/.test(job.user_message), `follow-up carries the human's words: ${job.user_message}`)
    } finally {
      woken.close()
    }

    // Refusals come back as errors and change nothing.
    const again = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'ivy'), question_id: question.id, choices: ['b'], relayed_from: 'hold' })
    check(again.isError && /answered/.test(again.body.error), 'already answered: refused')
    const send = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'ivy'), question_id: approval.id, choices: ['send'], relayed_from: 'send it' })
    check(send.isError && /Message approvals/.test(send.body.error), 'message approval: refused')
    check((await api(`/questions/${approval.id}`)).question.status === 'open', 'approval still open')
    const own = await callTool('answer_question', { agent: agentDir, question_id: approval.id, choices: ['send'], relayed_from: 'send it' })
    check(own.isError, 'own question: refused')

    // A delegate can decide without a claimed folder. Neither an argument nor a past call on
    // this very session proves the next request. The HTTP status itself must be 403.
    const ask = async (args = {}, key) => {
      const r = await callTool('ask_question', { agent: agentDir, title: 'Start?', answer_type: 'single_choice',
        options: [{ label: 'Approve' }, { label: 'Wait' }], ...args }, key)
      assert.equal(r.isError, false, JSON.stringify(r.body))
      return r.body.question_id
    }
    const reason = 'Both drafts are ready for review.'
    const decide = (id, key, args = {}) => callTool('answer_question', {
      question_id: id, as_delegate: true, choices: ['a'], reason, ...args,
    }, key)
    const routine = await ask()
    const gated = await ask({ requires_human: true })
    const mine = await ask({ agent: '/other/folder' }, delegateKey)
    const old = await ask({ agent: '/home/me/ivy' })
    const spoof = { agent: '/home/me/ivy', delegate: { name: 'Ivy', principal: 'Morgan', token_id: 'fake' }, answered_by: 'delegate:Ivy' }
    await assert.rejects(decide(routine, undefined, spoof), { status: 403 })
    await assert.rejects(decide(routine, 'wrong', spoof), { status: 403 })
    for (const id of [gated, approval.id, mine, old]) {
      const before = await api(`/questions/${id}`)
      await assert.rejects(decide(id, delegateKey, { agent: '/made/up', choices: [id === approval.id ? 'send' : 'a'] }), { status: 403 })
      assert.deepEqual(await api(`/questions/${id}`), before)
    }
    for (const args of [{ reason: '  ' }, { reason: '1\n2\n3' }, { relayed_from: 'yes' }, { choices: ['z'] }]) {
      assert.equal((await decide(routine, delegateKey, args)).body.status, 400)
    }
    const decision = await decide(routine, delegateKey, { answered_by: 'human' })
    assert.equal(decision.body.answered_by, 'delegate:Ivy')
    assert.equal(decision.body.answer.delegate_reason, reason)
    assert.equal(decision.body.answer.relayed_from, undefined)
    await assert.rejects(decide(gated, undefined, spoof), { status: 403 })
    await assert.rejects(decide(await ask(), undefined, spoof), { status: 403 })
    assert.equal((await decide(routine, delegateKey)).body.status, 409)
    const collect = async () => (await callTool('get_answers', { agent: agentDir, question_ids: [routine] })).body.answers
    assert.equal((await collect())[0].answered_by, 'delegate:Ivy')
    assert.deepEqual(await collect(), [])
    const post = (id, action, body = {}) => api(`/questions/${id}/${action}`, { method: 'POST', body: JSON.stringify(body) })
    await assert.rejects(post(gated, 'answer', { choices: ['a'], as_delegate: true }), /403/)
    await assert.rejects(post(routine, 'overrule', { as_delegate: true }), /403/)
    await assert.rejects(post(question.id, 'overrule'), /409/)
    const reopened = (await post(routine, 'overrule')).question
    assert.equal(reopened.status, 'open')
    assert.equal(reopened.answer, null)
    assert.equal(reopened.delivered_at, null)
    assert.equal(reopened.requires_human, true)
    assert.ok(reopened.answer_history[0].delivered_at)
    assert.deepEqual(reopened.answer_history[0].answer, decision.body.answer)
    await assert.rejects(decide(routine, delegateKey), { status: 403 })
    const correction = (await post(routine, 'answer', { choices: ['b'], answered_by: 'delegate:Ivy' })).question
    assert.equal(correction.answered_by, 'human')
    assert.equal(correction.answer.revised_by, 'human')
    assert.equal(correction.answer_history[0].answered_by, 'delegate:Ivy')
    await assert.rejects(post(routine, 'delivered', { revision: 1 }), /409/)
    const [revised] = await collect()
    assert.equal(revised.answered_by, 'human')
    assert.equal(revised.revised_by, 'human')
    assert.deepEqual(revised.answer.choices, ['b'])
    assert.deepEqual(await collect(), [])
    const filtered = await api('/questions?status=all&decided_by=Ivy&decided_from=2000-01-01&decided_before=2100-01-01')
    assert.deepEqual(filtered.delegates, ['Ivy'])
    assert.deepEqual(filtered.questions.map(q => q.id), [routine])
    assert.deepEqual((await api('/questions?status=all&decided_by=Ivy&decided_before=2000-01-01')).questions, [])

    const audit = new Database(path.join(dataDir, 'tasks.db'))
    try {
      const rows = audit.prepare('SELECT * FROM question_delegate_answers').all()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].question_id, routine)
      assert.equal(rows[0].token_id, sha256.slice(0, 16))
      assert.equal(rows[0].principal, 'Morgan')
      assert.deepEqual(JSON.parse(rows[0].answer), decision.body.answer)
      assert.ok(rows[0].overruled_at)
      assert.ok(!JSON.stringify(rows).includes(delegateKey) && !output.includes(delegateKey))

      // A finished task gets two separate wakes with the original decision and the correction.
      const finishJobs = () => audit.prepare("UPDATE agent_jobs SET status = 'done' WHERE task_id = ?").run(task.id)
      finishJobs()
      const follow = await ask({ job_id: 'job-nova' })
      assert.equal((await decide(follow, delegateKey)).body.woke_task, true)
      const latest = () => audit.prepare('SELECT user_message FROM agent_jobs WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(task.id).user_message
      assert.match(latest(), /answered_by: delegate:Ivy/)
      assert.ok(latest().includes(reason))
      finishJobs()
      await post(follow, 'overrule')
      assert.ok((await post(follow, 'answer', { choices: ['b'] })).question.delivered_at)
      assert.match(latest(), /Wait[\s\S]*answered_by: human, revised_by: human/)

      // An overrule can race the agent scheduler. Suppress an unclaimed delivery, leave a
      // running job alone, and ensure both cases still get their correction.
      for (const status of ['queued', 'running']) {
        finishJobs()
        const id = await ask({ job_id: 'job-nova' })
        assert.equal((await decide(id, delegateKey)).body.woke_task, true)
        const job = audit.prepare('SELECT delivery_job_id FROM question_delegate_answers WHERE question_id = ?').get(id)
        audit.prepare('UPDATE agent_jobs SET status = ? WHERE id = ?').run(status, job.delivery_job_id)
        await post(id, 'overrule')
        assert.equal(audit.prepare('SELECT status FROM agent_jobs WHERE id = ?').get(job.delivery_job_id).status,
          status === 'queued' ? 'cancelled' : 'running')
        assert.ok((await post(id, 'answer', { choices: ['b'] })).question.delivered_at)
        assert.match(latest(), /Wait[\s\S]*revised_by: human/)
      }

      const { conversation } = await api('/conversations', { method: 'POST', body: JSON.stringify({ agent_path: agentDir }) })
      const chat = await ask({ conversation_id: conversation.id })
      assert.equal((await decide(chat, delegateKey)).body.delivered, true)
      await post(chat, 'overrule')
      await post(chat, 'answer', { choices: ['b'] })
      const turns = audit.prepare('SELECT status, user_message FROM agent_jobs WHERE conversation_id = ? ORDER BY rowid').all(conversation.id)
      assert.deepEqual(turns.map(t => t.status), ['cancelled', 'queued'])
      assert.match(turns[0].user_message, /answered_by: delegate:Ivy/)
      assert.match(turns[1].user_message, /revised_by: human/)

      // Override reason. The owner answers against the recommendation: the answer wakes the task
      // at once with no reason, and the reason added afterwards changes nothing else.
      finishJobs()
      const jobCount = () => audit.prepare('SELECT COUNT(*) AS n FROM agent_jobs WHERE task_id = ?').get(task.id).n
      const against = await ask({ job_id: 'job-nova', recommendation: 'Approve' })
      const answeredAgainst = (await post(against, 'answer', { choices: ['b'], override_reason: 'wrong_fact' })).question
      assert.ok(answeredAgainst.delivered_at)
      assert.equal(answeredAgainst.override_reason, null)
      assert.equal(answeredAgainst.override_reason_allowed, true)
      const jobsAfterAnswer = jobCount()
      const reasoned = (await post(against, 'reason', { reason: 'wrong_call', revision: answeredAgainst.revision })).question
      assert.deepEqual(reasoned, { ...answeredAgainst, override_reason: 'wrong_call' })
      assert.equal(jobCount(), jobsAfterAnswer)
      assert.equal((await post(against, 'reason', { reason: 'wording' })).question.override_reason, 'wording')
      assert.equal((await post(against, 'reason', { reason: 'wrong_call' })).question.delivered_at, answeredAgainst.delivered_at)
      assert.equal(jobCount(), jobsAfterAnswer)
      assert.equal(audit.prepare('SELECT override_reason FROM questions WHERE id = ?').get(against).override_reason, 'wrong_call')
      assert.deepEqual(audit.prepare('SELECT revision, choice, reason FROM question_override_reasons WHERE question_id = ?').all(against),
        [{ revision: 1, choice: 'b', reason: 'wrong_call' }])

      // Unknown values and delegate calls are refused; taking the recommendation takes no reason.
      await assert.rejects(post(against, 'reason', { reason: 'nope' }), /400/)
      await assert.rejects(post(against, 'reason', { reason: 'wording', as_delegate: true }), /403/)
      const asDelegate = await fetch(`${base}/api/v1/questions/${against}/reason`, {
        method: 'POST', body: JSON.stringify({ reason: 'wording' }),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Qalatra-Delegate-Key': delegateKey },
      })
      assert.equal(asDelegate.status, 403)
      const taken = await ask({ recommendation: 'Approve' })
      assert.equal((await post(taken, 'answer', { choices: ['a'] })).question.override_reason_allowed, false)
      await assert.rejects(post(taken, 'reason', { reason: 'wording' }), /409/)
      assert.equal((await api(`/questions/${against}`)).question.override_reason, 'wrong_call')

      // An agent can't set it: no tool takes it, and one passed anyway is ignored.
      assert.ok(tools.every(t => !('override_reason' in (t.inputSchema?.properties ?? {}))))
      const relayedAgainst = await ask({ recommendation: 'Approve' })
      const relayed = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'ivy'), question_id: relayedAgainst,
        choices: ['b'], relayed_from: 'hold it', override_reason: 'wrong_fact' })
      assert.equal(relayed.isError, false, JSON.stringify(relayed.body))
      assert.equal((await api(`/questions/${relayedAgainst}`)).question.override_reason, null)
      const decidedAgainst = await ask({ recommendation: 'Approve' })
      assert.equal((await decide(decidedAgainst, delegateKey, { choices: ['b'], override_reason: 'wrong_fact' })).isError, false)
      const byDelegate = (await api(`/questions/${decidedAgainst}`)).question
      assert.equal(byDelegate.override_reason, null)
      assert.equal(byDelegate.override_reason_allowed, false)

      // Agents read it back wherever they read answers.
      const listed = await callTool('list_questions', { agent: agentDir, status: 'answered', limit: 200 })
      assert.equal(listed.body.questions.find(q => q.id === against).override_reason, 'wrong_call')
      assert.equal(listed.body.questions.find(q => q.id === relayedAgainst).override_reason, null)
      const reread = await callTool('get_answers', { agent: agentDir, question_ids: [against], include_delivered: true })
      assert.equal(reread.body.answers[0].override_reason, 'wrong_call')

      // get_question: the agent that sends a message reads what was approved on a card another
      // folder raised, by its full id, without collecting the answer.
      assert.ok(tools.some(t => t.name === 'get_question'), 'get_question is listed')
      const drafter = path.join(tmp, 'agents', 'drafter')
      const sender = path.join(tmp, 'agents', 'sender')
      const raised = await callTool('ask_question', { agent: drafter, title: 'Reply to Casey',
        message: { channel: 'email', draft: { to: 'casey@example.com', subject: 'Re: Invoice', body: 'Attached again.' } } })
      assert.equal(raised.isError, false, JSON.stringify(raised.body))
      const cardId = raised.body.question_id
      const early = await callTool('get_question', { agent: sender, question_id: cardId })
      assert.deepEqual([early.body.status, early.body.approved, early.body.message_text], ['open', false, null])
      await post(cardId, 'answer', { choices: ['send'] })
      const approved = await callTool('get_question', { agent: sender, question_id: cardId })
      assert.equal(approved.isError, false, JSON.stringify(approved.body))
      assert.deepEqual([approved.body.approved, approved.body.message_text, approved.body.answered_by, approved.body.message.to, approved.body.message.subject],
        [true, 'Attached again.', 'human', 'casey@example.com', 'Re: Invoice'])
      assert.equal((await api(`/questions/${cardId}`)).question.delivered_at, null, 'reading does not collect the answer')
      const viaAnswers = await callTool('get_answers', { agent: sender, question_ids: [cardId], include_delivered: true })
      assert.deepEqual(viaAnswers.body.answers, [])
      assert.match(viaAnswers.body.note, /get_question/)
      assert.equal((await callTool('get_question', { agent: sender, question_id: cardId.slice(0, 8) })).isError, true)
      assert.equal((await callTool('get_question', { agent: sender, question_id: against })).isError, true, "another folder's ordinary question is refused")
      const collected = await callTool('get_answers', { agent: drafter })
      assert.deepEqual(collected.body.answers.map(a => a.id), [cardId], 'the asker still collects it')

      // Cards addressed to another agent. Ivy is the one configured delegate on this box.
      assert.ok(tools.some(t => t.name === 'hand_question_to_person'), 'hand_question_to_person is listed')
      assert.ok('addressed_to' in tools.find(t => t.name === 'ask_question').inputSchema.properties)
      const client = path.join(tmp, 'agents', 'client-box')
      const ivyFolder = path.join(tmp, 'agents', 'ivy')
      const askFor = (args = {}) => callTool('ask_question', { agent: client, title: 'Enter the 32 categories', ...args })
      const inbox = async (qs = '') => (await api(`/questions${qs}`)).questions.map(q => q.id)
      const counts = async () => (await api('/questions/counts')).counts
      const before = await counts()

      const sentToIvy = await askFor({ addressed_to: 'ivy' })
      assert.equal(sentToIvy.isError, false, JSON.stringify(sentToIvy.body))
      assert.equal(sentToIvy.body.addressed_to, 'Ivy')
      assert.match(sentToIvy.body.next, /with Ivy, not the human/)
      const forIvy = sentToIvy.body.question_id
      // The person's list and counts (what an app from before this change asks for) leave it out.
      assert.ok(!(await inbox()).includes(forIvy))
      assert.ok(!(await inbox('?status=all&limit=200')).includes(forIvy))
      assert.deepEqual(await counts(), { ...before, with_agents: before.with_agents + 1 })
      const withAgents = await api('/questions?audience=agents')
      assert.equal(withAgents.audience, 'agents')
      assert.deepEqual(withAgents.questions.map(q => [q.id, q.addressed_to, q.for_person]), [[forIvy, 'Ivy', false]])
      assert.ok((await inbox('?audience=all&limit=200')).includes(forIvy))
      assert.equal((await api('/questions')).audience, 'person')
      await assert.rejects(api('/questions?audience=everyone'), /400/)

      // An unknown name goes to the person, and the tool says so.
      const sentToNobody = await askFor({ title: 'For Shi: enter them', addressed_to: 'Shi' })
      assert.equal(sentToNobody.isError, false)
      assert.equal(sentToNobody.body.addressed_to, null)
      assert.match(sentToNobody.body.note, /No agent named "Shi".*human's inbox/)
      assert.ok((await inbox()).includes(sentToNobody.body.question_id))
      // Approvals and human-only cards are refused with the reason.
      const refusedApproval = await askFor({ addressed_to: 'Ivy', message: { draft: { body: 'Hi.' } } })
      assert.ok(refusedApproval.isError && /message approval cannot be addressed/.test(refusedApproval.body.error), JSON.stringify(refusedApproval.body))
      const refusedGate = await askFor({ addressed_to: 'Ivy', requires_human: true })
      assert.ok(refusedGate.isError && /requires_human/.test(refusedGate.body.error))
      assert.equal((await counts()).with_agents, before.with_agents + 1)

      // Agents see it, with who it is for, and can filter by that.
      const everyone = await callTool('list_questions', { limit: 200 })
      assert.equal(everyone.body.questions.find(q => q.id === forIvy).addressed_to, 'Ivy')
      assert.equal(everyone.body.questions.find(q => q.id === sentToNobody.body.question_id).addressed_to, null)
      assert.deepEqual((await callTool('list_questions', { addressed_to: 'IVY' })).body.questions.map(q => q.id), [forIvy])
      assert.deepEqual((await callTool('list_questions', { addressed_to: 'me' }, delegateKey)).body.questions.map(q => q.id), [forIvy])
      assert.equal((await callTool('list_questions', { addressed_to: 'me' })).isError, true)
      assert.deepEqual((await callTool('list_questions', { addressed_to: 'Nova' })).body.questions, [])

      // A caller that only says it is Ivy cannot answer; the verified connection can, as itself.
      const claimed = await callTool('answer_question', { agent: ivyFolder, question_id: forIvy, text: 'Done.', answered_by: 'delegate:Ivy' })
      assert.ok(claimed.isError && /verified as Ivy/.test(claimed.body.error), JSON.stringify(claimed.body))
      await assert.rejects(callTool('answer_question', { agent: ivyFolder, question_id: forIvy, text: 'Done.', as_delegate: true }), { status: 403 })
      assert.equal((await api(`/questions/${forIvy}`)).question.status, 'open')
      const did = await callTool('answer_question', { question_id: forIvy, text: 'Entered all 32.' }, delegateKey)
      assert.equal(did.isError, false, JSON.stringify(did.body))
      assert.equal(did.body.answered_by, 'delegate:Ivy')
      assert.equal(did.body.answer.text, 'Entered all 32.')
      assert.equal(audit.prepare('SELECT principal FROM question_delegate_answers WHERE question_id = ?').get(forIvy).principal, 'Morgan')
      const back = await callTool('get_answers', { agent: client, question_ids: [forIvy] })
      assert.deepEqual(back.body.answers.map(a => [a.id, a.answered_by]), [[forIvy, 'delegate:Ivy']])
      // Being the addressee adds nothing else: a card that is not Ivy's still needs a reason.
      const notHers = (await askFor({ title: 'Routine' })).body.question_id
      assert.equal((await callTool('answer_question', { question_id: notHers, text: 'Fine.' }, delegateKey)).isError, true)
      assert.equal((await api(`/questions/${notHers}`)).question.status, 'open')

      // Handing over: it appears in the person's inbox at once, still open, marked.
      const handId = (await askFor({ title: 'Needs a login', addressed_to: 'Ivy' })).body.question_id
      const notAllowed = await callTool('hand_question_to_person', { agent: sender, question_id: handId })
      assert.ok(notAllowed.isError && /verified as Ivy/.test(notAllowed.body.error), JSON.stringify(notAllowed.body))
      assert.ok(!(await inbox()).includes(handId))
      const handed = await callTool('hand_question_to_person', { question_id: handId, note: 'Only Morgan has this login.' }, delegateKey)
      assert.equal(handed.isError, false, JSON.stringify(handed.body))
      assert.equal(handed.body.return_reason, 'handed')
      const inPersonInbox = (await api('/questions')).questions.find(q => q.id === handId)
      assert.deepEqual([inPersonInbox.status, inPersonInbox.addressed_to, inPersonInbox.return_reason, inPersonInbox.return_note, inPersonInbox.for_person],
        ['open', 'Ivy', 'handed', 'Only Morgan has this login.', true])
      assert.match((await callTool('hand_question_to_person', { question_id: handId }, delegateKey)).body.note, /already/)
      assert.equal((await post(handId, 'answer', { text: 'Use the shared vault entry.' })).question.answered_by, 'human')

      // The four-hour return, through the worker's own call. Workers are off in this test, so the
      // sweep is run by hand: the first pass returns the card, the next returns nothing.
      const lateId = (await askFor({ title: 'Nobody got to this', addressed_to: 'Ivy' })).body.question_id
      audit.prepare('UPDATE questions SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 4.1 * 3600_000).toISOString(), lateId)
      const { returnOverdueQuestions } = await import('../server/questions.js')
      assert.deepEqual(returnOverdueQuestions(audit).map(q => q.id), [lateId])
      assert.deepEqual(returnOverdueQuestions(audit), [])
      const late = (await api('/questions')).questions.find(q => q.id === lateId)
      assert.deepEqual([late.addressed_to, late.return_reason, late.for_person], ['Ivy', 'timeout', true])
      assert.equal((await counts()).with_agents, before.with_agents)
    } finally {
      audit.close()
    }

    console.log('test-question-relay-e2e: all passed')
  } catch (err) {
    console.error(output.split('\n').slice(-40).join('\n'))
    throw err
  } finally {
    child.kill('SIGTERM')
    await new Promise(r => setTimeout(r, 500))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

main().catch(err => { console.error(err); process.exit(1) })
