import { useState, useEffect, useCallback, useRef } from 'react'
import { fetchMeeting, finishMeeting, updateTask, api, type Meeting, type MeetingBlock } from '../api'
import type { Task } from '../types/task'
import { fmtTime, detectPlatform } from '../lib/constants'
import { useContexts } from '../lib/ContextsProvider'
import './MeetingView.css'

interface Props {
  taskId: string
  onBack: () => void
}

/**
 * A meeting as a run sheet (server/meeting-record.js has the layout): the goal, timed blocks with
 * the items to cover, then anything else, the transcript and the recording. Finish saves one record
 * on the meeting that an agent can read with get_meeting, and Copy prompt puts it on the clipboard.
 */
export default function MeetingView({ taskId, onBack }: Props) {
  const { getColor, getLabel } = useContexts()
  const [m, setM] = useState<Meeting | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [status, setStatus] = useState('')
  const [now, setNow] = useState(() => new Date())
  const opened = useRef(false)

  const load = useCallback(async () => {
    try { setM(await fetchMeeting(taskId)); setError(null) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }, [taskId])

  useEffect(() => { load() }, [load])
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30_000); return () => clearInterval(t) }, [])

  const flash = (text: string) => { setStatus(text); setTimeout(() => setStatus(s => s === text ? '' : s), 2500) }

  // Open the block that is on now (else the first not done) once, when the meeting first loads.
  useEffect(() => {
    if (!m || opened.current) return
    opened.current = true
    const current = m.blocks.find(b => isNow(m.meeting, b, now)) ?? m.blocks.find(b => b.status !== 'done')
    if (current) setOpen(new Set([current.id]))
  }, [m, now])

  if (error) return <div className="mt-loading">Could not load this meeting: {error} <button className="mt-btn" onClick={onBack}>Back</button></div>
  if (!m) return <div className="mt-loading">Loading…</div>

  const { meeting, blocks, followups } = m
  const color = getColor(meeting.context ?? '')
  const doneBlocks = blocks.filter(b => b.status === 'done').length
  const links = parseLinks(meeting)
  const callLink = links.find(l => /zoom\.us|meet\.google|teams\.microsoft|whereby|around\.co|webex/.test(l.url))
  const when = [meeting.due_date ? fmtDate(meeting.due_date) : null, meeting.event_time ? `${fmtTime(meeting.event_time)}${meeting.end_time ? `–${fmtTime(meeting.end_time)}` : ''}` : null].filter(Boolean).join(' · ')
  const totalMins = blocks.reduce((n, b) => n + (Number(b.time_estimate) || 0), 0)

  async function save(id: string, fields: Partial<Task>, quiet = false) {
    await updateTask(id, fields)
    if (!quiet) flash('Saved')
  }

  async function toggle(t: Task) {
    if (t.status === 'done') await api.uncomplete(t.id)
    else await api.complete(t.id)
    await load()
  }

  async function toggleBlock(b: MeetingBlock) {
    await toggle(b)
    if (b.status !== 'done') {
      const next = blocks[blocks.indexOf(b) + 1]
      setOpen(s => { const n = new Set(s); n.delete(b.id); if (next) n.add(next.id); return n })
    }
  }

  async function addBlock(title: string, mins: number) {
    const sub = await api.createSubtask(meeting.id, title) as Task
    if (mins) await updateTask(sub.id, { time_estimate: mins })
    await load()
    setOpen(s => new Set(s).add(sub.id))
  }

  async function addItem(block: MeetingBlock, title: string) {
    await api.createSubtask(block.id, title)
    await load()
  }

  async function addFollowup(title: string, due: string) {
    await api.createTask({
      title,
      context: meeting.context,
      project: meeting.project ?? undefined,
      tags: `meeting:${meeting.id}`,
      ...(due ? { due_date: due } : {}),
    } as Partial<Task> & { title: string })
    await load()
  }

  async function copyPrompt() {
    try {
      const fresh = await fetchMeeting(meeting.id)
      await navigator.clipboard.writeText(fresh.prompt)
      flash('Prompt copied')
    } catch { flash('Could not copy') }
  }

  async function finish() {
    const done = await finishMeeting(meeting.id)
    setM(done)
    try { await navigator.clipboard.writeText(done.prompt); flash('Saved on the meeting, prompt copied') }
    catch { flash('Saved on the meeting') }
  }

  return (
    <div className="mt-view">
      <header className="mt-top">
        <button className="mt-btn" onClick={onBack}>← Back</button>
        <div className="mt-head">
          <div className="mt-title">{meeting.title}</div>
          <div className="mt-when">
            {when}{totalMins ? ` · ${totalMins} min` : ''}
            {meeting.context && <span className="mt-ctx" style={{ color }}> · ● {getLabel(meeting.context)}</span>}
          </div>
        </div>
        <div className="mt-top-right">
          {status && <span className="mt-status">{status}</span>}
          {blocks.length > 0 && (
            <div className="mt-progress" title={`${doneBlocks} of ${blocks.length} blocks done`}>
              <div className="mt-progress-bar"><div style={{ width: `${Math.round(doneBlocks / blocks.length * 100)}%` }} /></div>
              {doneBlocks}/{blocks.length}
            </div>
          )}
          {callLink && <a className="mt-btn" href={callLink.url} target="_blank" rel="noreferrer">Join call</a>}
          <button className="mt-btn" onClick={copyPrompt} title="Copy the whole meeting as a prompt for an AI">Copy prompt</button>
          <button className="mt-btn mt-btn--pri" onClick={finish} title="Save the meeting's record on it, so an agent can read it with get_meeting">
            {meeting.outcome ? 'Update record' : 'Finish meeting'}
          </button>
        </div>
      </header>

      <div className="mt-body">
        <main className="mt-main">
          <Goal value={meeting.description ?? ''} onSave={v => save(meeting.id, { description: v })} />

          <div className="mt-rail">
            {blocks.map(b => {
              const live = isNow(meeting, b, now)
              const isOpen = open.has(b.id)
              const covered = b.items.filter(i => i.status === 'done').length
              return (
                <section key={b.id} className={`mt-blk${live ? ' is-now' : ''}${b.status === 'done' ? ' is-done' : ''}`}>
                  <div className="mt-time">
                    <div>{b.start ? fmtTime(b.start) : ''}</div>
                    {b.time_estimate ? <small>{b.time_estimate} min</small> : null}
                  </div>
                  <div className="mt-card">
                    <div className="mt-card-head">
                      <button className={`mt-chk${b.status === 'done' ? ' on' : ''}`} onClick={() => toggleBlock(b)} aria-label={b.status === 'done' ? 'Mark not done' : 'Mark done'}>
                        {b.status === 'done' ? '✓' : ''}
                      </button>
                      <button className="mt-card-title" onClick={() => setOpen(s => { const n = new Set(s); if (n.has(b.id)) n.delete(b.id); else n.add(b.id); return n })} aria-expanded={isOpen}>
                        {b.title}
                        {live && <span className="mt-now">Now</span>}
                      </button>
                      {b.items.length > 0 && <span className="mt-count">{covered}/{b.items.length} covered</span>}
                    </div>
                    {isOpen && (
                      <div className="mt-card-body">
                        {b.description && <div className="mt-plan">{b.description}</div>}
                        {b.items.map(it => {
                          const tags = itemTags(it)
                          return (
                            <div key={it.id} className={`mt-item${it.status === 'done' ? ' is-done' : ''}`}>
                              <div className="mt-item-head">
                                <button className={`mt-chk${it.status === 'done' ? ' on' : ''}`} onClick={() => toggle(it)} aria-label={it.status === 'done' ? 'Mark not covered' : 'Mark covered'}>
                                  {it.status === 'done' ? '✓' : ''}
                                </button>
                                <div className="mt-item-main">
                                  <div className="mt-item-title">
                                    {it.title}
                                    {tags.map(t => <span key={t} className={`mt-tag mt-tag--${tagKind(t)}`}>{t}</span>)}
                                  </div>
                                  {it.description && <div className="mt-item-answer">{it.description}</div>}
                                </div>
                              </div>
                              <AutoInput value={it.notes ?? ''} placeholder="Their reaction, or a new finding" onSave={v => save(it.id, { notes: v }, true)} />
                            </div>
                          )
                        })}
                        <AddLine placeholder="+ Add an item to cover" onAdd={t => addItem(b, t)} />
                        <AutoText className="mt-blk-notes" value={b.notes ?? ''} placeholder="Notes for this block" onSave={v => save(b.id, { notes: v }, true)} />
                      </div>
                    )}
                  </div>
                </section>
              )
            })}
            <AddBlock onAdd={addBlock} first={blocks.length === 0} />
          </div>

          <section className="mt-wrap">
            <h2>Wrap up</h2>
            <AutoText className="mt-field" label="Anything else" value={meeting.notes ?? ''} placeholder="Freehand notes: anything that didn't fit above" onSave={v => save(meeting.id, { notes: v })} rows={4} />
            <AutoText className="mt-field" label="Transcript" value={meeting.transcript ?? ''} placeholder="Paste the meeting transcript" onSave={v => save(meeting.id, { transcript: v })} rows={4} />
            <label className="mt-field">
              <span className="mt-label">Recording</span>
              <AutoInput value={meeting.recording_url ?? ''} placeholder="Link to the recording, if there is one" onSave={v => save(meeting.id, { recording_url: v || null })} />
            </label>
          </section>
        </main>

        <aside className="mt-side">
          <div>
            <h3>Follow-ups</h3>
            <div className="mt-follow-list">
              {followups.map(f => (
                <div key={f.id} className={`mt-follow${f.status === 'done' ? ' is-done' : ''}`}>
                  <span className="mt-follow-title">{f.title}</span>
                  {f.due_date && <span className="mt-follow-due">{fmtDate(f.due_date)}</span>}
                </div>
              ))}
              <AddFollowup onAdd={addFollowup} />
            </div>
          </div>

          {links.length > 0 && (
            <div>
              <h3>Links</h3>
              <div className="mt-links">
                {links.map((l, i) => (
                  <a key={i} className="mt-link" href={l.url} target="_blank" rel="noreferrer" title={l.url}>{l.label ?? detectPlatform(l.url).label}</a>
                ))}
              </div>
            </div>
          )}

          <div className="mt-finish-note">
            {meeting.outcome ? (
              <>
                <strong>Record saved</strong>
                <span>Point an agent at meeting <code>{meeting.id.slice(0, 8)}</code> (get_meeting), or press Copy prompt. Update record after more changes.</span>
              </>
            ) : (
              <>
                <strong>When you finish</strong>
                <span>Everything here (notes, what was covered and what wasn't, follow-ups, the transcript) is saved on the meeting as one record and copied as a prompt. An agent can read it with get_meeting.</span>
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}

function parseLinks(t: Task): { url: string; label?: string }[] {
  const out: { url: string; label?: string }[] = []
  if (t.source_url) out.push({ url: t.source_url })
  try {
    for (const l of JSON.parse(t.links || '[]') as unknown[]) out.push(typeof l === 'string' ? { url: l } : l as { url: string; label?: string })
  } catch { /* no links */ }
  return out.filter(l => l?.url)
}

function itemTags(t: Task): string[] {
  return String(t.tags ?? '').split(',').map(s => s.trim()).filter(s => s && !s.startsWith('meeting:'))
}

function tagKind(tag: string): string {
  const t = tag.toLowerCase()
  if (t.includes('bug')) return 'bug'
  if (t.includes('missing')) return 'missing'
  if (t.includes('spend') || t.includes('important')) return 'hot'
  return 'plain'
}

function localDay(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function isNow(meeting: Task, b: MeetingBlock, now: Date): boolean {
  if (!b.start || !b.time_estimate || meeting.due_date?.slice(0, 10) !== localDay(now)) return false
  const [h, mi] = b.start.split(':').map(Number)
  const start = h * 60 + mi
  const cur = now.getHours() * 60 + now.getMinutes()
  return cur >= start && cur < start + Number(b.time_estimate)
}

function fmtDate(d: string) {
  return new Date(d.slice(0, 10) + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

/** A textarea that saves when it loses focus (and only if it changed). */
function AutoText({ value, onSave, placeholder, label, className, rows = 2 }: { value: string; onSave: (v: string) => void; placeholder?: string; label?: string; className?: string; rows?: number }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  const field = (
    <textarea
      className="mt-text"
      value={v}
      placeholder={placeholder}
      rows={Math.max(rows, Math.min(16, v.split('\n').length + Math.floor(v.length / 90)))}
      onChange={e => setV(e.target.value)}
      onBlur={() => { if (v !== value) onSave(v) }}
    />
  )
  return label
    ? <label className={className}><span className="mt-label">{label}</span>{field}</label>
    : <div className={className}>{field}</div>
}

function AutoInput({ value, onSave, placeholder }: { value: string; onSave: (v: string) => void; placeholder?: string }) {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return (
    <input
      className="mt-input"
      value={v}
      placeholder={placeholder}
      onChange={e => setV(e.target.value)}
      onBlur={() => { if (v !== value) onSave(v.trim()) }}
      onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
    />
  )
}

function AddLine({ placeholder, onAdd }: { placeholder: string; onAdd: (title: string) => Promise<void> }) {
  const [v, setV] = useState('')
  return (
    <input
      className="mt-input mt-input--add"
      value={v}
      placeholder={placeholder}
      onChange={e => setV(e.target.value)}
      onKeyDown={async e => { if (e.key === 'Enter' && v.trim()) { const t = v.trim(); setV(''); await onAdd(t) } }}
    />
  )
}

function AddBlock({ onAdd, first }: { onAdd: (title: string, mins: number) => Promise<void>; first: boolean }) {
  const [title, setTitle] = useState('')
  const [mins, setMins] = useState('5')
  const submit = async () => { if (!title.trim()) return; const t = title.trim(); setTitle(''); await onAdd(t, Number(mins) || 0) }
  return (
    <div className="mt-add-blk">
      <input className="mt-input" value={title} placeholder={first ? 'Add the first block of the agenda' : '+ Add a block'} onChange={e => setTitle(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') submit() }} />
      <input className="mt-input mt-input--mins" value={mins} inputMode="numeric" aria-label="Minutes" onChange={e => setMins(e.target.value.replace(/\D/g, ''))} onKeyDown={e => { if (e.key === 'Enter') submit() }} />
      <span className="mt-dim">min</span>
    </div>
  )
}

function AddFollowup({ onAdd }: { onAdd: (title: string, due: string) => Promise<void> }) {
  const [title, setTitle] = useState('')
  const [due, setDue] = useState('')
  const submit = async () => { if (!title.trim()) return; const t = title.trim(); setTitle(''); const d = due; setDue(''); await onAdd(t, d) }
  return (
    <div className="mt-add-follow">
      <input className="mt-input" value={title} placeholder="+ Add a follow-up (becomes a task)" onChange={e => setTitle(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') submit() }} />
      {title && <input className="mt-input mt-input--date" type="date" value={due} onChange={e => setDue(e.target.value)} aria-label="Due date" />}
    </div>
  )
}

/** The goal: the first paragraph as the headline, later lines as a quiet list ("Label: text"). Click to edit. */
function Goal({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  const [head, ...rest] = value.split(/\n\s*\n/)
  const lines = rest.join('\n').split('\n').map(l => l.trim()).filter(Boolean)
  return (
    <div className="mt-goal">
      <span className="mt-label">The one thing to land</span>
      {editing || !value.trim() ? (
        <textarea
          className="mt-text mt-goal-edit"
          autoFocus={editing}
          value={v}
          placeholder="What has to come out of this meeting?"
          rows={Math.max(3, Math.min(14, v.split('\n').length + 1))}
          onChange={e => setV(e.target.value)}
          onBlur={() => { setEditing(false); if (v !== value) onSave(v) }}
        />
      ) : (
        <div className="mt-goal-view" onClick={() => setEditing(true)} title="Click to edit">
          <div className="mt-goal-head">{head}</div>
          {lines.length > 0 && (
            <ul className="mt-goal-list">
              {lines.map((l, i) => {
                const m = /^([^:]{1,60}):\s*(.*)$/.exec(l)
                return <li key={i}>{m ? <><strong>{m[1]}</strong> {m[2]}</> : l}</li>
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
