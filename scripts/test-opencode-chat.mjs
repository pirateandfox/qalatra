// OpenCode chats and the "which agents can this server run" report: pure pieces, no CLI needed.
import assert from 'node:assert/strict'
import { getRuntime, inferRuntime } from '../server/agent-runtimes.js'
import { parseProbe, agentsFrom, terminalCommandFor } from '../server/cli-runtimes.js'
import { parseOpencodeExport, opencodeSessionExists } from '../server/opencode-transcripts.js'
import { opencodeConversationCommand, conversationCommand } from '../server/conversations.js'

// ── Probe output ─────────────────────────────────────────────────────────────
const found = parseProbe([
  'some shell banner',
  'qalatra-cli:claude=/usr/local/bin/claude',
  'qalatra-cli:codex=/usr/local/bin/codex',
  'qalatra-cli:opencode=/home/a/.npm/bin/opencode',
  'qalatra-auth:claude=1',
  'qalatra-auth:codex=0',
  'qalatra-model:opencode/big-pickle',
  'qalatra-model:google/gemini-2.5-pro',
  'qalatra-model:not a model; rm -rf',
  'qalatra-model:google/gemini-2.5-pro',
].join('\n'))
assert.equal(found.claude.signedIn, true)
assert.equal(found.codex.signedIn, false)
assert.deepEqual(found.opencode.models, ['opencode/big-pickle', 'google/gemini-2.5-pro'])

// ── What is offered ──────────────────────────────────────────────────────────
let agents = agentsFrom(found)
const by = id => agents.find(a => a.id === id)
assert.equal(by('claude').available, true)
assert.equal(by('codex').available, false, 'installed but not signed in is not usable')
assert.match(by('codex').reason, /isn't signed in/)
assert.equal(by('opencode').available, true)
assert.equal(by('opencode').live, false)

assert.equal(agentsFrom(parseProbe('qalatra-cli:claude=/x/claude\nqalatra-auth:claude=0')).find(a => a.id === 'claude').available, true, 'Claude runs under other accounts')

// Nothing installed: Claude and Codex are listed with the reason, OpenCode is left out.
agents = agentsFrom(parseProbe(''))
assert.match(by('claude').reason, /isn't installed/)
assert.equal(by('opencode'), undefined)

// Settings win over detection.
agents = agentsFrom(found, {
  hiddenAgents: 'claude', alwaysOfferAgents: ['codex'], opencodeModels: 'ollama/qwen3, bad model',
  terminalCommands: 'Gemini = gemini --yolo\nnot a line\nAider=aider',
})
assert.equal(by('claude'), undefined)
assert.equal(by('codex').available, true)
assert.deepEqual(by('opencode').models, ['ollama/qwen3'])
assert.deepEqual(agents.filter(a => a.id.startsWith('custom:')).map(a => [a.name, a.chat, a.terminal]), [['Gemini', false, true], ['Aider', false, true]])
assert.equal(terminalCommandFor({ terminalCommands: 'Gemini = gemini --yolo' }, 'custom:0'), 'gemini --yolo')
assert.equal(terminalCommandFor({}, 'custom:0'), null)

// OpenCode with no model to launch is not usable.
const none = parseProbe('qalatra-cli:opencode=/x/opencode')
assert.match(agentsFrom(none).find(a => a.id === 'opencode').reason, /no models/)

// ── Runtime adapter ──────────────────────────────────────────────────────────
assert.equal(inferRuntime('opencode run --auto', { onWarn: () => {} }), 'opencode')
const rt = getRuntime('opencode')
assert.deepEqual(rt.buildArgs({ baseArgs: ['run', '--auto', '--model', 'a/b'], prompt: '-hi', resumeMessage: 'x', resumeId: null }),
  ['run', '--auto', '--model', 'a/b', '--format', 'json', '--', '-hi'])
assert.deepEqual(rt.buildArgs({ baseArgs: ['--auto'], prompt: 'p', resumeMessage: 'next', resumeId: 'ses_abc12345' }),
  ['run', '--auto', '--format', 'json', '--session', 'ses_abc12345', '--', 'next'])

const consumer = rt.createConsumer({ stream: true })
const ev = o => JSON.stringify(o) + '\n'
consumer.push(ev({ type: 'step_start', sessionID: 'ses_abc12345', part: { messageID: 'm1' } }))
consumer.push(ev({ type: 'text', sessionID: 'ses_abc12345', part: { messageID: 'm1', text: 'Looking.' } }))
consumer.push(ev({ type: 'tool_use', sessionID: 'ses_abc12345', part: { messageID: 'm1', tool: 'bash' } }))
consumer.push(ev({ type: 'text', sessionID: 'ses_abc12345', part: { messageID: 'm2', text: 'Done: a.txt' } }))
let out = consumer.finish()
assert.equal(out.sessionId, 'ses_abc12345')
assert.equal(out.result, 'Done: a.txt', 'the reply is the last message, not the narration before tools')

const failed = rt.createConsumer({ stream: true })
failed.push(ev({ type: 'error', sessionID: 'ses_abc12345', error: { name: 'UnknownError', data: { message: 'Model not found' } } }))
out = failed.finish()
assert.match(out.result, /Model not found/)

// ── Commands ─────────────────────────────────────────────────────────────────
assert.deepEqual(opencodeConversationCommand(null, { model: 'opencode/big-pickle' }, {}),
  { command: 'opencode run --auto --model opencode/big-pickle', source: 'the built-in OpenCode command', declaredRuntime: 'opencode' })
assert.equal(opencodeConversationCommand(null, { model: "x'; rm -rf /" }, {}).command, 'opencode run --auto', 'an unsafe model is never added')
assert.equal(opencodeConversationCommand({ opencode_command: 'opencode run -m a/b' }, { model: 'c/d' }, {}).command, 'opencode run -m a/b')
assert.deepEqual(opencodeConversationCommand({ opencode_command: ['opencode', 'run'] }, { model: 'c/d' }, {}).command, ['opencode', 'run', '--model', 'c/d'])
assert.equal(conversationCommand({ command: 'claude -p' }, { runtime: 'opencode', model: null }, { defaultOpencodeCommand: 'opencode run' }, () => false).command, 'opencode run')
// A Claude chat in a folder whose command runs OpenCode uses the default Claude command.
assert.match(String(conversationCommand({ command: 'opencode run --auto' }, { runtime: 'claude' }, {}, () => false).command), /^claude/)

// ── Transcript ───────────────────────────────────────────────────────────────
assert.equal(opencodeSessionExists('ses_d94e08d7bffeAbC'), true)
assert.equal(opencodeSessionExists('4a5ac35a-1c7f-4b6d-86df-2195df0187cc'), false, 'the placeholder id is not a session')
const t = parseOpencodeExport({
  info: { id: 'ses_x', title: 'Fig' },
  messages: [
    { info: { role: 'user', time: { created: 1000 } }, parts: [{ type: 'text', text: '"Say fig.\n\n<qalatra-note>hidden</qalatra-note>"' }] },
    { info: { role: 'assistant', time: { created: 2000, completed: 2500 } }, parts: [
      { type: 'step-start' }, { type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'fig' },
      { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' } } },
      { type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: '/a/b.txt' } } },
      { type: 'text', text: 'a.txt' }, { type: 'step-finish' },
    ] },
  ],
})
assert.deepEqual(t.items.map(i => i.kind), ['user', 'assistant', 'tools', 'assistant'])
assert.equal(t.items[0].text, 'Say fig.')
assert.deepEqual(t.items[2].calls, [{ name: 'bash', summary: 'Ran ls', ok: true }, { name: 'read', summary: 'Read b.txt', ok: false }])
assert.equal(t.open, false)
assert.equal(t.title, 'Say fig.')
assert.equal(parseOpencodeExport({ messages: [{ info: { role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'hi' }] }] }).open, true)

console.log('opencode chat tests passed')
