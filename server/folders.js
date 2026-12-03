// Folder existence checks for the app. A desktop app connected to a remote server can keep a copy
// of that server's agent folders on this machine (Settings → Instances → "Local copy"); before it
// offers to run a chat here, it asks this server which of the paired folders actually exist.

import fs from 'fs'
import path from 'path'
import { expandHome } from './agents.js'

const MAX_PATHS = 1000

/**
 * [{ path, resolved, exists }] for each path given. `~` means this machine's home folder;
 * `resolved` is the absolute path to use from then on. A relative path is reported as missing.
 */
export function checkFolders(paths) {
  if (!Array.isArray(paths)) {
    const err = new Error('paths must be a list'); err.status = 400; throw err
  }
  if (paths.length > MAX_PATHS) {
    const err = new Error(`At most ${MAX_PATHS} paths per request`); err.status = 400; throw err
  }
  return paths.map(p => {
    const value = typeof p === 'string' ? p : ''
    const expanded = value ? expandHome(value) : ''
    const resolved = expanded && path.isAbsolute(expanded) ? path.resolve(expanded) : null
    let exists = false
    if (resolved) {
      try { exists = fs.statSync(resolved).isDirectory() } catch { /* missing or unreadable */ }
    }
    return { path: value, resolved, exists }
  })
}
