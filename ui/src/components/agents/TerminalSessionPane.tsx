import { Suspense, lazy, useState, type CSSProperties } from 'react'
import { removeTerminalSession, updateTerminalSession, type QalatraInstance, type TerminalSession } from '../../api'

const ServerTerminal = lazy(() => import('../ServerTerminal'))

/**
 * A plain terminal in the Chats list: a shell in tmux, no chat view. It keeps running when you
 * leave it, like a chat; End closes it.
 */
export default function TerminalSessionPane({ session, on, backLabel = 'Chats', onBack, onEnded, onRenamed }: {
  session: TerminalSession
  /** The server the terminal runs on (default: the one the app is on). */
  on?: QalatraInstance
  backLabel?: string
  onBack: () => void
  onEnded: () => void
  onRenamed: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(session.title)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function end() {
    setBusy(true); setError(null)
    try { await removeTerminalSession(session.id, on); onEnded() } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }

  async function rename() {
    setEditing(false)
    const t = title.trim()
    if (!t || t === session.title) { setTitle(session.title); return }
    try { await updateTerminalSession(session.id, { title: t }, on); onRenamed() } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }

  return (
    <div className="aw-conv-page" style={{ '--hue': '#64748b' } as CSSProperties}>
      <header className="aw-conv-head">
        <button type="button" className="aw-back aw-conv-back" onClick={onBack}>‹ {backLabel}</button>
        <div className="aw-conv-head-row">
        <div className="aw-conv-head-main">
          {editing
            ? <input className="aw-input aw-title-input" autoFocus value={title} aria-label="Terminal name" onChange={e => setTitle(e.target.value)}
                onBlur={() => void rename()} onKeyDown={e => { if (e.key === 'Enter') void rename(); if (e.key === 'Escape') { setTitle(session.title); setEditing(false) } }} />
            : <button type="button" className="aw-conv-h1" title="Rename" onClick={() => setEditing(true)}>{session.title}</button>}
          <span className="aw-dim aw-small" title={session.cwd}>⌨ Terminal · {session.cwd}</span>
        </div>
        <div className="aw-conv-actions">
          <button type="button" className="aw-btn soft" disabled={busy} title="Close the shell and remove it" onClick={() => void end()}>{busy ? 'Ending…' : 'End'}</button>
        </div>
        </div>
      </header>
      {error && <div className="aw-error" role="alert">{error}</div>}
      <div className="aw-conv-terminal">
        {session.status === 'running'
          ? (
            <Suspense fallback={<div className="aw-empty">Loading terminal…</div>}>
              <ServerTerminal key={session.id} session={session} instance={on} className="ide-terminal-xterm" />
            </Suspense>
          )
          : <div className="aw-empty">This terminal has ended. <button type="button" className="aw-link" onClick={() => void end()}>Remove it</button></div>}
      </div>
    </div>
  )
}
