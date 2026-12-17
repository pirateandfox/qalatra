import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  LOCAL_INSTANCE_ID, canRunLocally, createTerminalSession, fetchConversations, getActiveInstance, getInstances, listTerminalSessions,
  localServerInstance, setConversationHome,
  type Conversation, type DirectoryAgent, type QalatraInstance, type TerminalSession,
} from '../../api'
import AgentAvatar from './AgentAvatar'
import AgentsView from './AgentsView'
import ConversationView from './ConversationView'
import FolderPicker, { type FolderMachine } from './FolderPicker'
import { laptopItems, laptopTerminalKey, rememberLaptopItem } from './laptopItems'
import TerminalSessionPane from './TerminalSessionPane'
import { ConversationBadge, NewConversation } from './ConversationList'
import LocationBadge from './LocationBadge'
import { activeBackendKey } from '../../lib/nav'
import { relativeTime, useAgentDirectory, useLiveReload } from './useAgentWorkspace'
import ClaudeProfileSelect from './ClaudeProfileSelect'
import { profileLabel, runtimeLabel, useServerAgents } from './useServerRuntimes'
import { useLocalCopiesState, type LocalCopies } from './useLocalCopies'
import './AgentWorkspace.css'

// The open chat is remembered per server: conversation ids belong to one server, and a chat
// remembered from another one would open here as "not found".
export const chatsSelectedKey = (backend: string = activeBackendKey()) => `qalatra.chats.selected:${backend}`
const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string | null) => {
  try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch { /* non-fatal */ }
}

interface Props {
  /** Open a task; `on` and the chat are set when the task is on another server. */
  onSelectTask?: (taskId: string, on?: QalatraInstance, conversationId?: string) => void
  onOpenQuestions?: () => void
  /** Arrive on a conversation (opens it here) or an agent (opens it under All agents). */
  focus?: { agentPath: string; conversationId?: string | null } | null
  onFocusHandled?: () => void
}

/**
 * The Agents screen's default view: open chats on the left, the selected one on the right, like
 * any chat app. "New chat" picks an agent; "All agents" leads to the agent directory.
 */
export default function ChatsView({ onSelectTask, onOpenQuestions, focus = null, onFocusHandled }: Props) {
  const { directory } = useAgentDirectory()
  const [open, setOpen] = useState<Conversation[] | null>(null)
  const [closed, setClosed] = useState<Conversation[]>([])
  const [showClosed, setShowClosed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelectedState] = useState<string | null>(() => stored(chatsSelectedKey()))
  // True while `selected` is the chat remembered from last time, not one picked in this visit.
  const restored = useRef(selected !== null)
  const [picking, setPicking] = useState(false)
  const [filter, setFilter] = useState('')
  // The directory (All agents), optionally opened on one agent.
  const [directoryFocus, setDirectoryFocus] = useState<{ agentPath: string } | null>(null)
  const [showDirectory, setShowDirectory] = useState(false)
  // Chats on this computer's copies of this server's agents (Settings → Instances → Local copy).
  const { copies, ready: copiesReady } = useLocalCopiesState(directory?.agents ?? null)
  const [laptopOpen, setLaptopOpen] = useState<Conversation[]>([])
  const [laptopClosed, setLaptopClosed] = useState<Conversation[]>([])
  const [laptopError, setLaptopError] = useState<string | null>(null)
  // The copies the laptop list was last loaded for: it counts as loaded only for the current ones.
  const [laptopLoadedFor, setLaptopLoadedFor] = useState<LocalCopies | null | undefined>(undefined)
  // Plain terminals (tmux shells) on this server, listed under the chats. A chat's own Live
  // terminal belongs to the chat and is left out.
  const [terminals, setTerminals] = useState<TerminalSession[]>([])
  const [terminalsLoaded, setTerminalsLoaded] = useState(false)
  // This computer's own server, when the app is on another one: chats and terminals started here
  // in another folder (New chat → Run on: This computer) run on it and are listed with these.
  const [localHere, setLocalHere] = useState<QalatraInstance | null>(null)
  const [localResolved, setLocalResolved] = useState(false)
  useEffect(() => {
    if (activeBackendKey() === LOCAL_INSTANCE_ID || !canRunLocally()) { setLocalResolved(true); return }
    localServerInstance().then(setLocalHere).catch(() => { /* no server here */ }).finally(() => setLocalResolved(true))
  }, [])
  const [laptopTerminals, setLaptopTerminals] = useState<TerminalSession[]>([])
  const [laptopReady, setLaptopReady] = useState(false)

  const refresh = useLiveReload(async () => {
    const loadLaptop = async () => {
      const on = copies?.instance ?? localHere
      const started = laptopItems(activeBackendKey())
      if (!on || (!copies && started.size === 0)) {
        setLaptopOpen([]); setLaptopClosed([]); setLaptopTerminals([]); setLaptopLoadedFor(copies ?? null)
        if (localResolved) setLaptopReady(true)
        return
      }
      try {
        const mine = (list: Conversation[]) => list.filter(c => !!copies?.byLocal.has(c.agent_path) || started.has(c.id))
        const [o, c, t] = await Promise.all([
          fetchConversations({ status: 'open' }, on).then(mine),
          showClosed ? fetchConversations({ status: 'closed' }, on).then(mine) : Promise.resolve([] as Conversation[]),
          listTerminalSessions(on).then(r => r.sessions.filter(x => started.has(laptopTerminalKey(x.id)))).catch(() => [] as TerminalSession[]),
        ])
        for (const conv of [...o, ...c]) setConversationHome(conv.id, on)
        setLaptopOpen(o); setLaptopClosed(c); setLaptopTerminals(t); setLaptopError(null)
      } catch (e) {
        setLaptopError(e instanceof Error ? e.message : String(e))
      } finally {
        setLaptopLoadedFor(copies ?? null)
        setLaptopReady(true)
      }
    }
    const loadHere = async () => {
      try {
        const [o, c] = await Promise.all([
          fetchConversations({ status: 'open' }),
          showClosed ? fetchConversations({ status: 'closed' }) : Promise.resolve([] as Conversation[]),
        ])
        setOpen(o); setClosed(c); setError(null)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    }
    const loadTerminals = async () => {
      try { setTerminals((await listTerminalSessions()).sessions) } catch { /* no tmux here: no terminals */ } finally { setTerminalsLoaded(true) }
    }
    await Promise.all([loadHere(), loadLaptop(), loadTerminals()])
  }, 10_000)
  useEffect(() => { refresh() }, [showClosed, copies, localHere, localResolved, refresh])

  function select(id: string | null) {
    restored.current = false
    setSelectedState(id)
    store(chatsSelectedKey(), id)
    if (id) setPicking(false)
  }

  useEffect(() => {
    if (!focus) return
    if (focus.conversationId) {
      setShowDirectory(false)
      select(focus.conversationId)
    } else {
      setDirectoryFocus({ agentPath: focus.agentPath })
      setShowDirectory(true)
    }
    onFocusHandled?.()
  }, [focus, onFocusHandled])

  const agents = useMemo(() => new Map((directory?.agents ?? []).map(a => [a.path, a])), [directory])
  // A laptop chat's agent_path is the folder here; it is shown as the server's agent.
  const laptopIds = useMemo(() => new Set([...laptopOpen, ...laptopClosed].map(c => c.id)), [laptopOpen, laptopClosed])
  const agentFor = (path: string) => {
    const remote = copies?.byLocal.get(path)
    return agents.get(remote ?? path) ?? fallbackAgent(path)
  }

  const chatTerminalIds = useMemo(() => new Set([...(open ?? []), ...closed].map(c => c.live_terminal_id).filter(Boolean)), [open, closed])
  const plainTerminals = useMemo(() => terminals.filter(t => !chatTerminalIds.has(t.id) && !t.title.startsWith('💬')), [terminals, chatTerminalIds])
  // A laptop terminal is selected as term:laptop:<id> (terminal ids are per server).
  const LAPTOP_TERMINAL = `${TERMINAL_PREFIX}laptop:`
  const selectedLaptopTerminal = selected?.startsWith(LAPTOP_TERMINAL) ? laptopTerminals.find(t => t.id === selected.slice(LAPTOP_TERMINAL.length)) ?? null : null
  const selectedTerminal = selectedLaptopTerminal
    ?? (selected?.startsWith(TERMINAL_PREFIX) ? plainTerminals.find(t => t.id === selected.slice(TERMINAL_PREFIX.length)) ?? null : null)
  const terminalOn = selectedLaptopTerminal ? copies?.instance ?? localHere ?? undefined : undefined

  async function openTerminal(cwd: string, title: string, agentPath: string | null, on?: QalatraInstance, start?: TerminalStart, claudeProfile?: string | null) {
    const session = await createTerminalSession({ cwd, title, agentPath, ...(start && start !== 'shell' ? { start } : {}), ...(claudeProfile ? { claude_profile: claudeProfile } : {}) }, on)
    if (on) {
      rememberLaptopItem(laptopTerminalKey(session.id))
      setLaptopTerminals(list => [session, ...list.filter(t => t.id !== session.id)])
      select(LAPTOP_TERMINAL + session.id)
    } else {
      setTerminals(list => [session, ...list.filter(t => t.id !== session.id)])
      select(TERMINAL_PREFIX + session.id)
    }
    refresh()
  }

  const allOpen = useMemo(() => (open ? [...open, ...laptopOpen] : null), [open, laptopOpen])
  const allClosed = useMemo(() => [...closed, ...laptopClosed].sort((a, b) => (b.closed_at ?? '').localeCompare(a.closed_at ?? '')), [closed, laptopClosed])
  const sorted = useMemo(() => sortChats(allOpen ?? []), [allOpen])
  const q = filter.trim().toLowerCase()
  const matches = (c: Conversation) => !q
    || (c.title ?? '').toLowerCase().includes(q)
    || agentFor(c.agent_path).name.toLowerCase().includes(q)
  const shownOpen = sorted.filter(matches)
  const shownClosed = allClosed.filter(matches)

  // A remembered chat that no longer exists (cleared, other server) is dropped once the list loads.
  const current = selected ? [...(allOpen ?? []), ...allClosed].find(c => c.id === selected) ?? null : null
  const selectedAgentPath = current?.agent_path ?? null
  // Wait for both lists before opening a remembered chat: a laptop chat's calls must go to this
  // computer's server, which is only known once its list has loaded.
  const listsLoaded = open !== null && copiesReady && laptopReady && (!copies || laptopLoadedFor === copies)
  // A remembered chat that isn't in the lists (deleted, or closed with Closed folded away) is
  // dropped rather than opened as an error. One picked in this visit (from Questions, say) opens.
  const isTerminal = !!selected?.startsWith(TERMINAL_PREFIX)
  useEffect(() => {
    if (restored.current && listsLoaded && selected && !isTerminal && !current && !error && !laptopError) select(null)
    if (restored.current && terminalsLoaded && laptopReady && isTerminal && !selectedTerminal) select(null)
  }, [listsLoaded, terminalsLoaded, laptopReady, selected, isTerminal, selectedTerminal, current, error, laptopError])

  if (showDirectory) {
    return (
      <div className="aw-chats-directory">
      <AgentsView
        onSelectTask={onSelectTask}
        onOpenQuestions={onOpenQuestions}
        focus={directoryFocus}
        onFocusHandled={() => setDirectoryFocus(null)}
        onBackToChats={() => { setShowDirectory(false); refresh() }}
        onOpenConversation={id => { setShowDirectory(false); select(id); refresh() }}
      />
      </div>
    )
  }

  const rightPane = picking || !selected
    ? (
      <NewChatPicker
        agents={directory?.agents ?? null}
        hasChats={(allOpen?.length ?? 0) > 0}
        copies={copies}
        onCancel={selected ? () => setPicking(false) : undefined}
        onStarted={id => { select(id); refresh() }}
        onOpenTerminal={openTerminal}
        onAllAgents={() => setShowDirectory(true)}
      />
    )
    : isTerminal
      ? selectedTerminal
        ? <TerminalSessionPane key={selectedTerminal.id} session={selectedTerminal} on={terminalOn} onBack={() => select(null)}
            onEnded={() => { select(null); refresh() }} onRenamed={refresh} />
        : <div className="aw-page"><div className="aw-empty">{terminalsLoaded ? 'This terminal is gone.' : 'Loading…'}</div></div>
    : !current && (!listsLoaded || restored.current)
      ? <div className="aw-page"><div className="aw-empty">Loading…</div></div>
      : (
      <ConversationView
        key={selected}
        conversationId={selected}
        agent={agentFor(selectedAgentPath ?? '')}
        backLabel="Chats"
        onBack={() => select(null)}
        onOpenAgent={path => { setDirectoryFocus({ agentPath: path }); setShowDirectory(true) }}
        onSelectTask={onSelectTask}
      />
    )

  return (
    <div className="aw-chats-wrap">
    <div className={`aw-chats${selected || picking ? ' has-selection' : ''}`}>
      <aside className="aw-chats-list" aria-label="Chats">
        <div className="aw-chats-head">
          <h1 className="aw-chats-title">Chats</h1>
          <LocationBadge compact />
          <button type="button" className="aw-btn primary aw-chats-new" onClick={() => { setPicking(true) }}>＋ New chat</button>
        </div>
        {(allOpen?.length ?? 0) > 6 && (
          <input className="aw-input aw-chats-filter" type="search" placeholder="Filter chats" aria-label="Filter chats"
            value={filter} onChange={e => setFilter(e.target.value)} />
        )}
        <div className="aw-chats-scroll">
          {error && <div className="aw-error" role="alert">Could not load chats: {error}</div>}
          {laptopError && <div className="aw-error" role="alert">Could not load chats on this computer: {laptopError}</div>}
          {!open && !error && <div className="aw-dim aw-small aw-chats-note">Loading…</div>}
          {allOpen && allOpen.length === 0 && (
            <div className="aw-dim aw-small aw-chats-note">No open chats. Start one with New chat.</div>
          )}
          {shownOpen.map(c => (
            <ChatRow key={c.id} c={c} agent={agentFor(c.agent_path)} laptop={laptopIds.has(c.id)} on={c.id === selected && !picking} onPick={() => select(c.id)} />
          ))}
          {plainTerminals.length + laptopTerminals.length > 0 && (
            <>
              <div className="aw-dim aw-small aw-chats-group">Terminals</div>
              {plainTerminals.map(t => (
                <TerminalRow key={t.id} t={t} on={selected === TERMINAL_PREFIX + t.id && !picking} agent={t.agentPath ? agents.get(t.agentPath) ?? null : null}
                  onPick={() => select(TERMINAL_PREFIX + t.id)} />
              ))}
              {laptopTerminals.map(t => (
                <TerminalRow key={`laptop:${t.id}`} t={t} laptop on={selected === LAPTOP_TERMINAL + t.id && !picking} agent={null}
                  onPick={() => select(LAPTOP_TERMINAL + t.id)} />
              ))}
            </>
          )}
          <button type="button" className="aw-link aw-small aw-chats-closed-toggle" aria-expanded={showClosed} onClick={() => setShowClosed(s => !s)}>
            {showClosed ? '▾ Closed' : '▸ Closed'}
          </button>
          {showClosed && shownClosed.length === 0 && <div className="aw-dim aw-small aw-chats-note">Nothing closed.</div>}
          {showClosed && shownClosed.slice(0, 50).map(c => (
            <ChatRow key={c.id} c={c} agent={agentFor(c.agent_path)} laptop={laptopIds.has(c.id)} on={c.id === selected && !picking} onPick={() => select(c.id)} />
          ))}
        </div>
        <button type="button" className="aw-chats-foot" onClick={() => setShowDirectory(true)}>
          <span>All agents</span>
          <span className="aw-dim aw-small">Manage, add and edit agents ›</span>
        </button>
      </aside>
      <section className="aw-chats-pane">{rightPane}</section>
    </div>
    </div>
  )
}

export const TERMINAL_PREFIX = 'term:'

/** A plain terminal in the chats list. */
export function TerminalRow({ t, agent, server, laptop = false, on, onPick }: {
  t: TerminalSession; agent: DirectoryAgent | null; server?: QalatraInstance; laptop?: boolean; on: boolean; onPick: () => void
}) {
  const folder = t.cwd.split('/').filter(Boolean).pop() ?? t.cwd
  return (
    <button type="button" className={`aw-chat-item aw-term-item${on ? ' is-on' : ''}`} aria-current={on ? 'true' : undefined} onClick={onPick} title={t.cwd}>
      <span className="aw-term-icon" aria-hidden="true">⌨</span>
      <span className="aw-chat-item-main">
        <span className="aw-chat-item-top">
          <span className="aw-chat-item-title">{t.title}</span>
          <span className="aw-dim aw-small aw-chat-item-when">{relativeTime(t.lastActivityAt)}</span>
        </span>
        <span className="aw-chat-item-sub">
          <span className="aw-dim aw-small aw-chat-item-agent">{agent?.name ?? folder}</span>
          {laptop && <LocationBadge compact laptop />}
          {server && <span className="aw-chat-item-server">{server.id === 'local-server' ? '💻 Laptop' : `☁ ${server.name}`}</span>}
          {t.status !== 'running' && <span className="aw-badge">Ended</span>}
        </span>
      </span>
    </button>
  )
}

/** One chat in a list. `server` names the server it runs on (All chats), shown under the title. */
export function ChatRow({ c, agent, laptop = false, server, on, onPick }: {
  c: Conversation; agent: DirectoryAgent; laptop?: boolean; server?: QalatraInstance; on: boolean; onPick: () => void
}) {
  return (
    <button type="button" className={`aw-chat-item${on ? ' is-on' : ''}${c.state === 'needs_you' ? ' is-attention' : ''}`}
      style={{ '--hue': agent.hue } as CSSProperties} aria-current={on ? 'true' : undefined} onClick={onPick}>
      <AgentAvatar initials={agent.initials} hue={agent.hue} image={agent.avatar} size={34} tilt={false} />
      <span className="aw-chat-item-main">
        <span className="aw-chat-item-top">
          <span className="aw-chat-item-title">{c.title || 'New conversation'}</span>
          <span className="aw-dim aw-small aw-chat-item-when">{relativeTime(c.status === 'closed' ? c.closed_at : c.last_activity_at)}</span>
        </span>
        <span className="aw-chat-item-sub">
          <span className="aw-dim aw-small aw-chat-item-agent">{agent.name}</span>
          {c.claude_profile && <span className="aw-chat-item-server">Claude · {profileLabel(c.claude_profile)}</span>}
          {c.runtime && c.runtime !== 'claude' && <span className="aw-chat-item-server" title={`This chat runs ${runtimeLabel(c.runtime)}`}>{runtimeLabel(c.runtime)}</span>}
          {laptop && <LocationBadge compact laptop />}
          {server && <span className="aw-chat-item-server">{server.id === 'local-server' ? '💻 Laptop' : `☁ ${server.name}`}</span>}
          {c.state !== 'paused' && c.state !== 'closed' && <ConversationBadge c={c} />}
        </span>
      </span>
    </button>
  )
}

/** Right pane when starting a chat: pick an agent, then the usual new-conversation form. */
const RUN_ON_KEY = 'qalatra.chats.runOn'
const TERMINAL_START_KEY = 'qalatra.chats.terminalStart'
/** What a terminal opened from New chat runs. */
/** 'shell', or the id of an agent the server offers ('claude', 'codex', 'opencode', 'custom:<n>'). */
export type TerminalStart = string

export function NewChatPicker({ agents, hasChats, copies, server, onCancel, onStarted, onOpenTerminal, onAllAgents, children }: {
  agents: DirectoryAgent[] | null
  hasChats: boolean
  copies: LocalCopies | null
  /** The server to start the chat on, when it is not the one the app is on (All chats). */
  server?: QalatraInstance
  onCancel?: () => void
  onStarted: (id: string) => void
  /** Offer "Terminal" too: a plain shell in an agent's folder (one click) or any folder; `on` is where (default: the server). */
  onOpenTerminal?: (cwd: string, title: string, agentPath: string | null, on?: QalatraInstance, start?: TerminalStart, claudeProfile?: string | null) => Promise<void>
  onAllAgents?: () => void
  /** Shown above the agent list (All chats: which server to start on). */
  children?: ReactNode
}) {
  const [query, setQuery] = useState('')
  const [agent, setAgent] = useState<DirectoryAgent | null>(null)
  // Chat is the default every time; Terminal and another folder are the rarer paths.
  const [kind, setKind] = useState<'chat' | 'terminal'>('chat')
  const [pickingFolder, setPickingFolder] = useState(false)
  // What a new terminal runs: a plain shell, or Claude/Codex with the folder's own command.
  const [wantedStart, setStartState] = useState<TerminalStart>(() => stored(TERMINAL_START_KEY) || 'shell')
  // Agents are offered only where the server's machine can run them; one that isn't signed in
  // shows greyed out with the reason. Commands added in the server's settings are listed too.
  const [folderServer, setFolderServer] = useState<QalatraInstance | undefined>()
  const [terminalProfile, setTerminalProfile] = useState<string | null>(null)
  const terminalServer = pickingFolder && kind === 'terminal' ? folderServer ?? server : server
  const runtimes = useServerAgents(terminalServer)
  const startAgents = (runtimes ?? []).filter(a => a.terminal)
  const start: TerminalStart = startAgents.some(a => a.id === wantedStart && a.available) ? wantedStart : 'shell'
  const startName = startAgents.find(a => a.id === start)?.name ?? 'Shell'
  const setStart = (v: TerminalStart) => { setStartState(v); store(TERMINAL_START_KEY, v === 'shell' ? null : v) }
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  // Another folder can be on the server or on this computer (its own Qalatra Server).
  const startedFrom = server?.id ?? activeBackendKey()
  const [local, setLocal] = useState<QalatraInstance | null>(null)
  useEffect(() => {
    if (startedFrom === LOCAL_INSTANCE_ID || !canRunLocally()) return
    let live = true
    localServerInstance().then(l => { if (live) setLocal(l) }).catch(() => { /* no server here */ })
    return () => { live = false }
  }, [startedFrom])
  const serverEntry = getInstances().find(i => i.id === startedFrom) ?? server ?? getActiveInstance()
  const machines = useMemo<FolderMachine[] | undefined>(() => (local ? [
    { key: 'server', label: `☁ ${serverEntry?.name ?? 'Server'}`, on: server },
    { key: 'local', label: '💻 This computer', title: 'Runs on this computer while Qalatra is open', on: local },
  ] : undefined), [local, server, serverEntry?.name])
  // Where the folder picked under "another folder" is: undefined is the server.
  const [pickedOn, setPickedOn] = useState<QalatraInstance | undefined>(undefined)
  const pickedLocal = !!pickedOn && pickedOn === local
  const startedHere = (id: string) => { if (pickedLocal) rememberLaptopItem(id, startedFrom); onStarted(id) }
  async function terminalIn(cwd: string, title: string, agentPath: string | null, on?: QalatraInstance) {
    if (!onOpenTerminal || opening) return
    setOpening(true); setOpenError(null)
    try { await onOpenTerminal(cwd, title, agentPath, on, start, start === 'claude' ? terminalProfile : null) } catch (e) { setOpenError(e instanceof Error ? e.message : String(e)) } finally { setOpening(false) }
  }
  const choose = (a: DirectoryAgent) => { setPickedOn(undefined); if (kind === 'terminal') void terminalIn(a.path, a.name, a.path); else setAgent(a) }
  const folderName = (p: string) => p.split('/').filter(Boolean).pop() ?? p
  const [runOn, setRunOnState] = useState<'server' | 'laptop'>(() => (stored(RUN_ON_KEY) === 'laptop' ? 'laptop' : 'server'))
  const setRunOn = (v: 'server' | 'laptop') => { setRunOnState(v); store(RUN_ON_KEY, v === 'laptop' ? v : null) }
  const time = (a: DirectoryAgent) => (a.last_activity ? Date.parse(a.last_activity.replace(' ', 'T') + (/[Z+]/.test(a.last_activity) ? '' : 'Z')) || 0 : 0)
  const list = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (agents ?? [])
      .filter(a => !a.hidden && !a.missing)
      .filter(a => !q || a.name.toLowerCase().includes(q) || (a.blurb ?? '').toLowerCase().includes(q)
        || (a.project ?? '').toLowerCase().includes(q) || (a.relative_path ?? '').toLowerCase().includes(q))
      .sort((a, b) => (a.favorite !== b.favorite ? (a.favorite ? -1 : 1) : time(b) - time(a) || a.name.localeCompare(b.name)))
  }, [agents, query])

  if (agent) {
    const localFolder = copies?.byRemote.get(agent.path) ?? null
    const onLaptop = !!localFolder && runOn === 'laptop'
    const serverName = server?.name ?? getActiveInstance()?.name ?? 'Server'
    return (
      <div className="aw-page aw-picker" style={{ '--hue': agent.hue } as CSSProperties}>
        <button type="button" className="aw-back" onClick={() => setAgent(null)}>‹ Pick another agent</button>
        {pickedLocal && <div className="aw-dim aw-small">💻 On this computer, in {agent.path}. Runs while Qalatra is open here.</div>}
        <div className="aw-picker-agent">
          <AgentAvatar initials={agent.initials} hue={agent.hue} image={agent.avatar} size={48} tilt={false} />
          <div>
            <h2 className="aw-h2">New chat with {agent.name}</h2>
            {agent.blurb && <div className="aw-dim aw-small">{agent.blurb}</div>}
          </div>
        </div>
        {localFolder && copies && (
          <div className="aw-run-on">
            <div className="aw-segmented" role="radiogroup" aria-label="Run on">
              <button type="button" role="radio" aria-checked={!onLaptop} className={!onLaptop ? 'is-on' : ''} onClick={() => setRunOn('server')}
                title={`Runs on ${serverName}, in ${agent.relative_path ?? agent.path}`}>☁ {serverName}</button>
              <button type="button" role="radio" aria-checked={onLaptop} className={onLaptop ? 'is-on' : ''} onClick={() => setRunOn('laptop')}
                title={`Runs on this computer, in ${localFolder}`}>💻 Laptop</button>
            </div>
            <span className="aw-dim aw-small">
              {onLaptop
                ? `In ${localFolder}. Runs while this computer is on and Qalatra is open; the copy is separate from the server's until you sync it.`
                : `In ${agent.relative_path ?? agent.path} on ${serverName}.`}
            </span>
          </div>
        )}
        <NewConversation
          key={onLaptop ? 'laptop' : pickedLocal ? 'here' : 'server'}
          agent={agent}
          on={onLaptop ? copies!.instance : pickedLocal ? pickedOn : server}
          folder={onLaptop ? localFolder! : undefined}
          // Started from a server's screen, it runs under that server's local command (its Claude
          // account here) when one is set.
          localCommand={onLaptop ? copies!.command ?? null : pickedLocal && serverEntry?.localCommand?.trim() ? serverEntry.localCommand.trim() : undefined}
          onCancel={() => setAgent(null)}
          onStarted={startedHere}
        />
      </div>
    )
  }

  return (
    <div className="aw-page aw-picker">
      <div className="aw-picker-head">
        <h2 className="aw-h2">{kind === 'terminal' ? 'Open a terminal' : hasChats ? 'Start a chat' : 'Start your first chat'}</h2>
        {onOpenTerminal && (
          <div className="aw-segmented small" role="radiogroup" aria-label="Start">
            <button type="button" role="radio" aria-checked={kind === 'chat'} className={kind === 'chat' ? 'is-on' : ''} onClick={() => { setKind('chat'); setPickingFolder(false); setTerminalProfile(null) }}>Chat</button>
            <button type="button" role="radio" aria-checked={kind === 'terminal'} className={kind === 'terminal' ? 'is-on' : ''} onClick={() => { setKind('terminal'); setPickingFolder(false); setTerminalProfile(null) }}>Terminal</button>
          </div>
        )}
        {onCancel && <button type="button" className="aw-btn ghost" onClick={onCancel}>Cancel</button>}
      </div>
      {children}
      {kind === 'terminal' && (
        <div className="aw-run-on">
          {startAgents.length > 0 && (
            <div className="aw-segmented small" role="radiogroup" aria-label="Start with">
              <button type="button" role="radio" aria-checked={start === 'shell'} className={start === 'shell' ? 'is-on' : ''} onClick={() => setStart('shell')}>Shell</button>
              {startAgents.map(a => (
                <button key={a.id} type="button" role="radio" aria-checked={start === a.id} disabled={!a.available}
                  className={start === a.id ? 'is-on' : ''} title={a.available ? undefined : a.reason ?? undefined} onClick={() => setStart(a.id)}>{a.name}</button>
              ))}
            </div>
          )}
          {start === 'claude' && (
            <ClaudeProfileSelect profiles={startAgents.find(a => a.id === 'claude')?.profiles}
              value={terminalProfile} onChange={setTerminalProfile} disabled={opening} />
          )}
          <span className="aw-dim aw-small">
            {start === 'shell' ? 'A shell in the folder.' : `${startName} in the folder, with its usual command.`} It keeps running after you leave it.
          </span>
        </div>
      )}
      {openError && <div className="aw-error" role="alert">{openError}</div>}
      {pickingFolder && (
        <FolderPicker
          on={server}
          machines={machines}
          onMachineChange={on => { setFolderServer(on); setTerminalProfile(null) }}
          action={kind === 'terminal' ? 'Open terminal here' : 'Chat here'}
          onCancel={() => { setPickingFolder(false); setTerminalProfile(null) }}
          onPick={(path, on) => {
            setPickingFolder(false)
            const here = !!on && on === local
            if (kind === 'terminal') {
              void terminalIn(path, folderName(path), null, here ? on : undefined)
              if (here) setTerminalProfile(null)
            }
            else { setPickedOn(here ? on : undefined); setAgent(fallbackAgent(path)) }
          }}
        />
      )}
      {!(kind === 'terminal' && pickingFolder && folderServer && folderServer !== server) && <>
        <input className="aw-input" type="search" autoFocus placeholder="Find an agent" aria-label="Find an agent"
          value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && list.length === 1) choose(list[0]) }} />
        {/* Right under the search, so it's never at the bottom of a long agent list. */}
        {!pickingFolder && (
          <button type="button" className="aw-link aw-small aw-self-start" onClick={() => { setFolderServer(undefined); setPickingFolder(true) }}>
            {kind === 'terminal' ? 'Open a terminal in another folder…' : 'Chat in another folder…'}
          </button>
        )}
        {!agents && <div className="aw-dim aw-small">Loading agents…</div>}
        {agents && list.length === 0 && (
          <div className="aw-dim aw-small">
            {query ? 'No agent matches.' : 'No agents yet.'}{onAllAgents && <> <button type="button" className="aw-link" onClick={onAllAgents}>Add one under All agents</button></>}
          </div>
        )}
        {[
          { key: 'assistants', label: null as string | null, items: list.filter(a => !a.coding || a.favorite) },
          { key: 'coding', label: 'Coding agents', items: list.filter(a => a.coding && !a.favorite) },
        ].filter(g => g.items.length).map(g => (
          <div key={g.key} className="aw-picker-group">
            {g.label && <h3 className="aw-h3">{g.label}</h3>}
            <div className="aw-picker-grid">
              {g.items.map(a => (
                <button key={a.path} type="button" className="aw-picker-item" style={{ '--hue': a.hue } as CSSProperties} disabled={opening} onClick={() => choose(a)}>
                  <AgentAvatar initials={a.initials} hue={a.hue} image={a.avatar} size={36} tilt={false} />
                  <span className="aw-picker-item-main">
                    <span className="aw-picker-item-name">{a.favorite ? '★ ' : ''}{a.name}</span>
                    <span className="aw-dim aw-small aw-picker-item-blurb">{a.blurb ?? a.relative_path ?? a.path}</span>
                  </span>
                  {a.open_conversations > 0 && <span className="aw-chip" title="Open chats with this agent">{a.open_conversations}</span>}
                </button>
              ))}
            </div>
          </div>
        ))}
      </>}
    </div>
  )
}

/** Waiting on you first, then by last activity, newest first. */
export function sortChats(list: Conversation[]): Conversation[] {
  const t = (c: Conversation) => Date.parse(c.last_activity_at?.replace(' ', 'T') + (/[Z+]/.test(c.last_activity_at ?? '') ? '' : 'Z')) || 0
  return [...list].sort((a, b) => Number(b.state === 'needs_you') - Number(a.state === 'needs_you') || t(b) - t(a))
}

/** A conversation whose agent left the scan still opens; this stands in for its directory entry. */
export function fallbackAgent(path: string): DirectoryAgent {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? 'Agent'
  return {
    path, name, scanned_name: name, initials: name.slice(0, 2).toUpperCase(), hue: '#94a3b8',
    blurb: null, context: null, project: null, coding: false, folder: null, relative_path: null,
    category_id: null, category_chosen: false, favorite: false, hidden: false, state: 'idle',
    open_questions: 0, blocking_questions: 0, running_jobs: 0, queued_jobs: 0, current_work: null,
    last_activity: null, open_conversations: 0, wrap_up_prompt: null, avatar: null,
  }
}
