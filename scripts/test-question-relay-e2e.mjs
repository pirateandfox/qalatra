#!/usr/bin/env node
// End to end: MCP answer_question through a real Qalatra Server and its MCP child. An agent job
// asks a blocking question about its task and its run ends; another agent relays the human's answer
// over MCP. The answer is recorded in the human's name with their words, and the server (reached over
// the MCP child's IPC) wakes the task with a follow-up job, exactly as the owner's own answer does.
// A message approval is refused over the same path and stays open.
//
// Run: node scripts/test-question-relay-e2e.mjs   (Electron's Node on a Mac, like the other tests)

import { spawn } from 'child_process'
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
  const agentDir = path.join(tmp, 'agents', 'wisp')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(agentDir, { recursive: true })
  // The woken job only needs to exist; a command that does nothing keeps the run harmless.
  fs.writeFileSync(path.join(agentDir, 'agent.config'), JSON.stringify({ name: 'Wisp', runtime: 'raw', command: ['/usr/bin/true'] }))
  const apiPort = await freePort()
  const mcpPort = await freePort()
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
  const rpc = async (method, params) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    })
    sessionId = res.headers.get('mcp-session-id') ?? sessionId
    const text = await res.text()
    const json = text.trim().startsWith('{') ? text : text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5)).pop()
    const msg = JSON.parse(json)
    if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error)}`)
    return msg.result
  }
  const callTool = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args })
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

    // A task worked by Wisp, whose run asked a blocking question and then ended.
    const { task } = await api('/tasks', { method: 'POST', body: JSON.stringify({ title: 'Tidy Asana', agent_path: agentDir }) })
    const db = new Database(path.join(dataDir, 'tasks.db'))
    let question, approval
    try {
      db.prepare(`INSERT INTO agent_jobs (id, task_id, agent_path, prompt, status) VALUES ('job-wisp', ?, ?, 'p', 'done')`).run(task.id, agentDir)
      const wisp = resolveQuestionAsker(db, { job_id: 'job-wisp' })
      question = askQuestion(db, { asker: wisp, title: 'Approve the cleanup?', answer_type: 'single_choice', options: [{ id: 'a', label: 'Approve' }, { id: 'b', label: 'Hold' }], task_id: task.id })
      approval = askQuestion(db, { asker: wisp, title: 'Reply to Marco?', message: { channel: 'email', draft: { body: 'Sounds good.' } } })
    } finally {
      db.close()
    }

    const said = 'approve it, and tell Wisp to go ahead'
    const relay = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'shi'), question_id: question.id, choices: ['a'], relayed_from: said })
    check(!relay.isError, `answer_question failed: ${JSON.stringify(relay.body)}`)
    check(relay.body.status === 'answered', 'answered')
    check(relay.body.answered_by === 'relay:shi', `answered_by relay:shi, got ${relay.body.answered_by}`)
    check(relay.body.answer.relayed_from === said, 'relayed_from stored')
    check(relay.body.woke_task === true, `woke the task (got ${JSON.stringify(relay.body)})`)
    check(relay.body.delivered === false, 'not delivered into a chat')

    const { question: stored } = await api(`/questions/${question.id}`)
    check(stored.delivered_at, 'marked delivered once the task was woken')
    const woken = new Database(path.join(dataDir, 'tasks.db'), { readonly: true })
    try {
      const job = woken.prepare(`SELECT * FROM agent_jobs WHERE task_id = ? AND id != 'job-wisp'`).get(task.id)
      check(job, 'a follow-up job was queued for the task')
      check(/Relayed by shi for the human, who said: “approve it/.test(job.user_message), `follow-up carries the human's words: ${job.user_message}`)
    } finally {
      woken.close()
    }

    // Refusals come back as errors and change nothing.
    const again = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'shi'), question_id: question.id, choices: ['b'], relayed_from: 'hold' })
    check(again.isError && /answered/.test(again.body.error), 'already answered: refused')
    const send = await callTool('answer_question', { agent: path.join(tmp, 'agents', 'shi'), question_id: approval.id, choices: ['send'], relayed_from: 'send it' })
    check(send.isError && /Message approvals/.test(send.body.error), 'message approval: refused')
    check((await api(`/questions/${approval.id}`)).question.status === 'open', 'approval still open')
    const own = await callTool('answer_question', { agent: agentDir, question_id: approval.id, choices: ['send'], relayed_from: 'send it' })
    check(own.isError, 'own question: refused')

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
