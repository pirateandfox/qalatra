// "Add agent" from the Agents screen: make a folder an agent by giving it an agent.config, then
// rescan. Agents are discovered by the scan, so the folder must sit inside the scan root
// (resolveAgentsRoot) — anywhere else it would never be listed.
import fs from 'fs'
import os from 'os'
import path from 'path'
import { resolveAgentsRoot } from './agents.js'

function fail(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

const expandHome = p => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p)

/**
 * @param {object} body  { path (absolute, or relative to the agents root), name?, description?, coding?, create? }
 * @returns {{ path: string, created_folder: boolean, wrote_config: boolean }}
 */
export function addAgentFolder(body = {}, settings = {}) {
  const scan = resolveAgentsRoot(settings)
  if (!scan) throw fail(400, 'Set an agents folder in Settings first: agents are found by scanning it.')
  const raw = typeof body.path === 'string' ? body.path.trim() : ''
  if (!raw) throw fail(400, 'path required')
  // Same spelling as the scan uses, so the new agent's path matches what the scan stores.
  const root = scan.root
  const target = path.resolve(root, expandHome(raw))
  const rel = path.relative(root, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw fail(400, `The folder must be inside your agents folder (${scan.root}), where Qalatra looks for agents.`)
  }
  if (rel.split(path.sep).some(part => part.startsWith('.'))) throw fail(400, 'Hidden folders are not scanned; pick a folder without a leading dot.')

  let createdFolder = false
  if (!fs.existsSync(target)) {
    if (!body.create) throw fail(404, `No folder at ${target}. Tick "create it" to make one.`)
    fs.mkdirSync(target, { recursive: true })
    createdFolder = true
  } else if (!fs.statSync(target).isDirectory()) {
    throw fail(400, `${target} is a file, not a folder`)
  }

  const configPath = path.join(target, 'agent.config')
  let wroteConfig = false
  if (!fs.existsSync(configPath)) {
    const config = { name: String(body.name || '').trim() || path.basename(target) }
    const description = String(body.description || '').trim()
    if (description) config.description = description.slice(0, 300)
    if (body.coding) config.coding = true
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' })
    wroteConfig = true
  }
  return { path: target, created_folder: createdFolder, wrote_config: wroteConfig }
}
