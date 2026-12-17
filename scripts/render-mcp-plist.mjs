// Legacy standalone MCP on macOS only. Qalatra Server normally starts its own MCP.
// Run `node scripts/render-mcp-plist.mjs` to print the plist without installing it.
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const dataDir = path.resolve(process.env.TASKOS_DB_DIR || path.join(root, 'db'))
const log = path.join(homedir(), 'Library', 'Logs', 'qalatra-mcp.log')
const plist = {
  Label: 'com.qalatra.mcp',
  ProgramArguments: [process.execPath, path.join(root, 'mcp', 'http-server-entry.cjs')],
  EnvironmentVariables: {
    TASKOS_DB_DIR: dataDir,
    TASKOS_SETTINGS_FILE: path.resolve(process.env.TASKOS_SETTINGS_FILE || path.join(dataDir, 'settings.json')),
  },
  WorkingDirectory: root,
  KeepAlive: true,
  ThrottleInterval: 5,
  RunAtLoad: true,
  StandardOutPath: log,
  StandardErrorPath: log,
}

process.stdout.write(execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
  input: JSON.stringify(plist),
}))
