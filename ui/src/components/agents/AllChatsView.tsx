import { useEffect, useMemo, useRef, useState } from 'react'
import {
  LOCAL_INSTANCE_ID, canRunLocally, localServerInstance, createTerminalSession, fetchAgentDirectory, listTerminalSessions, getActiveInstanceId, setConversationPeer, fetchConversations, getHideLocalInstance,
  onInstanceConfigChange, setConversationHome, type Conversation, type DirectoryAgent, type QalatraInstance, type TerminalSession,
} from '../../api'
import ConversationView from './ConversationView'
import { ChatRow, NewChatPicker, TERMINAL_PREFIX, TerminalRow, fallbackAgent, sortChats, type TerminalStart } from './ChatsView'
import TerminalSessionPane from './TerminalSessionPane'
import { useLiveReload } from './useAgentWorkspace'
import { listServers } from './servers'
import { laptopItems, laptopTerminalKey, rememberLaptopItem } from './laptopItems'
import { resolveLocalCopies, useLocalCopies, type LocalCopies } from './useLocalCopies'
import './AgentWorkspace.css'

const SELECTED_KEY = 'qalatra.allChats.selected'
const SERVER_KEY = 'qalatra.allChats.newOn'
const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string | null) => {
  try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch { /* non-fatal */ }
}

interface Source {
  server: QalatraInstance
  open: Conversation[]
  /** Plain terminals on that server (a chat's own Live terminal is left out). */
  terminals: TerminalSession[]
  error: string | null
}


/**
 * All chats: open chats from every connected server in one list, the selected one on the right.
 * Each chat's calls go to the server that runs it (setConversationHome), so the chat itself is the
 * same view as on its own server's Agents screen.
 */
export default function AllChatsView({ onOpenOnServer }: {
  /** Leave All chats for a server's Agents screen on this chat, optionally with a task open. */
  onOpenOnServer?: (serverId: string, conversationId: string, taskId?: string) => void
}) {
  const [servers, setServers] = useState<QalatraInstance[] | null>(null)
  const [sources, setSources] = useState<Map<string, Source>>(new Map())
  const [loaded, setLoaded] = useState(false)
  const [selected, setSelectedState] = useState<string | null>(() => stored(SELECTED_KEY))
  // True while `selected` is the chat remembered from last time, not one picked in this visit.
  const restored = useRef(selected !== null)
  const [picking, setPicking] = useState(false)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    const load = () => { void listServers().then(setServers) }
    load()
    return onInstanceConfigChange(load)
  }, [])

  // Directories change rarely; they load once per server and again on the slow tick.
  const [directoryTick, setDirectoryTick] = useState(0)
  useEffect(() => { const t = setInterval(() => setDirectoryTick(n => n + 1), 120_000); return () => clearInterval(t) }, [])
  const [directories, setDirectories] = useState<Map<string, DirectoryAgent[]>>(new Map())
  useEffect(() => {
    if (!servers) return
    let live = true
    for (const server of servers) {
      fetchAgentDirectory(undefined, server)
        .then(d => { if (live && d?.agents) setDirectories(prev => new Map(prev).set(server.id, d.agents)) })
        .catch(() => { /* the chat list reports the server as unreachable */ })
    }
    return () => { live = false }
  }, [servers, directoryTick])

  // This computer's server when it is not one of the listed servers (its tab hidden): only the
  // chats and terminals started on it from a server's New chat (Run on: This computer) are shown.
  const [localExtra, setLocalExtra] = useState<QalatraInstance | null>(null)
  useEffect(() => {
    if (!servers || servers.some(s => s.id === LOCAL_INSTANCE_ID) || !canRunLocally()) { setLocalExtra(null); return }
    let live = true
    localServerInstance().then(l => { if (live) setLocalExtra(l) }).catch(() => { /* no server here */ })
    return () => { live = false }
  }, [servers])

  const refresh = useLiveReload(async () => {
    if (!servers) return
    const started = laptopItems()
    const listed = localExtra && started.size ? [...servers, localExtra] : servers
    const results = await Promise.all(listed.map(async server => {
      const onlyStarted = server === localExtra
      try {
        const [allOpen, all] = await Promise.all([
          fetchConversations({ status: 'open' }, server),
          listTerminalSessions(server).then(r => r.sessions).catch(() => [] as TerminalSession[]),
        ])
        const open = onlyStarted ? allOpen.filter(c => started.has(c.id)) : allOpen
        for (const c of open) setConversationHome(c.id, server)
        const chatTerminals = new Set(open.map(c => c.live_terminal_id).filter(Boolean))
        const terminals = all.filter(t => !chatTerminals.has(t.id) && !t.title.startsWith('💬')
          && (!onlyStarted || started.has(laptopTerminalKey(t.id))))
        return { server, open, terminals, error: null }
      } catch (e) {
        return { server, open: [] as Conversation[], terminals: [] as TerminalSession[], error: e instanceof Error ? e.message : String(e) }
      }
    }))
    setSources(new Map(results.map(r => [r.server.id, r])))
    setLoaded(true)
  }, 10_000)
  useEffect(() => { refresh() }, [servers, localExtra, refresh])

  // Each server's local copies on this computer: a laptop chat in a copy shows as that server's agent.
  const [copiesByServer, setCopiesByServer] = useState<Map<string, LocalCopies>>(new Map())
  useEffect(() => {
    let live = true
    for (const server of servers ?? []) {
      const folder = server.localFolder?.trim()
      const agents = directories.get(server.id)
      if (!folder || !agents) continue
      resolveLocalCopies(agents, folder)
        .then(c => { if (live && c) setCopiesByServer(prev => new Map(prev).set(server.id, c)) })
        .catch(() => { /* no copy found: the chat shows under its folder name */ })
    }
    return () => { live = false }
  }, [servers, directories])

  // A laptop chat's agent reports tasks and questions to the server it is a copy of; pair them so
  // the chat lists those and a task opens on that server.
  const pairedServer = (path: string) => {
    for (const [id, copies] of copiesByServer) {
      if (copies.byLocal.has(path)) return servers?.find(s => s.id === id) ?? null
    }
    return null
  }

  const agentMaps = useMemo(() => new Map([...directories].map(([id, list]) => [id, new Map(list.map(a => [a.path, a]))])), [directories])
  const agentFor = (serverId: string, path: string) => {
    const own = agentMaps.get(serverId)?.get(path)
    if (own) return own
    for (const [id, copies] of copiesByServer) {
      const remote = copies.byLocal.get(path)
      const agent = remote ? agentMaps.get(id)?.get(remote) : undefined
      if (agent) return agent
    }
    return fallbackAgent(path)
  }

  // conversation id → server; ids are UUIDs, so one id is one chat.
  const rows = useMemo(() => {
    const list: { c: Conversation; server: QalatraInstance }[] = []
    for (const s of sources.values()) for (const c of s.open) list.push({ c, server: s.server })
    const order = new Map(sortChats(list.map(r => r.c)).map((c, i) => [c.id, i]))
    return list.sort((a, b) => (order.get(a.c.id) ?? 0) - (order.get(b.c.id) ?? 0))
  }, [sources])

  // Terminals are selected as term:<server id>:<terminal id> (terminal ids are per server).
  const terminalRows = useMemo(() => {
    const list: { t: TerminalSession; server: QalatraInstance; key: string }[] = []
    for (const s of sources.values()) for (const t of s.terminals) list.push({ t, server: s.server, key: `${TERMINAL_PREFIX}${s.server.id}:${t.id}` })
    return list.sort((a, b) => String(b.t.lastActivityAt).localeCompare(String(a.t.lastActivityAt)))
  }, [sources])
  const isTerminal = !!selected?.startsWith(TERMINAL_PREFIX)
  const currentTerminal = isTerminal ? terminalRows.find(r => r.key === selected) ?? null : null

  function select(id: string | null) {
    restored.current = false
    setSelectedState(id)
    store(SELECTED_KEY, id)
    if (id) setPicking(false)
  }

  const q = filter.trim().toLowerCase()
  const shown = rows.filter(({ c, server }) => !q
    || (c.title ?? '').toLowerCase().includes(q)
    || agentFor(server.id, c.agent_path).name.toLowerCase().includes(q)
    || server.name.toLowerCase().includes(q))
  const current = selected ? rows.find(r => r.c.id === selected) ?? null : null
  // Register the pairing before the chat's view asks for its tasks and questions.
  if (current?.server.id === LOCAL_INSTANCE_ID) setConversationPeer(current.c.id, pairedServer(current.c.agent_path))
  const errors = [...sources.values()].filter(s => s.error)
  // A remembered chat that no server lists any more (closed, deleted) is dropped, not left loading.
  useEffect(() => {
    if (restored.current && loaded && selected && !current && !currentTerminal && errors.length === 0) select(null)
  })

  // New chat: pick the server first (remembered), then the agent.
  const [newOn, setNewOnState] = useState<string | null>(() => stored(SERVER_KEY))
  const setNewOn = (id: string) => { setNewOnState(id); store(SERVER_KEY, id) }
  // This computer's own server is a choice only when its tab is shown; otherwise it is reached
  // through a server's local copy (the Run on choice).
  const startServers = (servers ?? []).filter(s => s.id !== LOCAL_INSTANCE_ID || !getHideLocalInstance())
  const newServer = startServers.find(s => s.id === newOn) ?? startServers[0] ?? null
  const newCopies = useLocalCopies(newServer ? directories.get(newServer.id) ?? null : null, newServer)

  async function openTerminal(cwd: string, title: string, agentPath: string | null, on?: QalatraInstance, start?: TerminalStart, claudeProfile?: string | null) {
    const target = on ?? newServer
    if (!target) throw new Error('No server to open it on.')
    const session = await createTerminalSession({ cwd, title, agentPath, ...(start && start !== 'shell' ? { start } : {}), ...(claudeProfile ? { claude_profile: claudeProfile } : {}) }, target)
    if (on && newServer) rememberLaptopItem(laptopTerminalKey(session.id), newServer.id)
    const key = `${TERMINAL_PREFIX}${target.id}:${session.id}`
    setSources(prev => {
      const next = new Map(prev)
      const src = next.get(target.id)
      next.set(target.id, src ? { ...src, terminals: [session, ...src.terminals] } : { server: target, open: [], terminals: [session], error: null })
      return next
    })
    select(key)
    refresh()
  }

  const rightPane = !picking && currentTerminal
    ? <TerminalSessionPane key={currentTerminal.key} session={currentTerminal.t} on={currentTerminal.server} backLabel="All chats"
        onBack={() => select(null)} onEnded={() => { select(null); refresh() }} onRenamed={refresh} />
    : !picking && selected && !current
    // Remembered or just started: the chat shows once the next list load includes it.
    ? <div className="aw-page"><div className="aw-empty">Loading…</div></div>
    : picking || !current
    ? (
        <NewChatPicker
          key={newServer?.id ?? 'none'}
          agents={newServer ? directories.get(newServer.id) ?? null : []}
          hasChats={rows.length > 0}
          copies={newCopies}
          server={newServer ?? undefined}
          onCancel={current ? () => setPicking(false) : undefined}
          onStarted={id => { select(id); refresh() }}
          onOpenTerminal={openTerminal}
        >
          {startServers.length > 1 && (
            <div className="aw-run-on">
              <div className="aw-segmented" role="radiogroup" aria-label="Start on">
                {startServers.map(s => (
                  <button key={s.id} type="button" role="radio" aria-checked={s.id === newServer?.id}
                    className={s.id === newServer?.id ? 'is-on' : ''} onClick={() => setNewOn(s.id)}>
                    {serverLabel(s)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </NewChatPicker>
      )
    : (
      <ConversationView
        key={current.c.id}
        conversationId={current.c.id}
        agent={agentFor(current.server.id, current.c.agent_path)}
        backLabel="All chats"
        onBack={() => select(null)}
        onOpenAgent={onOpenOnServer ? () => onOpenOnServer(current.server.id, current.c.id) : undefined}
        onSelectTask={onOpenOnServer ? (taskId, on) => onOpenOnServer(on?.id ?? getActiveInstanceId() ?? LOCAL_INSTANCE_ID, current.c.id, taskId) : undefined}
      />
    )

  return (
    <div className="aw-chats-wrap">
    <div className={`aw-chats${current || currentTerminal || picking ? ' has-selection' : ''}`}>
      <aside className="aw-chats-list" aria-label="All chats">
        <div className="aw-chats-head">
          <h1 className="aw-chats-title">All chats</h1>
          <button type="button" className="aw-btn primary aw-chats-new" onClick={() => setPicking(true)}>＋ New chat</button>
        </div>
        {rows.length > 6 && (
          <input className="aw-input aw-chats-filter" type="search" placeholder="Filter chats" aria-label="Filter chats"
            value={filter} onChange={e => setFilter(e.target.value)} />
        )}
        <div className="aw-chats-scroll">
          {errors.map(s => (
            <div key={s.server.id} className="aw-error" role="alert">Could not reach {serverLabel(s.server)}: {s.error}</div>
          ))}
          {!loaded && <div className="aw-dim aw-small aw-chats-note">Loading…</div>}
          {loaded && rows.length === 0 && (
            <div className="aw-dim aw-small aw-chats-note">No open chats on any server. Start one with New chat.</div>
          )}
          {shown.map(({ c, server }) => (
            <ChatRow key={c.id} c={c} agent={agentFor(server.id, c.agent_path)} server={server}
              on={c.id === current?.c.id && !picking} onPick={() => select(c.id)} />
          ))}
          {terminalRows.length > 0 && <div className="aw-dim aw-small aw-chats-group">Terminals</div>}
          {terminalRows.map(({ t, server, key }) => (
            <TerminalRow key={key} t={t} server={server} on={key === selected && !picking}
              agent={t.agentPath ? agentMaps.get(server.id)?.get(t.agentPath) ?? null : null} onPick={() => select(key)} />
          ))}
        </div>
      </aside>
      <section className="aw-chats-pane">{rightPane}</section>
    </div>
    </div>
  )
}

export function serverLabel(s: QalatraInstance) {
  return s.id === LOCAL_INSTANCE_ID ? '💻 Laptop' : `☁ ${s.name}`
}
