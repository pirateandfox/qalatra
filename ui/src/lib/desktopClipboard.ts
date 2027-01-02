/**
 * Clipboard rules for the Desktop view (DesktopView.tsx), kept free of React and the DOM so
 * scripts/test-desktop-clipboard.mjs can run them.
 *
 * This first version is what the view did before: every text the box sends replaces this
 * computer's clipboard at once, and every paste announces this computer's text.
 */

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

export function createDesktopClipboard({ rfb, readLocal, writeLocal }: DesktopClipboardOptions) {
  return {
    onServerText(text: string | null | undefined) {
      if (text) writeLocal(text)
    },
    noteCopyKey() {},
    flush() {},
    async paste(): Promise<{ action: PasteAction; text: string }> {
      const text = await readLocal()
      if (!text) return { action: 'empty', text }
      if (!clipboardCarries(rfb, text)) return { action: 'needs-typing', text }
      rfb.clipboardPasteFrom(text)
      pressWithControl(rfb, 'v')
      return { action: 'announced', text }
    },
  }
}

export type DesktopClipboard = ReturnType<typeof createDesktopClipboard>
