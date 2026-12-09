// The parts of noVNC's RFB client (@novnc/novnc, plain JS) the Desktop view uses.
declare module '@novnc/novnc' {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: {
      shared?: boolean
      credentials?: { username?: string; password?: string; target?: string }
      wsProtocols?: string[]
    })
    scaleViewport: boolean
    resizeSession: boolean
    clipViewport: boolean
    viewOnly: boolean
    focusOnClick: boolean
    showDotCursor: boolean
    qualityLevel: number
    compressionLevel: number
    background: string
    disconnect(): void
    sendCredentials(credentials: { username?: string; password?: string; target?: string }): void
    sendKey(keysym: number, code: string | null, down?: boolean): void
    focus(options?: FocusOptions): void
    blur(): void
    clipboardPasteFrom(text: string): void
  }
}
