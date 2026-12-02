#!/usr/bin/env node
// Add agent (server/add-agent.js): only inside the scan root, never hidden folders, creates the
// folder only when asked, writes agent.config once and never overwrites one.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addAgentFolder } from '../server/add-agent.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-add-agent-'))
const settings = { agentsRoot: root }
const status = code => e => e.status === code

assert.throws(() => addAgentFolder({ path: 'x' }, {}), status(400), 'no scan root')
assert.throws(() => addAgentFolder({ path: '' }, settings), status(400))
assert.throws(() => addAgentFolder({ path: '/etc' }, settings), status(400), 'outside the root')
assert.throws(() => addAgentFolder({ path: '../escape' }, settings), status(400), 'no escaping')
assert.throws(() => addAgentFolder({ path: root }, settings), status(400), 'not the root itself')
assert.throws(() => addAgentFolder({ path: '.secret/x', create: true }, settings), status(400), 'hidden folders are not scanned')
assert.throws(() => addAgentFolder({ path: 'missing' }, settings), status(404), 'no create without asking')

const made = addAgentFolder({ path: 'team/helper', name: 'Helper', description: 'Does things', create: true }, settings)
assert.equal(made.path, path.join(root, 'team', 'helper'))
assert.equal(made.created_folder, true)
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(made.path, 'agent.config'), 'utf8')), { name: 'Helper', description: 'Does things' })

fs.writeFileSync(path.join(made.path, 'agent.config'), '{"name":"Kept","command":"claude"}')
const again = addAgentFolder({ path: path.join(root, 'team', 'helper'), name: 'Other' }, settings)
assert.equal(again.wrote_config, false, 'an existing agent.config is never overwritten')
assert.equal(JSON.parse(fs.readFileSync(path.join(made.path, 'agent.config'), 'utf8')).name, 'Kept')

fs.mkdirSync(path.join(root, 'repo'))
const coding = addAgentFolder({ path: 'repo', coding: true }, settings)
assert.deepEqual(JSON.parse(fs.readFileSync(path.join(coding.path, 'agent.config'), 'utf8')), { name: 'repo', coding: true })

fs.rmSync(root, { recursive: true, force: true })
console.log('add-agent: ok')
