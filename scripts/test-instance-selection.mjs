#!/usr/bin/env node
// Regression test for which server a client uses after one is removed (packages/shared/src/runtime.ts).
// Removing the selected server on the phone used to clear both the active and default ids, and with
// no local server to fall back to the app showed the first-run "Connect your Qalatra server" screen,
// with its remaining servers unreachable. Compiles the shared package with tsc into a temp dir so the
// assertions run against the real code.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = mkdtempSync(join(tmpdir(), 'qalatra-instance-selection-'))

try {
  execFileSync(join(ROOT, 'node_modules', '.bin', 'tsc'), [
    '-p', join(ROOT, 'packages', 'shared', 'tsconfig.json'),
    '--noEmit', 'false', '--outDir', out, '--module', 'commonjs', '--moduleResolution', 'node',
    '--verbatimModuleSyntax', 'false', '--declaration', 'false', '--noCheck',
  ], { stdio: 'inherit' })
  writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}')
  const require = createRequire(join(out, 'index.js'))

  const kv = () => {
    const m = new Map()
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }
  }
  const servers = [
    { id: 'a', name: 'Alpha', url: 'https://alpha.example.com', token: 't1' },
    { id: 'b', name: 'Beta', url: 'https://beta.example.com', token: 't2' },
    { id: 'c', name: 'Gamma', url: 'https://gamma.example.com', token: 't3' },
  ]

  function fresh({ local }) {
    for (const key of Object.keys(require.cache)) if (key.startsWith(out)) delete require.cache[key]
    const platform = require('./platform.js')
    const runtime = require('./runtime.js')
    platform.configurePlatform({
      persistent: kv(),
      session: kv(),
      capabilities: {},
      ...(local ? { resolveLocalInstance: async () => ({ id: 'local-server', name: 'Local', url: 'http://127.0.0.1:3456', token: 'x' }) } : {}),
    })
    runtime.saveInstances(servers)
    return runtime
  }

  // Phone: removing the default server moves to a remaining one, never to "not connected".
  let r = fresh({ local: false })
  r.setDefaultInstance('a')
  assert.equal(r.getActiveInstance()?.id, 'a')
  r.removeInstance('a')
  assert.equal(r.getActiveInstance()?.id, 'b', 'phone falls through to a remaining server')
  assert.equal(r.getDefaultInstanceId(), 'b', 'and stores it as the new default')

  // Phone: removing the active (session) server also keeps a server selected.
  r = fresh({ local: false })
  r.setActiveInstance('c')
  r.removeInstance('c')
  assert.ok(r.getActiveInstance(), 'phone stays connected after removing the active server')

  // Phone already stuck (default cleared by an older build): recovers on read.
  r = fresh({ local: false })
  assert.equal(r.getActiveInstance()?.id, 'a', 'no selection + stored servers -> first server')

  // Phone with nothing stored: still not connected (onboarding is right here).
  r = fresh({ local: false })
  r.saveInstances([])
  assert.equal(r.getActiveInstance(), null)

  // Desktop: unchanged — no selection means the local server.
  r = fresh({ local: true })
  r.setDefaultInstance('a')
  r.removeInstance('a')
  assert.equal(r.getActiveInstanceId(), null, 'desktop falls back to Local Server')
  assert.equal(r.getDefaultInstanceId(), null)

  console.log('instance selection: all cases passed')
} finally {
  rmSync(out, { recursive: true, force: true })
}
