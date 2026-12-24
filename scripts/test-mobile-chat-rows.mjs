#!/usr/bin/env node
/**
 * The mobile chat screen's list data (mobile/src/lib/chatRows.ts): how a polled transcript window
 * is folded into the rows already on screen, and the order an inverted list needs.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')

// TypeScript is installed with the root dependencies and with the mobile app's; use whichever is there.
function loadTypeScript() {
  for (const from of [path.join(ROOT, 'package.json'), path.join(ROOT, 'mobile', 'package.json')]) {
    try { return createRequire(from)('typescript') } catch { /* try the next one */ }
  }
  throw new Error('typescript is not installed: run npm ci (root) or npm ci --prefix mobile')
}
const ts = loadTypeScript()

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qalatra-chat-rows-test-'))
const sourcePath = path.join(ROOT, 'mobile', 'src', 'lib', 'chatRows.ts')
const compiled = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
  fileName: sourcePath,
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true },
})
const outPath = path.join(tempDir, 'chatRows.mjs')
fs.writeFileSync(outPath, compiled.outputText)

let failed = 0
function test(name, fn) {
  try { fn(); console.log(`ok - ${name}`) } catch (e) { failed++; console.error(`not ok - ${name}\n${e.stack}`) }
}

try {
  const { mergeTranscriptItems, buildRows, MAX_KEPT_ITEMS } = await import(pathToFileURL(outPath).href)

  const text = (index, body = `message ${index}`) => ({ index, kind: index % 2 ? 'assistant' : 'user', text: body, at: `2030-01-01T00:00:${String(index % 60).padStart(2, '0')}Z` })
  const tools = (index, n) => ({ index, kind: 'tools', at: null, calls: Array.from({ length: n }, (_, i) => ({ name: 'Read', summary: `Read file ${i}`, ok: true })) })
  const windowOf = (from, to) => ({ start: from, items: Array.from({ length: to - from }, (_, i) => text(from + i)) })
  const indexes = items => items.map(i => i.index)

  test('first load takes the window as is', () => {
    const next = windowOf(0, 5)
    assert.deepEqual(mergeTranscriptItems([], next), next.items)
  })

  test('an unchanged poll returns the same array and the same objects', () => {
    const held = mergeTranscriptItems([], windowOf(0, 5))
    assert.equal(mergeTranscriptItems(held, windowOf(0, 5)), held)
  })

  test('a new item is appended and the earlier objects are reused', () => {
    const held = mergeTranscriptItems([], windowOf(0, 5))
    const merged = mergeTranscriptItems(held, windowOf(0, 6))
    assert.deepEqual(indexes(merged), [0, 1, 2, 3, 4, 5])
    for (let i = 0; i < 5; i++) assert.equal(merged[i], held[i])
  })

  test('the last message growing replaces only that item', () => {
    const held = mergeTranscriptItems([], windowOf(0, 4))
    const next = windowOf(0, 4)
    next.items[3] = text(3, 'message 3\n\nand more')
    const merged = mergeTranscriptItems(held, next)
    assert.equal(merged[3].text, 'message 3\n\nand more')
    assert.notEqual(merged[3], held[3])
    for (let i = 0; i < 3; i++) assert.equal(merged[i], held[i])
  })

  test('a tool run gaining a call replaces only that item', () => {
    const held = mergeTranscriptItems([], { start: 0, items: [text(0), tools(1, 2)] })
    const same = mergeTranscriptItems(held, { start: 0, items: [text(0), tools(1, 2)] })
    assert.equal(same, held)
    const merged = mergeTranscriptItems(held, { start: 0, items: [text(0), tools(1, 3)] })
    assert.equal(merged[0], held[0])
    assert.equal(merged[1].calls.length, 3)
  })

  test('a tool call finishing (ok changes) is a change', () => {
    const running = tools(0, 1); running.calls[0].ok = null
    const held = mergeTranscriptItems([], { start: 0, items: [running] })
    const merged = mergeTranscriptItems(held, { start: 0, items: [tools(0, 1)] })
    assert.equal(merged[0].calls[0].ok, true)
  })

  test('items the window slid past are kept, with no gap and no duplicate', () => {
    let held = mergeTranscriptItems([], windowOf(20, 100))
    held = mergeTranscriptItems(held, windowOf(23, 103))
    assert.deepEqual(indexes(held), Array.from({ length: 83 }, (_, i) => 20 + i))
    held = mergeTranscriptItems(held, windowOf(24, 104))
    assert.equal(held.length, 84)
    assert.equal(new Set(indexes(held)).size, 84)
  })

  test('a new session starts over', () => {
    const held = mergeTranscriptItems([], windowOf(20, 100))
    const merged = mergeTranscriptItems(held, windowOf(0, 3), true)
    assert.deepEqual(indexes(merged), [0, 1, 2])
  })

  test('a window that does not join up starts over', () => {
    const held = mergeTranscriptItems([], windowOf(0, 10))
    const merged = mergeTranscriptItems(held, windowOf(50, 60))
    assert.deepEqual(indexes(merged), Array.from({ length: 10 }, (_, i) => 50 + i))
  })

  test('a transcript that got shorter drops what is no longer there', () => {
    const held = mergeTranscriptItems([], windowOf(0, 10))
    const merged = mergeTranscriptItems(held, windowOf(0, 4))
    assert.deepEqual(indexes(merged), [0, 1, 2, 3])
  })

  test('the kept list is capped and drops the oldest', () => {
    let held = mergeTranscriptItems([], windowOf(0, 80))
    for (let end = 81; end <= MAX_KEPT_ITEMS + 50; end++) held = mergeTranscriptItems(held, windowOf(end - 80, end))
    assert.equal(held.length, MAX_KEPT_ITEMS)
    assert.equal(held[0].index, 50)
    assert.equal(held[held.length - 1].index, MAX_KEPT_ITEMS + 49)
  })

  test('rows are newest first: pending, then the transcript backwards', () => {
    const rows = buildRows(windowOf(7, 10).items, [
      { job_id: 'a', text: 'first sent', status: 'queued', kind: null },
      { job_id: 'b', text: null, status: 'queued', kind: null },
      { job_id: 'c', text: 'second sent', status: 'sent', kind: null },
    ])
    assert.deepEqual(rows.map(r => r.key), ['pc', 'pa', 'i9', 'i8', 'i7'])
    assert.equal(rows[0].text, 'second sent')
    assert.equal(rows[2].item.index, 9)
  })

  test('row keys do not change when the window moves', () => {
    const before = buildRows(windowOf(0, 5).items, []).map(r => r.key)
    const after = buildRows(mergeTranscriptItems(windowOf(0, 5).items, windowOf(2, 7)), []).map(r => r.key)
    for (const key of before) assert.ok(after.includes(key))
  })
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}

if (failed) { console.error(`${failed} failed`); process.exit(1) }
console.log('mobile chat rows: all passed')
