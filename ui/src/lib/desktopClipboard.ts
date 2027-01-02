/**
 * Clipboard rules for the Desktop view (DesktopView.tsx), kept free of React and the DOM so
 * scripts/test-desktop-clipboard.mjs can run them.
 *
 * A VNC server can send text that was only selected (TigerVNC `SendPrimary`, x11vnc's default),
 * and it arrives exactly like text that was copied. Writing it straight to this computer's
 * clipboard replaced what the person had copied here before they could paste it. So:
 *
 * - Text that follows a copy or cut key is written to this clipboard at once.
 * - Any other text is held, and written when the person leaves the desktop (`flush`), which is
 *   how a Copy button or a menu's Copy on the box still gets here.
 * - A paste announces this computer's text only when it is new. Otherwise it only presses Ctrl+V,
 *   so the last deliberate copy wins on either side.
 *
 * What it cannot do: tell a selection from a copy made with the mouse. Text selected on the box
 * does reach this clipboard when the person leaves the desktop. A server that should never send
 * selections sets TigerVNC `SendPrimary=0` (x11vnc `-noprimary`).
 *
 * Never log here: clipboard text is often a password.
 */

// How long after a copy or cut key text from the box counts as that copy. Long enough for a slow
// link, short enough that a later selection is not taken for it.
const COPY_KEY_WINDOW_MS = 3000

const XK_CONTROL_L = 0xffe3
const XK_SHIFT_L = 0xffe1
// Extended clipboard format bit for text (noVNC core/rfb.js).
const EXTENDED_TEXT = 1

/** The parts of noVNC's RFB the clipboard rules use. */
export interface ClipboardRfb {
  clipboardPasteFrom(text: string): void
  sendKey(keysym: number, code: string | null, down?: boolean): void
}

type RfbPrivate = {
  _clipboardText?: string | null
  _clipboardServerCapabilitiesFormats?: Record<number, unknown>
}

export type PasteAction = 'announced' | 'pressed' | 'empty' | 'needs-typing'

export interface DesktopClipboardOptions {
  rfb: ClipboardRfb
  readLocal: () => Promise<string>
  writeLocal: (text: string) => void
  now?: () => number
}

function hasExtendedClipboard(rfb: ClipboardRfb): boolean {
  return !!(rfb as unknown as RfbPrivate)._clipboardServerCapabilitiesFormats?.[EXTENDED_TEXT]
}

/** The plain VNC clipboard is Latin-1; servers with the extended clipboard (TigerVNC) take UTF-8. */
export function clipboardCarries(rfb: ClipboardRfb, text: string): boolean {
  return hasExtendedClipboard(rfb) || [...text].every(ch => (ch.codePointAt(0) ?? 0) <= 0xff)
}

export function pressWithControl(rfb: ClipboardRfb, letter: string, shift = false) {
  rfb.sendKey(XK_CONTROL_L, 'ControlLeft', true)
  if (shift) rfb.sendKey(XK_SHIFT_L, 'ShiftLeft', true)
  rfb.sendKey(letter.charCodeAt(0), `Key${letter.toUpperCase()}`)
  if (shift) rfb.sendKey(XK_SHIFT_L, 'ShiftLeft', false)
  rfb.sendKey(XK_CONTROL_L, 'ControlLeft', false)
}

export function createDesktopClipboard({ rfb, readLocal, writeLocal, now = Date.now }: DesktopClipboardOptions) {
  // Text the box sent that has not been written to this computer's clipboard yet.
  let pending: string | null = null
  // The last text both sides are known to share.
  let synced: string | null = null
  // The last text announced to the box.
  let announced: string | null = null
  let copyKeyAt = Number.NEGATIVE_INFINITY

  const writeThrough = (text: string) => {
    writeLocal(text)
    synced = text
    pending = null
  }

  return {
    /** noVNC's `clipboard` event: the box sent text. It may have been copied or only selected. */
    onServerText(text: string | null | undefined) {
      // noVNC forgets the text it announced whenever the box provides its own. The box still asks
      // for it for as long as it owns CLIPBOARD (a selection only takes PRIMARY), so put it back.
      const internals = rfb as unknown as RfbPrivate
      if (announced != null && '_clipboardText' in internals && hasExtendedClipboard(rfb)) internals._clipboardText = announced
      if (!text) return
      if (now() - copyKeyAt <= COPY_KEY_WINDOW_MS) writeThrough(text)
      else pending = text
    },

    /** A copy or cut key went to the box: the text it sends next was copied on purpose. */
    noteCopyKey() {
      copyKeyAt = now()
    },

    /** The person is leaving the desktop: text the box sent meanwhile goes to this clipboard. */
    flush() {
      if (pending != null) writeThrough(pending)
    },

    /**
     * Puts this computer's clipboard on the box and presses Ctrl+V there. `empty` and
     * `needs-typing` send nothing; the caller decides what to do with the text.
     */
    async paste(): Promise<{ action: PasteAction; text: string }> {
      const text = await readLocal()
      if (!text) return { action: 'empty', text }
      if (!clipboardCarries(rfb, text)) return { action: 'needs-typing', text }
      // The box sent text since the last paste and nothing new was copied here. Announcing now
      // would overwrite a copy made on the box with a button or a menu. Without announcing, the box
      // asks for this text if it still owns CLIPBOARD, and pastes its own copy if it does not.
      const keepBoxClipboard = pending != null && text === synced
      pending = null
      if (!keepBoxClipboard) {
        rfb.clipboardPasteFrom(text)
        announced = text
        synced = text
      }
      pressWithControl(rfb, 'v')
      return { action: keepBoxClipboard ? 'pressed' : 'announced', text }
    },
  }
}

export type DesktopClipboard = ReturnType<typeof createDesktopClipboard>
