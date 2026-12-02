import { memo, useMemo } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

// Agent replies are markdown. Rendered once per text (memo) and sanitised: transcripts can hold
// anything a tool returned. Links open outside the app.
const ChatMarkdown = memo(function ChatMarkdown({ text }: { text: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(text, { async: false, gfm: true, breaks: true }) as string
    const clean = DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } })
    return clean.replace(/<a /g, '<a target="_blank" rel="noreferrer noopener" ')
  }, [text])
  return <div className="aw-md" dangerouslySetInnerHTML={{ __html: html }} />
})

export default ChatMarkdown
