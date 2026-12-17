import { useEffect, useState } from 'react'
import { listDirectory, listWorkspaceRoots, type DirectoryEntry, type QalatraInstance } from '../../api'

/**
 * Pick any folder on a server (inside its workspace roots): browse from a root or type a path,
 * then the action. For the chat or terminal that isn't in an agent's folder. With `machines`, a
 * Run on switch picks whose folders: the server's, or this computer's.
 */
export interface FolderMachine { key: string; label: string; title?: string; on?: QalatraInstance }

export default function FolderPicker({ action, on: given, machines, onMachineChange, onPick, onCancel }: {
  action: string
  /** The server whose folders to browse (default: the one the app is on). Ignored with `machines`. */
  on?: QalatraInstance
  /** Where it can run; the first is the default. */
  machines?: FolderMachine[]
  onMachineChange?: (on?: QalatraInstance) => void
  onPick: (path: string, on?: QalatraInstance) => void
  onCancel: () => void
}) {
  const [machineKey, setMachineKey] = useState<string | null>(machines?.[0]?.key ?? null)
  const machine = machines?.find(m => m.key === machineKey) ?? machines?.[0] ?? null
  const on = machine ? machine.on : given
  const [dir, setDir] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [entries, setEntries] = useState<DirectoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setDir(null); setEntries(null); setError(null)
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
      {machines && machines.length > 1 && (
        <div className="aw-run-on">
          <div className="aw-segmented" role="radiogroup" aria-label="Run on">
            {machines.map(m => (
              <button key={m.key} type="button" role="radio" aria-checked={m.key === machine?.key} title={m.title}
                className={m.key === machine?.key ? 'is-on' : ''} onClick={() => { setMachineKey(m.key); onMachineChange?.(m.on) }}>{m.label}</button>
            ))}
          </div>
        </div>
      )}
      <div className="aw-new-conv-row">
        <input className="aw-input aw-grow" value={typed} spellCheck={false} aria-label="Folder"
          onChange={e => setTyped(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && typed.trim()) setDir(typed.trim()) }} />
        <button type="button" className="aw-btn primary" disabled={!typed.trim()} onClick={() => onPick(typed.trim(), on)}>{action}</button>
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
              <button type="button" className="aw-btn ghost" onClick={() => onPick(e.path, on)}>{action}</button>
            </div>
          ))}
        </div>
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
    </div>
  )
}
