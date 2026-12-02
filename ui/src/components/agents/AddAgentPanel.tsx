import { useEffect, useState } from 'react'
import { addAgent, fetchSettings, listDirectory, type DirectoryEntry } from '../../api'

/**
 * Add agent: pick a folder inside the agents folder (browse it, or type a new one to create), name
 * it, and Qalatra writes its agent.config and rescans. A folder that already has an agent.config is
 * just picked up; its config is never overwritten.
 */
export default function AddAgentPanel({ onCancel, onAdded }: { onCancel: () => void; onAdded: (path: string) => void }) {
  const [root, setRoot] = useState<string | null>(null)
  const [dir, setDir] = useState<string | null>(null)
  const [entries, setEntries] = useState<DirectoryEntry[] | null>(null)
  const [folder, setFolder] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [coding, setCoding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetchSettings()
      .then(s => {
        const r = (s.agentsRoot || s.workspaceRoot || s.terminalCwd || '').trim()
        if (!r) { setError('Set an agents folder in Settings first: agents are found by scanning it.'); return }
        setRoot(r)
        setDir(r)
      })
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [])

  useEffect(() => {
    if (!dir) return
    let live = true
    setEntries(null)
    listDirectory(dir)
      .then(r => { if (live) { setEntries(r.entries.filter(e => e.type === 'directory' && !e.name.startsWith('.'))); if (r.path !== dir) setDir(r.path) } })
      .catch(e => { if (live) { setEntries([]); setError(e instanceof Error ? e.message : String(e)) } })
    return () => { live = false }
  }, [dir])

  const relDir = root && dir && dir.startsWith(root) ? dir.slice(root.length).replace(/^\/+/, '') : ''

  async function submit(create: boolean) {
    const target = folder.trim()
    if (!target) { setError('Pick or type a folder'); return }
    setBusy(true); setError(null)
    try {
      const added = await addAgent({ path: target, name: name.trim() || undefined, description: description.trim() || undefined, coding, create })
      onAdded(added.path)
    } catch (e) {
      // A typed folder that doesn't exist yet shows "Create the folder and add it" (see `missing`).
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const missing = error ? /No folder at/.test(error) : false

  return (
    <section className="aw-tile aw-add-agent" aria-label="Add agent">
      <div className="aw-section-head">
        <h2 className="aw-h2">Add an agent</h2>
        <button type="button" className="aw-btn ghost" onClick={onCancel}>Cancel</button>
      </div>
      <p className="aw-dim aw-small">
        An agent is a folder inside your agents folder{root ? ` (${root})` : ''}. Pick one below or type a new path; Qalatra gives it an agent.config and lists it.
      </p>

      {root && (
        <div className="aw-browser">
          <div className="aw-browser-path">
            <button type="button" className="aw-link aw-small" disabled={dir === root} onClick={() => setDir(root)}>agents</button>
            {relDir.split('/').filter(Boolean).map((part, i, all) => (
              <span key={i}> / <button type="button" className="aw-link aw-small" onClick={() => setDir(`${root}/${all.slice(0, i + 1).join('/')}`)}>{part}</button></span>
            ))}
          </div>
          <div className="aw-browser-list">
            {entries === null && <div className="aw-dim aw-small">Loading…</div>}
            {entries?.length === 0 && <div className="aw-dim aw-small">No folders here.</div>}
            {entries?.map(e => {
              const rel = `${relDir ? `${relDir}/` : ''}${e.name}`
              return (
                <div key={e.path} className={`aw-browser-row${folder === rel ? ' is-on' : ''}`}>
                  <button type="button" className="aw-browser-open" onClick={() => setDir(e.path)} title="Open folder">📁 {e.name}</button>
                  <button type="button" className="aw-btn ghost" onClick={() => { setFolder(rel); if (!name) setName(e.name) }}>Use this</button>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="aw-add-agent-fields">
        <label className="aw-field aw-field-wide">
          <span>Folder (inside the agents folder)</span>
          <input className="aw-input" value={folder} placeholder="e.g. pirateandfox/new-agent" spellCheck={false} onChange={e => setFolder(e.target.value)} />
        </label>
        <label className="aw-field">
          <span>Name</span>
          <input className="aw-input" value={name} placeholder="Defaults to the folder name" onChange={e => setName(e.target.value)} />
        </label>
        <label className="aw-field">
          <span>One-line description</span>
          <input className="aw-input" value={description} placeholder="What it's for" onChange={e => setDescription(e.target.value)} />
        </label>
        <label className="aw-check">
          <input type="checkbox" checked={coding} onChange={e => setCoding(e.target.checked)} /> Coding agent (listed under Coding, grouped by repo)
        </label>
      </div>

      {error && <div className="aw-error" role="alert">{error}</div>}
      <div className="aw-new-conv-row">
        <span className="aw-grow" />
        {missing && <button type="button" className="aw-btn soft" disabled={busy} onClick={() => void submit(true)}>Create the folder and add it</button>}
        <button type="button" className="aw-btn primary" disabled={busy || !folder.trim()} onClick={() => void submit(false)}>{busy ? 'Adding…' : 'Add agent'}</button>
      </div>
    </section>
  )
}
