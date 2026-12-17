// Browser renders both production clients against one isolated real server. The account API
// is stubbed locally. All requests outside the paired server and those two calls fail the test.
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
const { chromium } = createRequire(import.meta.url)(process.env.QALATRA_TEST_PLAYWRIGHT || 'playwright')
const socket = createServer().listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const dir = mkdtempSync(join(tmpdir(), 'qalatra-private-'))
const host = 'http://127.0.0.1:' + port
const server = spawn(process.execPath, ['server/index.js'], {
  env: {
    ...process.env,
    QALATRA_DATA_DIR: dir,
    TASKOS_DB_DIR: dir,
    TASKOS_SETTINGS_FILE: join(dir, 'settings.json'),
    QALATRA_API_HOST: '127.0.0.1',
    QALATRA_API_PORT: String(port),
    QALATRA_START_MCP: '0',
    QALATRA_START_WORKERS: '0',
    QALATRA_BACKUP_ON_SHUTDOWN: '0',
    QALATRA_BOOTSTRAP_TOKEN_FILE: '1',
  },
  stdio: 'ignore',
})
let browser
try {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(host + '/api/instance')
        .then(r => r.status === 401)
        .catch(() => false)
    )
      break
    await wait(100)
  }
  const token = readFileSync(join(dir, 'admin-token.txt'), 'utf8').trim()
  const title = 'Synthetic privacy check'
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
  const created = await fetch(host + '/api/v1/tasks', {
    method: 'POST',
    headers,
    body: JSON.stringify({ title, inbox: 1 }),
  })
  assert.ok(created.ok)
  browser = await chromium.launch({ executablePath: process.env.QALATRA_TEST_CHROME, headless: true })
  for (const kind of ['dist', 'dist-hosted']) {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    page.setDefaultTimeout(15000)
    const unexpected = new Set(),
      seen = new Set()
    const root = resolve('ui', kind)
    await page.addInitScript(
      ({ token }) => {
        localStorage.setItem(
          'qalatra.instances',
          JSON.stringify([{ name: 'Fixture', id: 'fake', url: 'https://server.example', token }]),
        )
        localStorage.setItem('qalatra.defaultInstanceId', 'fake')
        sessionStorage.setItem('qalatra.activeInstanceId', 'fake')
        localStorage.setItem('qalatra:marketing-analytics:v1', 'allow')
      },
      { token },
    )
    await page.route('**/*', async route => {
      const req = route.request(),
        { origin, pathname, search } = new URL(req.url())
      if (origin === 'https://client.example') {
        const path = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname))
        if (path.startsWith(root + '/') && existsSync(path) && req.method() === 'GET')
          return route.fulfill({ path })
      }
      if (origin === 'https://api.qalatra.com' && pathname === '/graphql' && kind === 'dist-hosted') {
        const op = req.postDataJSON()?.query ?? ''
        if (op.includes('AccountLogin'))
          return route.fulfill({
            json: { data: { login: { user: { id: 'test' }, token: 'fake-account', requires2FA: false } } },
          })
        if (op.includes('AccountEntitlements'))
          return route.fulfill({
            json: { data: { entitlements: [{ active: true, hasSeat: true, productKey: 'connect' }] } },
          })
      }
      if (
        origin === 'https://server.example' &&
        pathname.startsWith('/api/') &&
        !/analytics|telemetry|track|collect|capture/i.test(pathname)
      ) {
        seen.add(pathname)
        if (pathname === '/api/events') return route.fulfill({ status: 204 })
        const response = await fetch(host + pathname + search, {
          method: req.method(),
          headers: { Authorization: req.headers().authorization || '', 'Content-Type': 'application/json' },
          body: req.postData() ?? undefined,
          redirect: 'manual',
        })
        return route.fulfill({
          status: response.status,
          body: await response.text(),
          contentType: 'application/json',
        })
      }
      unexpected.add(origin + pathname)
      await route.abort()
    })
    page.on('websocket', ws => unexpected.add(new URL(ws.url()).origin))
    await page.goto('https://client.example/')
    if (kind === 'dist-hosted') {
      await page.locator('input[type=email]').fill('example@example.invalid')
      await page.locator('input[type=password]').fill('synthetic-fixture')
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    }
    try {
      await page.getByText(title, { exact: true }).first().waitFor()
      await page.getByText(title, { exact: true }).first().click()
      await page.keyboard.press('Escape')
      await page.getByText('Heartbeats', { exact: true }).first().click()
      await page.waitForTimeout(500)
    } catch (err) {
      console.log(String(err).slice(0, 430))
      console.log('Synthetic screen', (await page.locator('body').innerText()).slice(0, 260), [...unexpected])
      throw Error('Could not complete synthetic navigation on ' + kind)
    }
    assert.equal(unexpected.size, 0, 'Unexpected network destinations ' + [...unexpected].join(', '))
    assert.ok([...seen].some(url => url.startsWith('/api/v1/tasks')))
    assert.ok(seen.has('/api/v1/heartbeats'))
    await page.close()
    console.log(kind, 'passed pairing, task navigation and network checks')
  }
} finally {
  await browser?.close()
  const done = server.exitCode === null ? once(server, 'exit') : Promise.resolve()
  server.kill()
  await done
  rmSync(dir, { force: true, recursive: true })
}
