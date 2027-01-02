#!/usr/bin/env node
// The Desktop view's clipboard rules (ui/src/lib/desktopClipboard.ts) against a fake VNC client.
// Text that was only selected on the box used to replace this computer's clipboard, so the next
// paste put the box's own text back instead of what was copied here. Compiles the module with tsc
// into a temp dir so the assertions run against the real code. Run: npm run test:desktop
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = mkdtempSync(join(tmpdir(), 'qalatra-desktop-clipboard-'))

// Nothing in the module may log: clipboard text is often a password.
const logged = []
const realConsole = {}
for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
  realConsole[method] = console[method]
  console[method] = (...args) => logged.push([method, ...args])
}
const restoreConsole = () => { for (const [method, fn] of Object.entries(realConsole)) console[method] = fn }

try {
  execFileSync(join(ROOT, 'node_modules', '.bin', 'tsc'), [
    join(ROOT, 'ui', 'src', 'lib', 'desktopClipboard.ts'),
    '--outDir', out, '--module', 'commonjs', '--moduleResolution', 'node', '--target', 'es2022',
    '--declaration', 'false', '--noCheck',
  ], { stdio: 'inherit' })
  writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}')
  const { createDesktopClipboard } = createRequire(join(out, 'index.js'))('./desktopClipboard.js')

  const CONTROL = 0xffe3
  const CTRL_V = [[CONTROL, 'ControlLeft', true], ['v'.charCodeAt(0), 'KeyV', undefined], [CONTROL, 'ControlLeft', false]]

  /** A fake noVNC client, this computer's clipboard and a clock. */
  function setup({ extended = true, local = '' } = {}) {
    const world = { local, time: 1_000_000, announced: [], keys: [], writes: [] }
    const rfb = {
      // noVNC's private state, as core/rfb.js keeps it.
      _clipboardText: null,
      _clipboardServerCapabilitiesFormats: extended ? { 1: true } : {},
      clipboardPasteFrom(text) { world.announced.push(text); if (extended) rfb._clipboardText = text },
      sendKey(keysym, code, down) { world.keys.push([keysym, code, down]) },
    }
    const clip = createDesktopClipboard({
      rfb,
      readLocal: async () => world.local,
      writeLocal: text => { world.local = text; world.writes.push(text) },
      now: () => world.time,
    })
    // The box provides text: noVNC forgets what it had announced, then raises its clipboard event.
    const serverSends = text => { if (extended) rfb._clipboardText = null; clip.onServerText(text) }
    return { world, rfb, clip, serverSends }
  }

  // Copy here, select on the box, paste: this computer's text, and its clipboard untouched.
  // Repeated, with the box sending a different selection each time. (Failed before the change.)
  for (const extended of [true, false]) {
    const { world, clip, serverSends } = setup({ extended, local: 'copied-here' })
    for (const selected of ['field-text-1', 'field-text-2', 'field-text-3']) {
      serverSends(selected)
      assert.equal(world.local, 'copied-here', `a selection on the box leaves this clipboard alone (extended=${extended})`)
      const before = world.keys.length
      const pasted = await clip.paste()
      assert.equal(pasted.text, 'copied-here', 'the paste is of the text copied here')
      assert.deepEqual(world.keys.slice(before), CTRL_V, 'Ctrl+V is pressed once, at once')
      assert.equal(world.announced.at(-1), 'copied-here', 'the box was only ever told about the text copied here')
      assert.ok(!world.announced.includes(selected), 'the selection was never announced back to the box')
    }
    assert.deepEqual(world.writes, [], 'nothing was written to this clipboard')
  }

  // A copy or cut key, then text from the box: on this clipboard at once.
  {
    const { world, clip, serverSends } = setup({ local: 'old' })
    clip.noteCopyKey()
    world.time += 2_900
    serverSends('copied-on-box')
    assert.equal(world.local, 'copied-on-box')
    // Later than three seconds after the key it is held again.
    world.time += 200
    serverSends('selected-later')
    assert.equal(world.local, 'copied-on-box')
  }

  // Text with no copy key is written when the person leaves the desktop, once.
  {
    const { world, clip, serverSends } = setup({ local: 'old' })
    serverSends('copy-button-text')
    assert.equal(world.local, 'old')
    clip.flush()
    assert.equal(world.local, 'copy-button-text')
    clip.flush()
    assert.deepEqual(world.writes, ['copy-button-text'])
  }

  // Held text and nothing new copied here: Ctrl+V without announcing, so the last deliberate copy
  // wins.
  {
    const { world, clip, serverSends } = setup({ local: 'copied-here' })
    assert.equal((await clip.paste()).action, 'announced')
    assert.deepEqual(world.announced, ['copied-here'])
    serverSends('field-text')
    const before = world.keys.length
    assert.equal((await clip.paste()).action, 'pressed')
    assert.deepEqual(world.announced, ['copied-here'], 'not announced a second time')
    assert.deepEqual(world.keys.slice(before), CTRL_V)
    // With nothing held, the next paste announces again.
    assert.equal((await clip.paste()).action, 'announced')
  }

  // Held text but something new was copied here: the new text is announced.
  {
    const { world, clip, serverSends } = setup({ local: 'first' })
    await clip.paste()
    serverSends('field-text')
    world.local = 'second'
    assert.equal((await clip.paste()).action, 'announced')
    assert.deepEqual(world.announced, ['first', 'second'])
  }

  // Text copied on the box with the keyboard pastes back on the box.
  {
    const { world, clip, serverSends } = setup({ local: 'old' })
    clip.noteCopyKey()
    serverSends('copied-on-box')
    const pasted = await clip.paste()
    assert.equal(pasted.text, 'copied-on-box')
    assert.equal(world.announced.at(-1), 'copied-on-box')
  }

  // A paste ends the copy: text the box sends straight after it is held, not written.
  {
    const { world, clip, serverSends } = setup({ local: 'old' })
    clip.noteCopyKey()
    serverSends('copied-on-box')
    await clip.paste()
    serverSends('selected-after-paste')
    assert.equal(world.local, 'copied-on-box')
  }

  // The box's own text arriving after an announcement must not leave noVNC with nothing to answer
  // the box's request: a paste made just after a selection came out empty over a slow link.
  {
    const { rfb, clip, serverSends } = setup({ local: 'copied-here' })
    await clip.paste()
    serverSends('field-text')
    assert.equal(rfb._clipboardText, 'copied-here', 'noVNC still holds the announced text after the box sent its own')
  }
  // Without the extended clipboard the server already has the text; nothing is put back.
  {
    const { rfb, clip, serverSends } = setup({ extended: false, local: 'copied-here' })
    await clip.paste()
    serverSends('field-text')
    assert.equal(rfb._clipboardText, null)
  }
  // A client without noVNC's private fields at all still works.
  {
    const keys = []
    const announced = []
    const clip = createDesktopClipboard({
      rfb: { clipboardPasteFrom: t => announced.push(t), sendKey: (...k) => keys.push(k) },
      readLocal: async () => 'plain', writeLocal: () => {},
    })
    clip.onServerText('field-text')
    assert.equal((await clip.paste()).action, 'announced')
    assert.deepEqual(announced, ['plain'])
    assert.equal(keys.length, 3)
  }

  // Nothing to paste; and text the plain VNC clipboard cannot carry is left for the view to type.
  {
    const { world, clip } = setup({ local: '' })
    assert.equal((await clip.paste()).action, 'empty')
    assert.deepEqual([world.announced, world.keys], [[], []])
  }
  {
    const { world, clip } = setup({ extended: false, local: 'smile 😀' })
    assert.deepEqual(await clip.paste(), { action: 'needs-typing', text: 'smile 😀' })
    assert.deepEqual([world.announced, world.keys], [[], []])
    world.local = 'café'
    assert.equal((await clip.paste()).action, 'announced')
  }
  {
    const { world, clip } = setup({ extended: true, local: 'café 😀' })
    assert.equal((await clip.paste()).action, 'announced')
    assert.deepEqual(world.announced, ['café 😀'])
  }

  // Nothing copied here, but the box sent text (perhaps a Copy button there): Ctrl+V still goes,
  // with nothing announced, so the box pastes its own copy. Once only.
  {
    const { world, clip, serverSends } = setup({ local: '' })
    serverSends('copy-button-text')
    assert.equal((await clip.paste()).action, 'pressed')
    assert.deepEqual([world.announced, world.keys], [[], CTRL_V])
    assert.equal((await clip.paste()).action, 'empty')
    assert.equal(world.keys.length, 3)
  }

  // Typing this computer's text onto the box ends the copy, as a paste does. So does a paste that
  // had to be typed, and one with nothing to paste.
  for (const end of ['typed', 'needs-typing', 'empty']) {
    const { world, clip, serverSends } = setup({ extended: false, local: 'old' })
    clip.noteCopyKey()
    serverSends('copied-on-box')
    if (end === 'typed') clip.noteTyped()
    else { world.local = end === 'empty' ? '' : 'smile 😀'; await clip.paste(); world.local = 'copied-on-box' }
    serverSends('selected-afterwards')
    assert.equal(world.local, 'copied-on-box', `a selection after ${end} is held`)
  }

  // Empty text from the box is ignored.
  {
    const { world, clip, serverSends } = setup({ local: 'old' })
    clip.noteCopyKey()
    serverSends('')
    clip.flush()
    assert.deepEqual(world.writes, [])
  }

  assert.deepEqual(logged, [], 'the clipboard module never logs')
  restoreConsole()
  console.log('desktop clipboard: ok')
} finally {
  restoreConsole()
  rmSync(out, { recursive: true, force: true })
}
