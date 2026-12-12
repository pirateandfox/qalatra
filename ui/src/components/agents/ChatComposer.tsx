import { useLayoutEffect, useRef, useState } from 'react'
import { uploadConversationFile, type ConversationFile } from '../../api'
import { formatSize, withAttachments } from './chatAttachments'

// Files upload as soon as they are picked, to the server that runs the conversation (laptop or a
// cloud box), so the agent can open them there. Sending names their saved paths.

interface Pending { key: string; name: string; size: number; file?: ConversationFile; error?: string }

const DRAFT_PREFIX = 'qalatra.chat.draft.'
function readDraft(id: string): string {
  try { return localStorage.getItem(DRAFT_PREFIX + id) ?? '' } catch { return '' }
}
function writeDraft(id: string, value: string) {
  try {
    if (value) localStorage.setItem(DRAFT_PREFIX + id, value)
    else localStorage.removeItem(DRAFT_PREFIX + id)
  } catch { /* storage full or unavailable: the draft just isn't kept */ }
}

export default function ChatComposer({ conversationId, agentName, hint, onSend, busy }: {
  conversationId: string
  agentName: string
  hint: string
  onSend: (text: string) => Promise<void>
  busy: boolean
}) {
  // What's typed is kept per chat (and across restarts) until it is sent, so leaving a chat to
  // check something never loses a half-written message.
  const [draft, setDraft] = useState(() => ({ id: conversationId, text: readDraft(conversationId) }))
  const text = draft.id === conversationId ? draft.text : readDraft(conversationId)
  const setText = (value: string) => { writeDraft(conversationId, value); setDraft({ id: conversationId, text: value }) }
  const [files, setFiles] = useState<Pending[]>([])
  const [dragging, setDragging] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(260, el.scrollHeight)}px`
  }, [text])

  const uploading = files.some(f => !f.file && !f.error)
  const ready = files.filter(f => f.file).map(f => f.file!)

  function add(list: FileList | File[]) {
    for (const file of Array.from(list)) {
      const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`
      // A pasted screenshot arrives as "image.png"; give it a name that will not collide.
      const name = file.name && file.name !== 'image.png' ? file.name : `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}.${(file.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`
      setFiles(prev => [...prev, { key, name, size: file.size }])
      uploadConversationFile(conversationId, file, name)
        .then(saved => setFiles(prev => prev.map(p => (p.key === key ? { ...p, file: saved } : p))))
        .catch(e => setFiles(prev => prev.map(p => (p.key === key ? { ...p, error: e instanceof Error ? e.message : String(e) } : p))))
    }
  }

  async function send() {
    const t = text.trim()
    if ((!t && !ready.length) || busy || uploading) return
    const message = withAttachments(t || 'Here are the attached files.', ready)
    const kept = files
    setText(''); setFiles([])
    try { await onSend(message) } catch { setText(t); setFiles(kept) }
  }

  return (
    <div
      className={`aw-composer${dragging ? ' is-dragging' : ''}`}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true) } }}
      onDragLeave={() => setDragging(false)}
      onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); add(e.dataTransfer.files) } }}
    >
      {files.length > 0 && (
        <div className="aw-attach-row">
          {files.map(f => (
            <span key={f.key} className={`aw-attach-chip${f.error ? ' is-error' : ''}`} title={f.error ?? f.file?.path ?? 'Uploading…'}>
              {!f.file && !f.error && <span className="aw-spin" aria-hidden="true" />}
              <span className="aw-attach-name">{f.name}</span>
              <span className="aw-dim">{f.error ? 'failed' : formatSize(f.size)}</span>
              <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles(prev => prev.filter(p => p.key !== f.key))}>×</button>
            </span>
          ))}
        </div>
      )}
      <button type="button" className="aw-icon-btn aw-attach-btn" title="Attach files (or paste / drop them here)" aria-label="Attach files"
        onClick={() => picker.current?.click()}>＋</button>
      <input ref={picker} type="file" multiple hidden onChange={e => { if (e.target.files) add(e.target.files); e.target.value = '' }} />
      <textarea
        ref={ref}
        className="aw-input aw-composer-input"
        rows={1}
        placeholder={`Message ${agentName}`}
        aria-label={`Message ${agentName}`}
        value={text}
        onChange={e => setText(e.target.value)}
        onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); add(e.clipboardData.files) } }}
        onKeyDown={e => {
          // Enter sends, like a terminal; Shift+Enter is a new line.
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send() }
        }}
      />
      <button type="button" className="aw-btn primary" disabled={(!text.trim() && !ready.length) || busy || uploading} onClick={() => void send()}>
        {busy ? 'Sending…' : uploading ? 'Uploading…' : 'Send'}
      </button>
      <div className="aw-composer-hint aw-dim aw-small">{hint} Shift+Enter for a new line. Paste or drop files to attach.</div>
    </div>
  )
}
