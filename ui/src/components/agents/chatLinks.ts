// Links in chat messages: web addresses and file paths an agent (or the person) mentions.
//
// Web links are ordinary <a target="_blank"> anchors; Electron opens them in the default browser.
// File paths become <a data-path="…"> anchors, and the chat decides how to open them (the Qalatra
// Markdown editor for .md, the computer's default app otherwise; see ConversationView).

export type ChatLink = { kind: 'web' | 'file'; target: string; label: string }

// An absolute or home-relative path with at least one folder: /Users/me/plan.md, ~/notes/x.md.
// The lookbehind keeps URLs (https://a/b) and words with slashes (and/or) out.
const PATH_RE = /(?<![\w:/.~-])(~\/|\/)(?:[\w.@+%-]+\/)*[\w.@+%-]+\/?/g
const LINE_SUFFIX_RE = /:\d+(?::\d+)?$/

/** Tidies a matched path: drops sentence punctuation and a trailing ":line[:col]". */
export function cleanPath(raw: string): string | null {
  let p = raw.replace(/[.,;:!?)\]'"]+$/, '')
  p = p.replace(LINE_SUFFIX_RE, '')
  if (p.startsWith('~/')) return p.length > 2 ? p : null
  // At least two segments, so "/" or "/tmp" on its own in prose is not a link.
  return /^\/[^/]+\/[^/]/.test(p) || /^\/[^/]+\.[\w]+$/.test(p) ? p : null
}

/** Every path in a run of plain text, with where each starts and ends. */
export function findPaths(text: string): Array<{ start: number; end: number; path: string }> {
  const out: Array<{ start: number; end: number; path: string }> = []
  for (const m of text.matchAll(PATH_RE)) {
    const path = cleanPath(m[0])
    if (!path) continue
    const start = m.index ?? 0
    out.push({ start, end: start + path.length, path })
  }
  return out
}

function hrefPath(href: string | null): string | null {
  if (!href) return null
  if (href.startsWith('file://')) {
    try { return decodeURIComponent(new URL(href).pathname) } catch { return null }
  }
  if (href.startsWith('/') || href.startsWith('~/')) return cleanPath(href)
  return null
}

function webLabel(href: string): string {
  let label = href
  try { const u = new URL(href); label = u.hostname.replace(/^www\./, '') + (u.pathname !== '/' ? u.pathname : '') } catch { /* not a URL: show it as written */ }
  return label.length > 60 ? `${label.slice(0, 59)}…` : label
}

function fileAnchor(doc: Document, path: string, text: string): HTMLAnchorElement {
  const a = doc.createElement('a')
  a.setAttribute('href', '#')
  a.setAttribute('data-path', path)
  a.setAttribute('title', `Open ${path}`)
  a.textContent = text
  return a
}

/**
 * Turns file paths in sanitized chat HTML into data-path anchors and marks web links to open
 * outside the app. Paths inside code blocks stay text (they are usually commands); a code span
 * that is exactly one path becomes a link.
 */
export function linkifyChatHtml(html: string): { html: string; links: ChatLink[] } {
  const doc = new DOMParser().parseFromString(`<div id="root">${html}</div>`, 'text/html')
  const root = doc.getElementById('root')!

  for (const a of Array.from(root.querySelectorAll('a'))) {
    const path = hrefPath(a.getAttribute('href'))
    if (path) {
      a.setAttribute('href', '#')
      a.setAttribute('data-path', path)
      a.removeAttribute('target')
      continue
    }
    const href = a.getAttribute('href') ?? ''
    if (/^https?:\/\//i.test(href)) {
      a.setAttribute('target', '_blank')
      a.setAttribute('rel', 'noreferrer noopener')
    }
  }

  for (const code of Array.from(root.querySelectorAll('code'))) {
    if (code.closest('pre') || code.closest('a')) continue
    const text = (code.textContent ?? '').trim()
    const path = cleanPath(text)
    // Only a span that is the path (give or take a ":line" suffix), not a command containing one.
    if (!path || text.replace(LINE_SUFFIX_RE, '') !== path) continue
    const a = fileAnchor(doc, path, '')
    code.replaceWith(a)
    a.appendChild(code)
  }

  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text)
  for (const node of textNodes) {
    if (node.parentElement?.closest('a, pre, code')) continue
    const text = node.data
    const hits = findPaths(text)
    if (!hits.length) continue
    const frag = doc.createDocumentFragment()
    let at = 0
    for (const h of hits) {
      if (h.start > at) frag.appendChild(doc.createTextNode(text.slice(at, h.start)))
      frag.appendChild(fileAnchor(doc, h.path, text.slice(h.start, h.end)))
      at = h.end
    }
    if (at < text.length) frag.appendChild(doc.createTextNode(text.slice(at)))
    node.replaceWith(frag)
  }

  // Every link, in reading order, once each.
  const links: ChatLink[] = []
  const seen = new Set<string>()
  for (const a of Array.from(root.querySelectorAll('a'))) {
    const path = a.getAttribute('data-path')
    const href = a.getAttribute('href') ?? ''
    const link: ChatLink | null = path
      ? { kind: 'file', target: path, label: path.split('/').filter(Boolean).pop() ?? path }
      : /^https?:\/\//i.test(href) ? { kind: 'web', target: href, label: webLabel(href) } : null
    if (!link || seen.has(`${link.kind}:${link.target}`)) continue
    seen.add(`${link.kind}:${link.target}`)
    links.push(link)
  }
  return { html: root.innerHTML, links }
}
