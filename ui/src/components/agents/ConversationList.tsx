import { useRef, useState, type CSSProperties } from 'react'
import {
  clearClosedConversations, createConversation, fetchFolderSessions, pauseConversation, reopenConversation, setConversationHome,
  type Conversation, type ConversationMode, type ConversationRuntime, type DirectoryAgent, type FolderSession, type QalatraInstance,
} from '../../api'
import { profileLabel, runtimeLabel, useServerAgents } from './useServerRuntimes'
import { relativeTime, useConversations } from './useAgentWorkspace'
import ClaudeProfileSelect from './ClaudeProfileSelect'
import LocationBadge from './LocationBadge'

const CONVERSATION_STATE: Record<Conversation['state'], string> = {
  working: 'Working', needs_you: 'Waiting on you', live: 'Live', ended: 'Terminal ended', paused: 'Paused', closed: 'Closed',
}

export function ConversationBadge({ c }: { c: Conversation }) {
  const label = c.closing && c.state !== 'closed' ? 'Closing' : CONVERSATION_STATE[c.state]
  return (
    <span className={`aw-badge conv-${c.state}`}>
      {c.state === 'working' && <span className="aw-spin" aria-hidden="true" />}
      {c.state === 'live' && <span className="aw-live-dot" aria-hidden="true" />}
      {c.state === 'needs_you' && c.open_questions > 0 ? `${c.open_questions} for you` : label}
    </span>
  )
}

interface Props {
  agent: DirectoryAgent
  onOpen: (id: string) => void
}

/** The agent screen's main body: its conversations, a way to start one, and the closed ones. */
export default function ConversationList({ agent, onOpen }: Props) {
  const [showClosed, setShowClosed] = useState(false)
  const { open, closed, error, refresh } = useConversations(agent.path, showClosed)
  const [starting, setStarting] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id); setActionError(null)
    try { await fn(); refresh() } catch (e) { setActionError(e instanceof Error ? e.message : String(e)) } finally { setBusy(null) }
  }

  return (
    <section className="aw-conversations" style={{ '--hue': agent.hue } as CSSProperties}>
      <div className="aw-section-head">
        <h2 className="aw-h2">Conversations{open && open.length ? ` · ${open.length}` : ''}</h2>
        {!starting && !agent.missing && <button type="button" className="aw-btn primary" onClick={() => setStarting(true)}>New conversation</button>}
      </div>
      {agent.missing && (
        <div className="aw-error" role="alert">
          This agent's folder no longer exists ({agent.path}), so nothing can run here. Move it back, or point the Agents scan root in Settings → General at where your agents live now and rescan.
        </div>
      )}

      {starting && (
        <NewConversation
          agent={agent}
          onCancel={() => setStarting(false)}
          onStarted={id => { setStarting(false); refresh(); onOpen(id) }}
        />
      )}

      {error && <div className="aw-error" role="alert">Could not load conversations: {error}</div>}
      {actionError && <div className="aw-error" role="alert">{actionError}</div>}
      {open && open.length === 0 && !starting && (
        <div className="aw-empty aw-empty-left">
          No open conversations with {agent.name}. Start one for anything open-ended — it stays here, separate from Tasks, until you close it.
        </div>
      )}

      <div className="aw-conv-list">
        {(open ?? []).map(c => (
          <div key={c.id} className={`aw-conv-row${c.state === 'needs_you' ? ' is-attention' : ''}`}>
            <button type="button" className="aw-conv-main" onClick={() => onOpen(c.id)}>
              <span className="aw-conv-title">{c.title || 'New conversation'}</span>
              <span className="aw-conv-meta">
                <ConversationBadge c={c} />
                <span className="aw-chip">{c.mode === 'live' ? 'Live' : 'Turns'}</span>
                {c.claude_profile && <span className="aw-chip">Claude · {profileLabel(c.claude_profile)}</span>}
                <LocationBadge compact />
                {c.linked_task_title && <span className="aw-chip" title="Linked task">↳ {c.linked_task_title}</span>}
                {c.task_count > 0 && <span className="aw-chip" title="Tasks created in this conversation">☑ {c.open_task_count} open · {c.task_count}</span>}
                <span className="aw-dim aw-small">{relativeTime(c.last_activity_at)}</span>
              </span>
            </button>
            {(c.state === 'working' || c.state === 'live') && (
              <button type="button" className="aw-icon-btn" title="Pause: stop what's running. The next message resumes it."
                aria-label={`Pause ${c.title ?? 'conversation'}`} disabled={busy === c.id}
                onClick={() => void act(c.id, () => pauseConversation(c.id))}>❚❚</button>
            )}
          </div>
        ))}
      </div>

      <button type="button" className="aw-link aw-small" aria-expanded={showClosed} onClick={() => setShowClosed(s => !s)}>
        {showClosed ? '▾ Closed' : '▸ Closed'}
      </button>
      {showClosed && (
        <div className="aw-conv-list is-closed">
          {closed.length === 0 && <div className="aw-dim aw-small">Nothing closed.</div>}
          {closed.map(c => (
            <div key={c.id} className="aw-conv-row">
              <button type="button" className="aw-conv-main" onClick={() => onOpen(c.id)}>
                <span className="aw-conv-title">{c.title || 'Conversation'}</span>
                <span className="aw-conv-meta"><span className="aw-dim aw-small">Closed {relativeTime(c.closed_at)}</span></span>
              </button>
              <button type="button" className="aw-btn ghost" disabled={busy === c.id} onClick={() => void act(c.id, () => reopenConversation(c.id))}>Reopen</button>
            </div>
          ))}
          {closed.length > 0 && (
            <button type="button" className="aw-btn ghost danger aw-self-start" disabled={busy === 'clear'}
              onClick={() => void act('clear', () => clearClosedConversations(agent.path))}>
              Clear closed
            </button>
          )}
          {closed.length > 0 && <div className="aw-dim aw-small">Clearing only removes them from this list. Claude keeps the transcripts on disk.</div>}
        </div>
      )}
    </section>
  )
}

/**
 * Start (or continue) a conversation with an agent. `on` + `folder`: run it on another server, in
 * that server's folder for this agent (this computer's copy); the chat is then routed there.
 */
export function NewConversation({ agent, on, folder, localCommand, onCancel, onStarted }: {
  agent: DirectoryAgent
  on?: QalatraInstance
  folder?: string
  /** Set (null = none) for a chat in this computer's copy: the server's local command. */
  localCommand?: string | null
  onCancel: () => void
  onStarted: (id: string) => void
}) {
  const agentPath = folder ?? agent.path
  const opened = (id: string) => { if (on) setConversationHome(id, on); onStarted(id) }
  const [message, setMessage] = useState('')
  const [wanted, setRuntime] = useState<ConversationRuntime>(() => {
    const v = localStorage.getItem('qalatra.conversation.runtime')
    return v === 'codex' || v === 'opencode' ? v : 'claude'
  })
  // Only what this server's machine can run. One that is installed but not signed in shows greyed
  // out with the reason; a remembered pick falls back to the first one that works here.
  const offered = (useServerAgents(on) ?? []).filter(a => a.chat)
  const usable = offered.filter(a => a.available)
  const runtime: ConversationRuntime = ((usable.find(a => a.id === wanted) ?? usable[0])?.id as ConversationRuntime | undefined) ?? 'claude'
  const cli = runtimeLabel(runtime)
  const [profile, setProfile] = useState<string | null>(null)
  const claudeProfile = runtime === 'claude' ? profile : null
  const sessionRequest = useRef(0)
  const models = offered.find(a => a.id === 'opencode')?.models ?? []
  const [wantedModel, setModel] = useState<string>(() => localStorage.getItem('qalatra.conversation.opencodeModel') ?? '')
  const model = runtime === 'opencode' ? (models.includes(wantedModel) ? wantedModel : models[0] ?? null) : null
  // OpenCode chats run one turn per message; there is no Live terminal chat for it yet.
  const liveOffered = offered.find(a => a.id === runtime)?.live !== false
  const [wantedMode, setMode] = useState<ConversationMode>(() => (localStorage.getItem('qalatra.conversation.mode') === 'live' ? 'live' : 'turns'))
  const mode: ConversationMode = liveOffered ? wantedMode : 'turns'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sessions, setSessions] = useState<FolderSession[] | null>(null)
  const [loadingSessions, setLoadingSessions] = useState(false)

  function resetSessions() {
    sessionRequest.current++
    setSessions(null)
    setLoadingSessions(false)
    setError(null)
  }

  function pickRuntime(r: ConversationRuntime) {
    setRuntime(r)
    resetSessions()
    try { localStorage.setItem('qalatra.conversation.runtime', r) } catch { /* non-fatal */ }
  }

  function pickMode(m: ConversationMode) {
    setMode(m)
    try { localStorage.setItem('qalatra.conversation.mode', m) } catch { /* non-fatal */ }
  }

  async function start(sessionId?: string, title?: string | null) {
    setBusy(true); setError(null)
    try {
      const c = await createConversation({
        agentPath, mode, runtime, model, claudeProfile, sessionId: sessionId ?? null,
        title: sessionId ? title ?? null : null,
        message: sessionId ? null : (message.trim() || null),
        ...(localCommand !== undefined ? { localCopy: true, localCommand } : {}),
      }, on)
      opened(c.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function loadSessions() {
    setLoadingSessions(true); setError(null)
    const request = ++sessionRequest.current
    try {
      const results = await fetchFolderSessions(agentPath, on, runtime, claudeProfile)
      if (request === sessionRequest.current) setSessions(results)
    } catch (e) {
      if (request === sessionRequest.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (request === sessionRequest.current) setLoadingSessions(false)
    }
  }

  return (
    <div className="aw-tile aw-new-conv">
      <textarea
        className="aw-input"
        rows={3}
        autoFocus
        placeholder={`What do you want to talk to ${agent.name} about? (optional — you can also start empty)`}
        aria-label="First message"
        value={message}
        onChange={e => setMessage(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start() }}
      />
      <div className="aw-new-conv-row">
        {offered.length > 1 && (
          <div className="aw-segmented" role="radiogroup" aria-label="Agent">
            {offered.map(a => (
              <button key={a.id} type="button" role="radio" aria-checked={runtime === a.id} disabled={!a.available}
                className={runtime === a.id ? 'is-on' : ''} onClick={() => pickRuntime(a.id as ConversationRuntime)}
                title={a.available ? `Chat with ${a.name} in this folder` : a.reason ?? `${a.name} can't run on this server`}>{a.name}</button>
            ))}
          </div>
        )}
        {runtime === 'claude' && (
          <ClaudeProfileSelect profiles={offered.find(a => a.id === 'claude')?.profiles} value={profile} disabled={busy}
            onChange={p => { setProfile(p); resetSessions() }} />
        )}
        {runtime === 'opencode' && models.length > 0 && (
          <select className="aw-input aw-model-select" aria-label="Model" value={model ?? ''}
            onChange={e => { setModel(e.target.value); try { localStorage.setItem('qalatra.conversation.opencodeModel', e.target.value) } catch { /* non-fatal */ } }}>
            {models.map(m => <option key={m} value={m}>{m}</option>)}
          </select>
        )}
        {liveOffered && (
          <div className="aw-segmented" role="radiogroup" aria-label="Mode">
            <button type="button" role="radio" aria-checked={mode === 'turns'} className={mode === 'turns' ? 'is-on' : ''} onClick={() => pickMode('turns')}
              title="Each message runs one turn, then nothing stays running. Good for slow conversations you check now and then.">Turns</button>
            <button type="button" role="radio" aria-checked={mode === 'live'} className={mode === 'live' ? 'is-on' : ''} onClick={() => pickMode('live')}
              title={`${cli} keeps running, like a terminal. Messages go straight in, even mid-loop.`}>Live</button>
          </div>
        )}
        <span className="aw-dim aw-small aw-grow">
          {mode === 'turns' ? 'One turn per message; nothing left running.' : `Keeps ${cli} running like a terminal.`}
        </span>
        <button type="button" className="aw-btn ghost" onClick={onCancel}>Cancel</button>
        <button type="button" className="aw-btn primary" disabled={busy} onClick={() => void start()}>{busy ? 'Starting…' : 'Start'}</button>
      </div>
      {error && <div className="aw-error" role="alert">{error}</div>}
      {runtime !== 'opencode' && <div className="aw-new-conv-continue">
        {sessions === null
          ? <button type="button" className="aw-link aw-small" disabled={loadingSessions} onClick={() => void loadSessions()}>
              {loadingSessions ? 'Looking for sessions…' : 'Or continue a session you started in a terminal…'}
            </button>
          : sessions.length === 0
            ? <div className="aw-dim aw-small">No {cli} sessions found for this folder.</div>
            : (
              <div className="aw-session-list">
                <div className="aw-dim aw-small">{cli} sessions started in {folder ?? agent.relative_path ?? agent.path}:</div>
                {sessions.map(s => (
                  <div key={s.session_id} className="aw-session-row">
                    <span className="aw-session-title">{s.title || s.session_id}</span>
                    <span className="aw-dim aw-small">{runtime === 'claude' && s.account && `${s.account} · `}{relativeTime(s.last_activity_at)} · {formatSize(s.size)}</span>
                    {s.conversation_id
                      ? <button type="button" className="aw-btn ghost" onClick={() => opened(s.conversation_id!)}>Open</button>
                      : <button type="button" className="aw-btn soft" disabled={busy} onClick={() => void start(s.session_id, s.title)}>Continue here</button>}
                  </div>
                ))}
                <div className="aw-dim aw-small">Close that terminal first: two {cli} processes on one session will talk over each other.</div>
              </div>
            )}
      </div>}
    </div>
  )
}

function formatSize(bytes: number): string {
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
