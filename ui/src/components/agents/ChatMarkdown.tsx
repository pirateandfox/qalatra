import { memo, useMemo, type MouseEvent, type ReactNode } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { findPaths, linkifyChatHtml, type ChatLink } from './chatLinks'

export type OpenPath = (path: string) => void

/** Sends a click on a file link (a[data-path]) to the chat; web links open in the browser. */
function pathClick(onOpenPath?: OpenPath) {
  return (e: MouseEvent<HTMLElement>) => {
    const a = (e.target as HTMLElement).closest('a[data-path]')
    if (!a) return
    e.preventDefault()
    const path = a.getAttribute('data-path')
    if (path && onOpenPath) onOpenPath(path)
  }
}

// Agent replies are markdown. Raw HTML in the source is sanitised away; links open outside the app.
const ChatMarkdown = memo(function ChatMarkdown({ text, onOpenPath }: { text: string; onOpenPath?: OpenPath }) {
  const { html, links } = useMemo(() => {
    // Text converted from an HTML email keeps its layout tables as lines of bare pipes; drop them.
    const raw = marked.parse(text.replace(/^[ \t]*\|(?:[ \t]*\|)*[ \t]*$/gm, ''), { async: false, gfm: true, breaks: true }) as string
    const clean = DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } })
    return linkifyChatHtml(clean)
  }, [text])
  return (
    <>
      <div className="aw-md" onClick={pathClick(onOpenPath)} dangerouslySetInnerHTML={{ __html: html }} />
      {links.length > 1 && <LinkRow links={links} onOpenPath={onOpenPath} />}
    </>
  )
})

/** The files and pages a message mentions, gathered under it so they're easy to find. */
export function LinkRow({ links, onOpenPath }: { links: ChatLink[]; onOpenPath?: OpenPath }) {
  return (
    <div className="aw-link-row" aria-label="Links in this message">
      {links.map(l => l.kind === 'web'
        ? <a key={`w:${l.target}`} className="aw-link-chip is-web" href={l.target} target="_blank" rel="noreferrer noopener" title={l.target}>{l.label}</a>
        : <button key={`f:${l.target}`} type="button" className="aw-link-chip is-file" title={`Open ${l.target}`} onClick={() => onOpenPath?.(l.target)}>{l.label}</button>)}
    </div>
  )
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g

/** Plain text (the person's own messages) with its web links and file paths clickable. */
export function LinkedText({ text, onOpenPath }: { text: string; onOpenPath?: OpenPath }) {
  const parts = useMemo(() => {
    const hits: Array<{ start: number; end: number; node: (key: number) => ReactNode }> = []
    for (const m of text.matchAll(URL_RE)) {
      const start = m.index ?? 0
      const url = m[0]
      hits.push({ start, end: start + url.length, node: k => <a key={k} href={url} target="_blank" rel="noreferrer noopener">{url}</a> })
    }
    for (const h of findPaths(text)) {
      if (hits.some(x => h.start < x.end && h.end > x.start)) continue
      hits.push({ start: h.start, end: h.end, node: k => <a key={k} href="#" data-path={h.path} title={`Open ${h.path}`}>{text.slice(h.start, h.end)}</a> })
    }
    hits.sort((a, b) => a.start - b.start)
    const out: ReactNode[] = []
    let at = 0
    hits.forEach((h, i) => {
      if (h.start > at) out.push(text.slice(at, h.start))
      out.push(h.node(i))
      at = h.end
    })
    if (at < text.length) out.push(text.slice(at))
    return out
  }, [text])
  return <span className="aw-pre" onClick={pathClick(onOpenPath)}>{parts}</span>
}

export default ChatMarkdown
