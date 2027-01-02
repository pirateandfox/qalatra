import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import RFB from '@novnc/novnc'
import { desktopSocketUrl, getDesktopStatus } from '../api'
import { createDesktopClipboard, pressWithControl, type DesktopClipboard } from '../lib/desktopClipboard'
import './BoxWebView.css'
import './DesktopView.css'

/**
 * The box's desktop over VNC, through the Qalatra server (server/desktop.js), so it opens with the
 * app's token and the box's VNC password never leaves the box.
 *
 * Keys a Mac user expects are translated, because the box is Linux: ⌘V puts this Mac's clipboard on
 * the box and presses Ctrl+V there; ⌘⇧V types it out instead (for terminals, and for text the VNC
 * clipboard can't carry); ⌘C/⌘X/⌘A/⌘Z… become Ctrl+…; and text copied on the box lands on this
 * Mac's clipboard: at once after a copy or cut key, otherwise when the pointer or focus leaves the
 * desktop, because a server can also send text that was only selected and that must not replace
 * what was copied here (rules and their limit: lib/desktopClipboard.ts). Command itself is never
 * sent, so the box never sees a stuck Super key.
 */

const XK = { Return: 0xff0d, Tab: 0xff09 }
// ⌘ + these letters become Ctrl + the letter on the box.
const COMMAND_AS_CONTROL = new Set(['a', 'c', 'f', 'l', 'n', 'o', 'p', 'r', 's', 't', 'w', 'x', 'y', 'z'])
// Typing more than this is almost certainly a mistake (and takes a while).
const MAX_TYPED_CHARS = 5000

type Electronish = Window & { electronAPI?: { readClipboard?: () => Promise<string>; writeClipboard?: (text: string) => void } }

async function readLocalClipboard(): Promise<string> {
  const api = (window as Electronish).electronAPI
  if (api?.readClipboard) return (await api.readClipboard()) ?? ''
  try { return (await navigator.clipboard?.readText?.()) ?? '' } catch { return '' }
}

function writeLocalClipboard(text: string) {
  const api = (window as Electronish).electronAPI
  if (api?.writeClipboard) api.writeClipboard(text)
  else navigator.clipboard?.writeText?.(text).catch(() => {})
}

function keysymFor(ch: string): number {
  if (ch === '\n') return XK.Return
  if (ch === '\t') return XK.Tab
  const code = ch.codePointAt(0) ?? 0
  if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) return code
  return 0x01000000 | code // X11 Unicode keysym
}

function typeText(rfb: RFB, text: string) {
  for (const ch of text.replace(/\r\n?/g, '\n').slice(0, MAX_TYPED_CHARS)) rfb.sendKey(keysymFor(ch), null)
}

// Keys that copy or cut on the box when held with Ctrl (Ctrl+Shift+C/X in terminals included).
const CONTROL_COPY_KEYS = new Set(['c', 'x', 'insert'])

type State = 'checking' | 'connecting' | 'connected' | 'disconnected' | 'unavailable'

const STATE_LABEL: Record<State, string> = {
  checking: 'Connecting',
  connecting: 'Connecting',
  connected: 'Connected',
  disconnected: 'Disconnected',
  unavailable: 'Unavailable',
}

export default function DesktopView() {
  const screenRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  const [fullscreen, setFullscreen] = useState(false)

  // Full screen takes this view (toolbar + desktop) to the whole display; Esc or the button
  // brings it back into the app. With a server that resizes (TigerVNC), the box follows.
  useEffect(() => {
    const view = viewRef.current
    const onChange = () => setFullscreen(!!view && document.fullscreenElement === view)
    document.addEventListener('fullscreenchange', onChange)
    return () => {
      document.removeEventListener('fullscreenchange', onChange)
      // Leaving the Desktop tab while full screen must not strand the window full screen.
      if (view && document.fullscreenElement === view) void document.exitFullscreen().catch(() => {})
    }
  }, [])
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    else void viewRef.current?.requestFullscreen().catch(() => {})
    rfbRef.current?.focus()
  }, [])
  const rfbRef = useRef<RFB | null>(null)
  const clipboardRef = useRef<DesktopClipboard | null>(null)
  const [state, setState] = useState<State>('checking')
  const [message, setMessage] = useState<string | null>(null)
  const [desktopName, setDesktopName] = useState<string | null>(null)
  const [needPassword, setNeedPassword] = useState(false)
  const [password, setPassword] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  const flash = useCallback((text: string) => {
    setNotice(text)
    window.setTimeout(() => setNotice(current => (current === text ? null : current)), 2200)
  }, [])

  const paste = useCallback(async (asTyping: boolean) => {
    const rfb = rfbRef.current
    const clipboard = clipboardRef.current
    if (!rfb || !clipboard) return
    // No wait between announcing the text and Ctrl+V: the box asks for the text when the pasting
    // app asks for it, and that request waits for our answer (measured up to a 1 s round trip).
    let pasted: Awaited<ReturnType<DesktopClipboard['paste']>>
    if (asTyping) {
      const typed = await readLocalClipboard()
      clipboard.noteTyped()
      pasted = { action: typed ? 'needs-typing' : 'empty', text: typed }
    } else {
      pasted = await clipboard.paste()
    }
    const { action, text } = pasted
    if (action === 'empty') { flash('Clipboard is empty'); return }
    if (action === 'needs-typing') {
      typeText(rfb, text)
      flash(text.length > MAX_TYPED_CHARS ? `Typed the first ${MAX_TYPED_CHARS} characters` : 'Typed clipboard')
    }
  }, [flash])

  // Connect: check the box has a desktop, take a one-time ticket, hand noVNC the socket.
  useEffect(() => {
    const screen = screenRef.current
    if (!screen) return
    let cancelled = false
    let rfb: RFB | null = null
    setState('checking')
    setMessage(null)
    setNeedPassword(false)

    ;(async () => {
      const status = await getDesktopStatus()
      if (cancelled) return
      if (!status.available) {
        setState('unavailable')
        setMessage(status.error)
        return
      }
      setState('connecting')
      const url = await desktopSocketUrl()
      if (cancelled) return
      rfb = new RFB(screen, url, { wsProtocols: ['binary'], shared: true })
      rfbRef.current = rfb
      const clipboard = createDesktopClipboard({ rfb, readLocal: readLocalClipboard, writeLocal: writeLocalClipboard })
      clipboardRef.current = clipboard
      rfb.scaleViewport = true
      rfb.resizeSession = true // honoured by servers that can resize (TigerVNC); ignored by x11vnc
      rfb.focusOnClick = true
      rfb.background = 'var(--panel-bg)'
      rfb.addEventListener('connect', () => { setState('connected'); rfb?.focus() })
      rfb.addEventListener('disconnect', (e: Event) => {
        if (cancelled) return
        const clean = (e as CustomEvent<{ clean: boolean }>).detail?.clean
        setState('disconnected')
        setMessage(current => current ?? (clean ? null : 'The connection to the desktop dropped.'))
        rfbRef.current = null
        // Text copied on the box just before the connection went is not lost.
        clipboard.flush()
        if (clipboardRef.current === clipboard) clipboardRef.current = null
      })
      rfb.addEventListener('credentialsrequired', () => setNeedPassword(true))
      rfb.addEventListener('securityfailure', (e: Event) => {
        setMessage((e as CustomEvent<{ reason?: string }>).detail?.reason || 'The desktop refused the connection.')
      })
      rfb.addEventListener('desktopname', (e: Event) => setDesktopName((e as CustomEvent<{ name: string }>).detail?.name ?? null))
      rfb.addEventListener('clipboard', (e: Event) => {
        clipboard.onServerText((e as CustomEvent<{ text: string }>).detail?.text)
      })
    })().catch(err => {
      if (cancelled) return
      setState('unavailable')
      setMessage(err instanceof Error ? err.message : String(err))
    })

    return () => {
      cancelled = true
      rfbRef.current = null
      clipboardRef.current?.flush()
      clipboardRef.current = null
      try { rfb?.disconnect() } catch { /* already closed */ }
    }
  }, [attempt])

  // Leaving the desktop (pointer out, focus elsewhere, another window or tab) is when text the box
  // sent without a copy key reaches this Mac's clipboard. Pointer-leave comes first and matters in
  // a browser, which refuses clipboard writes once the page has lost focus.
  useEffect(() => {
    const screen = screenRef.current
    if (!screen) return
    const flush = () => clipboardRef.current?.flush()
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush() }
    screen.addEventListener('pointerleave', flush)
    screen.addEventListener('focusout', flush)
    window.addEventListener('blur', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      screen.removeEventListener('pointerleave', flush)
      screen.removeEventListener('focusout', flush)
      window.removeEventListener('blur', flush)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Mac shortcuts → Linux. Capture phase on the screen's container runs before noVNC's own key
  // handler on the canvas inside it, so a handled key never reaches the box as Super+key.
  useEffect(() => {
    const screen = screenRef.current
    if (!screen) return
    const onKey = (e: KeyboardEvent) => {
      const rfb = rfbRef.current
      if (!rfb) return
      if (e.key === 'Meta') { e.preventDefault(); e.stopPropagation(); return }
      // A copy or cut typed the Linux way goes to the box untouched; note it so the text the box
      // sends back is taken as copied, not merely selected.
      if (e.type === 'keydown' && e.ctrlKey && !e.metaKey && !e.altKey && CONTROL_COPY_KEYS.has(e.key.toLowerCase())) {
        clipboardRef.current?.noteCopyKey()
      }
      if (!e.metaKey || e.ctrlKey || e.altKey) return
      // Every ⌘ combination stays off the box.
      e.stopPropagation()
      const letter = e.key.toLowerCase()
      if (letter === 'v' || COMMAND_AS_CONTROL.has(letter)) {
        e.preventDefault()
        if (e.type !== 'keydown' || e.repeat) return
        if (letter === 'v') { void paste(e.shiftKey); return }
        if (letter === 'c' || letter === 'x') clipboardRef.current?.noteCopyKey()
        pressWithControl(rfb, letter, e.shiftKey)
        return
      }
      // Anything else (⌘1, ⌘[, ⌘K…) is the app's: hand it to the window's shortcut handlers.
      window.dispatchEvent(new KeyboardEvent(e.type, e))
    }
    screen.addEventListener('keydown', onKey, true)
    screen.addEventListener('keyup', onKey, true)
    return () => {
      screen.removeEventListener('keydown', onKey, true)
      screen.removeEventListener('keyup', onKey, true)
    }
  }, [paste])

  const submitPassword = (e: FormEvent) => {
    e.preventDefault()
    rfbRef.current?.sendCredentials({ password })
    setPassword('')
    setNeedPassword(false)
  }

  const showOverlay = state !== 'connected'
  const connection = state === 'connected' ? 'connected' : state === 'checking' || state === 'connecting' ? 'connecting' : 'unavailable'

  return (
    <div className={`box-web-view desktop-view${fullscreen ? ' is-fullscreen' : ''}`} ref={viewRef}>
      <header className="box-web-toolbar">
        <div className="box-web-title">
          <span className="box-web-label">Desktop</span>
          {desktopName && <span className="desktop-name">{desktopName}</span>}
        </div>
        <div className="box-web-actions">
          {notice && <span className="desktop-notice" role="status">{notice}</span>}
          <span className="desktop-hint" title="⌘V pastes this Mac's clipboard on the box. ⌘⇧V types it instead (terminals, emoji). ⌘C, ⌘X, ⌘A, ⌘Z… work as Ctrl on the box. Text you copy there with ⌘C or ⌘X lands on this Mac's clipboard at once; text copied with a button or a menu lands when you leave the desktop.">
            ⌘V paste · ⌘⇧V type
          </span>
          <span className={`box-web-status box-web-status-${connection}`} title={message ?? undefined} role="status" aria-live="polite">
            <span className="box-web-status-dot" aria-hidden="true" />
            <span className="box-web-status-text">{STATE_LABEL[state]}</span>
          </span>
          <button className="box-web-button" onClick={toggleFullscreen} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
            title={fullscreen ? 'Back into Qalatra (Esc)' : 'Full screen: just the desktop'}>
            <span className="box-web-button-icon" aria-hidden="true">{fullscreen ? '⤡' : '⤢'}</span>
            <span className="box-web-button-text">{fullscreen ? 'Exit full screen' : 'Full screen'}</span>
          </button>
          <button className="box-web-button" onClick={() => setAttempt(n => n + 1)} disabled={state === 'checking' || state === 'connecting'} aria-label="Reconnect">
            <span className="box-web-button-icon" aria-hidden="true">↻</span>
            <span className="box-web-button-text">Reconnect</span>
          </button>
        </div>
      </header>

      <div className="box-web-body desktop-body">
        <div ref={screenRef} className="desktop-screen" />
        {needPassword && (
          <form className="desktop-overlay" onSubmit={submitPassword}>
            <strong>This desktop needs its VNC password</strong>
            <span>Qalatra couldn't find it on the box. Set <code>desktopVncPasswordFile</code> in the box's settings to skip this next time.</span>
            <input type="password" autoFocus value={password} onChange={e => setPassword(e.target.value)} placeholder="VNC password" />
            <button className="box-web-button" type="submit">Connect</button>
          </form>
        )}
        {showOverlay && !needPassword && (
          <div className="desktop-overlay">
            {state === 'checking' || state === 'connecting' ? (
              <><span className="box-web-spinner" aria-hidden="true" /><span>Connecting to the desktop…</span></>
            ) : state === 'unavailable' ? (
              <><strong>No desktop on this box</strong><span>{message || 'Nothing is listening for VNC on this server.'}</span></>
            ) : (
              <><strong>Disconnected</strong>{message && <span>{message}</span>}
                <button className="box-web-button" onClick={() => setAttempt(n => n + 1)}>Reconnect</button></>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
