import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A profile id is a directory *name* on the machine running Claude. Never accept an
// arbitrary path from a client. A new profile can exist before its first transcript.
const PROFILE = /^\.claude(?:-[\p{L}\p{N}_][\p{L}\p{N}_. -]*)?$/u

function installed(dir) {
  try { if (fs.statSync(path.join(dir, 'projects')).isDirectory()) return true } catch {}
  return fs.existsSync(path.join(dir, '.claude.json')) || fs.existsSync(path.join(dir, 'settings.json'))
}

export function claudeProfiles(home = os.homedir()) {
  try {
    return fs.readdirSync(home).filter(name => PROFILE.test(name) && installed(path.join(home, name))).sort()
  } catch { return [] }
}

export function profileDir(id, runtime = 'claude') {
  if (id == null) return null // automatic: keep the agent's command and environment
  if (runtime !== 'claude' || typeof id !== 'string' || !PROFILE.test(id)) {
    throw Object.assign(new Error('Choose a valid profile for Claude.'), { status: 400 })
  }
  const dir = path.join(os.homedir(), id)
  if (!installed(dir)) {
    throw Object.assign(new Error(`Claude profile ${id} is unavailable on this server. Choose another profile or restore the folder.`), { status: 409 })
  }
  return dir
}

// Restrict transcripts and the live session picker to the selected profile. An
// unavailable profile should leave the chat readable in the list, with no fallback.
export function profileDirs(id) {
  if (id == null) return undefined
  return typeof id === 'string' && PROFILE.test(id) ? [path.join(os.homedir(), id)] : []
}

// A local copy's command can already select an account. Remove that assignment
// before applying a more specific choice, keeping the remaining arguments intact.
export function withoutConfigDir(command) {
  if (Array.isArray(command)) {
    return path.basename(command[0]) === 'env' ? command.filter(arg => !arg.startsWith('CLAUDE_CONFIG_DIR=')) : command
  }
  return String(command).replace(/(^|\s)CLAUDE_CONFIG_DIR=(?:'[^']*'|"[^"]*"|\S+)(?=\s|$)/g, '').trim()
}

// Prompt jobs pass the binary and argv straight through the login shell. A leading
// assignment in an instance's local command is an environment setting, not the binary.
export function commandProfileDir(command) {
  if (typeof command !== 'string') return null
  const value = /^\s*CLAUDE_CONFIG_DIR=('[^']*'|"[^"]*"|\S+)\s/.exec(command)?.[1]?.replace(/^['"]|['"]$/g, '')
  return value ? value.replace(/^(?:~|\$HOME)(?=\/|$)/, () => os.homedir()) : null
}
