import { useEffect, useState } from 'react'
import { listDirectory, listWorkspaceRoots, type DirectoryEntry, type QalatraInstance } from '../../api'

/**
 * Pick any folder on the server (inside its workspace roots): browse from a root or type a path,
 * then "Use this folder". For the rare chat or terminal that isn't in an agent's folder.
 */
export default function FolderPicker({ action, on, onPick, onCancel }: {
  action: string
  /** The server whose folders to browse (default: the one the app is on). */
  on?: QalatraInstance
  onPick: (path: string) => void
  onCancel: () => void
}) {
  const [dir, setDir] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [entries, setEntries] = useState<DirectoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    listWorkspaceRoots(on)
      .then(roots => {
        const root = roots.find(r => r.exists && r.isDirectory)?.path
        if (root) { setDir(root); setTyped(root) } else setError('No workspace folder is set on this server (Settings).')
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [on])

  useEffect(() => {
    if (!dir) return
    let live = true
    setEntries(null); setError(null)
    listDirectory(dir, on)
      .then(r => {
        if (!live) return
        setEntries(r.entries.filter(e => e.type === 'directory' && !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)))
        setTyped(r.path)
      })
      .catch(e => { if (live) { setEntries([]); setError(e instanceof Error ? e.message : String(e)) } })
    return () => { live = false }
  }, [dir, on])

  const parent = dir && dir.replace(/\/+$/, '').includes('/') ? dir.replace(/\/+$/, '').replace(/\/[^/]+$/, '') || '/' : null

  return (
    <div className="aw-folder-picker">
      <div className="aw-new-conv-row">
        <input className="aw-input aw-grow" value={typed} spellCheck={false} aria-label="Folder"
          onChange={e => setTyped(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && typed.trim()) setDir(typed.trim()) }} />
        <button type="button" className="aw-btn primary" disabled={!typed.trim()} onClick={() => onPick(typed.trim())}>{action}</button>
        <button type="button" className="aw-btn ghost" onClick={onCancel}>Cancel</button>
      </div>
      <div className="aw-browser">
        <div className="aw-browser-list">
          {parent && <button type="button" className="aw-browser-open" onClick={() => setDir(parent)}>‹ Up</button>}
          {entries === null && !error && <div className="aw-dim aw-small">Loading…</div>}
          {entries?.length === 0 && !error && <div className="aw-dim aw-small">No folders here.</div>}
          {entries?.map(e => (
            <div key={e.path} className="aw-browser-row">
              <button type="button" className="aw-browser-open" onClick={() => setDir(e.path)} title="Open folder">📁 {e.name}</button>
              <button type="button" className="aw-btn ghost" onClick={() => onPick(e.path)}>{action}</button>
            </div>
          ))}
        </div>
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
    </div>
  )
}
