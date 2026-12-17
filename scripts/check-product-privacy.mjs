// No tracking libraries, pixels, first-party collection routes or remote scripts in product builds.
// The website lives in a separate repository. Consent there never applies to these clients.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const forbidden = [
  /\b(?:google-analytics|googletagmanager|analytics\.google|plausible\.io|posthog|mixpanel|fullstory|hotjar|static\.cloudflareinsights|clarity\.ms|connect\.facebook\.net|cdn\.segment|api\.segment|sentry\.io|api2?\.amplitude)\b/i,
  /(?:@sentry\/|@amplitude\/|@segment\/analytics|@react-native-firebase\/analytics|firebase\/analytics|firebase-analytics|react-ga4|react-native-appsflyer|expo-analytics|@vercel\/analytics|@plausible-analytics\/|analytics-node|session-replay)/i,
  /\b(?:gtag|fbq|mixpanel\.track|analytics\.track|posthog\.capture)\s*\(/i,
  /<script\b[^>]{0,500}\bsrc\s*=\s*["'](?:https?:)?\/\//i,
  /["'`/](?:api\/)?(?:analytics|track|telemetry)\/(?:event|collect|capture|pageview)\b/i,
]
const detect = text => forbidden.findIndex(rule => rule.test(text))
for (const bad of [
  'https://plausible.io/api/event',
  'node_modules/@segment/analytics-next',
  'gtag("event")',
  '<script src="https://cdn.example.org/pixel.js">',
  '/api/analytics/event',
  'posthog-js',
  '@sentry/react-native',
]) {
  assert.notEqual(detect(bad), -1, 'Seeded tracker escaped the guard')
}
assert.equal(detect('/api/v1/agent-jobs'), -1)
const files = execFileSync(
  'git',
  [
    'ls-files',
    '-z',
    '--',
    'server',
    'mcp',
    'ui',
    'mobile',
    'packages',
    'deploy',
    '*.js',
    'package*.json',
    'electron-builder.yml',
    'db-worker.js',
  ],
  { encoding: 'utf8' },
)
  .split('\0')
  .filter(
    f => f && !f.startsWith('scripts/') && /\.(?:[cm]?[jt]sx?|json|html|swift|kt|css|template|ya?ml)$/i.test(f),
  )
function bundle(dir) {
  let n = 0
  for (const file of readdirSync(dir)) {
    const path = join(dir, file)
    if (statSync(path).isDirectory()) n += bundle(path)
    else if (/\.(?:js|html|css|bundle|hbc|json)$/.test(path)) {
      files.push(path)
      n++
    }
  }
  return n
}
for (const dir of process.argv.slice(2)) assert.ok(bundle(dir) > 0, 'No bundle files in ' + dir)
let bad = 0
for (const file of files) {
  const rule = detect(readFileSync(file, 'utf8'))
  if (rule !== -1) {
    console.error('Review privacy rule ' + (rule + 1) + ' in ' + file)
    bad++
  }
}
assert.equal(bad, 0, 'Product tracking guard failed')
console.log('Product privacy guard passed on ' + files.length + ' files and seeded failure cases')
