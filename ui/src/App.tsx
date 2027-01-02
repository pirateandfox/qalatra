import { lazy, Suspense, useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  fetchTasks, fetchSettings, updateTask, api,
  getActiveInstanceId, onInstanceConfigChange, setActiveInstance, LOCAL_INSTANCE_ID,
  type TaskData,
  getDesktopStatus,
} from './api'
import { today as todayStr } from './lib/constants'
import { ContextsProvider } from './lib/ContextsProvider'
import { ThemeProvider, useTheme } from './lib/ThemeProvider'
import Sidebar, { type NavSection } from './components/Sidebar'
import { getSidebarConfig, saveSidebarConfig, saveLastNav, resolveInitialNav, toolsLabelOrDefault, type SidebarConfig } from './lib/nav'
import Header, { type AllView } from './components/Header'
import TaskList from './components/TaskList'
import BacklogView from './components/BacklogView'
import CodeAgentsView from './components/CodeAgentsView'
import ChatsView, { chatsSelectedKey } from './components/agents/ChatsView'
import AllChatsView from './components/agents/AllChatsView'
import ViewBoundary from './components/ViewBoundary'
import AllQuestionsView from './components/agents/AllQuestionsView'
import QuestionsView from './components/agents/QuestionsView'
import { useWorkspaceBadges } from './components/agents/useAgentWorkspace'
import ReadingView from './components/ReadingView'
import ProjectDashboardView from './components/ProjectDashboardView'
import DetailPanel from './components/DetailPanel'
import Terminal, { type TerminalLaunch } from './components/Terminal'
import SettingsView from './components/SettingsView'
import MeetingView from './components/MeetingView'
import CreateTask from './components/CreateTask'
import HabitsView from './components/HabitsView'
import HeartbeatsView from './components/HeartbeatsView'
import ThreadsView from './components/ThreadsView'
import ShortcutsHelp from './components/ShortcutsHelp'
import EmailPreview from './components/EmailPreview'
import { AccountGate } from './components/AccountGate'
import { ServerSetupGate } from './components/ServerSetupGate'
import MdView from './mdpdf/MdView'
import type { OpenFileDetail } from './components/agents/openChatPath'
import JustAnsweredReason from './components/agents/JustAnsweredReason'
import './index.css'

const ALL_CHATS_KEY = 'qalatra.allChats.on'
/** Which every-server view is showing in this window: 'chats' or 'questions' (ALL_CHATS_KEY is the older form). */
const ALL_VIEW_KEY = 'qalatra.allView'
const PENDING_TASK_KEY = 'qalatra.openTaskAfterSwitch'
const DailyNote = lazy(() => import('./components/DailyNote'))
const TerminalManagerView = lazy(() => import('./components/TerminalManagerView'))
const WorkspaceFilesView = lazy(() => import('./components/WorkspaceFilesView'))
const BoxWebView = lazy(() => import('./components/BoxWebView'))
const DesktopView = lazy(() => import('./components/DesktopView'))

function dirname(filePath: string) {
  const idx = filePath.lastIndexOf('/')
  return idx > 0 ? filePath.slice(0, idx) : undefined
}

function basename(filePath: string) {
  return filePath.split('/').filter(Boolean).pop() || filePath
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}


export default function App() {
  return (
    <ThemeProvider>
      <AccountGate>
        <ServerSetupGate>
          <AppInner />
        </ServerSetupGate>
      </AccountGate>
    </ThemeProvider>
  )
}

function AppInner() {
  const { mode, setMode } = useTheme()
  const [date, setDate]             = useState(todayStr())
  const [sidebarConfig, setSidebarConfig] = useState<SidebarConfig>(() => getSidebarConfig())
  const [nav, setNav]               = useState<NavSection>(() => resolveInitialNav(sidebarConfig))
  // All chats: every connected server's chats in one full-window view (no sidebar). Per window, so
  // a reload keeps it; choosing a server's tab leaves it.
  // All questions works the same way, for every server's questions.
  const [allView, setAllViewState] = useState<AllView | null>(() => {
    try {
      const v = sessionStorage.getItem(ALL_VIEW_KEY)
      if (v === 'chats' || v === 'questions') return v
      return sessionStorage.getItem(ALL_CHATS_KEY) === '1' ? 'chats' : null
    } catch { return null }
  })
  const setAllView = useCallback((v: AllView | null) => {
    setAllViewState(v)
    try {
      sessionStorage.removeItem(ALL_CHATS_KEY)
      if (v) sessionStorage.setItem(ALL_VIEW_KEY, v); else sessionStorage.removeItem(ALL_VIEW_KEY)
    } catch { /* non-fatal */ }
  }, [])
  const allChats = allView !== null
  const setAllChats = useCallback((on: boolean) => setAllView(on ? 'chats' : null), [setAllView])
  /**
   * To a server's Agents screen on one chat, optionally with a task open: from All chats, or for a
   * chat's task that lives on another server. Switching server reloads, so the task waits in
   * sessionStorage.
   */
  const openOnServer = useCallback((serverId: string, conversationId?: string, taskId?: string) => {
    try { if (conversationId) localStorage.setItem(chatsSelectedKey(serverId), conversationId) } catch { /* non-fatal */ }
    saveLastNav('agents', serverId)
    setAllChats(false)
    const target = serverId === LOCAL_INSTANCE_ID ? null : serverId
    if (target === getActiveInstanceId()) { setNav('agents'); setSelectedId(taskId ?? null); return }
    try { if (taskId) sessionStorage.setItem(PENDING_TASK_KEY, taskId) } catch { /* non-fatal */ }
    setActiveInstance(target)
    window.location.reload()
  }, [setAllChats])
  /** A chat's task: here when it is on this server, otherwise on its own server. */
  const openChatTask = useCallback((taskId: string, on?: { id: string }, conversationId?: string) => {
    if (on && on.id !== (getActiveInstanceId() ?? LOCAL_INSTANCE_ID)) openOnServer(on.id, conversationId, taskId)
    else setSelectedId(taskId)
  }, [openOnServer])
  const [backlogRefresh, setBacklogRefresh] = useState(0)
  const [codeRefresh, setCodeRefresh]       = useState(0)
  // Tasks screen tabs. Background is what the old Code nav item showed (agent-run coding tasks).
  const [tasksTab, setTasksTabState] = useState<'priority' | 'background'>(() =>
    localStorage.getItem('qalatra.tasks.tab') === 'background' ? 'background' : 'priority')
  const setTasksTab = useCallback((t: 'priority' | 'background') => {
    setTasksTabState(t)
    try { localStorage.setItem('qalatra.tasks.tab', t) } catch { /* non-fatal */ }
  }, [])
  const { openQuestions, agentsNeedingYou } = useWorkspaceBadges()
  // Agents screen deep link (a question's "Open conversation").
  const [agentsFocus, setAgentsFocus] = useState<{ agentPath: string; conversationId?: string | null } | null>(null)
  const clearAgentsFocus = useCallback(() => setAgentsFocus(null), [])
  const [readingRefresh, setReadingRefresh] = useState(0)
  const [dailyNoteRefresh, setDailyNoteRefresh] = useState(0)
  const [taskData, setTaskData]     = useState<TaskData | null>(null)
  // A task opened from a chat on another server waits here across the switch's reload.
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try {
      const pending = sessionStorage.getItem(PENDING_TASK_KEY)
      sessionStorage.removeItem(PENDING_TASK_KEY)
      return pending
    } catch { return null }
  })
  const [terminalMode, setTerminalMode] = useState<'closed' | 'docked' | 'fullscreen'>('closed')
  const [terminalLaunch, setTerminalLaunch] = useState<TerminalLaunch | null>(null)
  const [previewPath, setPreviewPath]   = useState<string | null>(null)
  // The file in the Markdown editor, and where it is read from (openChatPath.ts OpenFileDetail).
  const [md, setMd]                     = useState<OpenFileDetail | null>(null)
  const mdPath = md?.path ?? null
  const setMdPath = (path: string | null) => setMd(path ? { path } : null)
  const [createOpen, setCreateOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [meetingId, setMeetingId]   = useState<string | null>(null)
  const [loading, setLoading]       = useState(false)
  const [apiError, setApiError]     = useState<string | null>(null)
  const [updateStatus, setUpdateStatus] = useState<{ status: string; version?: string; percent?: number; message?: string } | null>(null)
  // The Tools/boxWeb item is now part of the per-backend nav config (toolsEnabled/
  // toolsLabel), so it derives from sidebarConfig and reacts to config edits and
  // backend switches automatically — no separate state or instance subscription.
  const boxWebItem = sidebarConfig.toolsEnabled ? { label: toolsLabelOrDefault(sidebarConfig) } : null
  // Desktop shows only for a server with a VNC desktop (server/desktop.js). Switching servers
  // reloads the app, so one check per load is enough.
  const [desktopAvailable, setDesktopAvailable] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    getDesktopStatus().then(s => { if (live) setDesktopAvailable(s.available) }).catch(() => { if (live) setDesktopAvailable(false) })
    return () => { live = false }
  }, [])
  const sidebarHidden = useMemo<NavSection[]>(
    () => (desktopAvailable ? sidebarConfig.hidden : [...sidebarConfig.hidden, 'desktop']),
    [desktopAvailable, sidebarConfig.hidden],
  )

  const handleSidebarConfigChange = useCallback((config: SidebarConfig) => {
    setSidebarConfig(config)
    saveSidebarConfig(config) // persists to the active backend's slot
    // If the section you're currently viewing just got hidden, fall back to the
    // default landing view. Action views (settings/daily/boxWeb) aren't toggleable
    // and never appear in `hidden`, so editing the config from Settings won't bounce you.
    setNav(prev => (config.hidden.includes(prev) ? config.landing : prev))
  }, [])

  // Remember the active tab per backend so switching servers (which reloads the
  // page) and coming back lands you where you left off rather than on Priority.
  useEffect(() => { saveLastNav(nav) }, [nav])

  // Section history for the ⌘[ / ⌘← "back" shortcut. Every nav change pushes the
  // section being left; going back pops it and skips the push for that one change.
  const navHistoryRef = useRef<NavSection[]>([])
  const prevNavRef = useRef<NavSection>(nav)
  const navigatingBackRef = useRef(false)
  useEffect(() => {
    const prev = prevNavRef.current
    prevNavRef.current = nav
    if (prev === nav) return
    if (navigatingBackRef.current) { navigatingBackRef.current = false; return }
    navHistoryRef.current = [...navHistoryRef.current, prev].slice(-20)
  }, [nav])

  // Sidebar visibility is per-backend, so re-resolve it whenever the active
  // backend changes (e.g. switching instances in Settings). A user-initiated
  // switch reloads the page (so the remembered tab is restored on boot); this
  // reload-free path restores the new backend's last tab too, for safety.
  // Other instance edits (a rename, a local-copy folder) keep the current screen.
  useEffect(() => {
    let activeId = getActiveInstanceId()
    return onInstanceConfigChange(() => {
      const next = getSidebarConfig()
      setSidebarConfig(next)
      const nowActive = getActiveInstanceId()
      if (nowActive === activeId) return
      activeId = nowActive
      setNav(resolveInitialNav(next))
    })
  }, [])

  const toggleTerminal = useCallback((launch: TerminalLaunch | null = null) => {
    setTerminalMode(current => {
      if (current === 'closed') {
        setTerminalLaunch(launch)
        return 'docked'
      }
      return 'closed'
    })
  }, [])

  const openTerminal = useCallback((launch: TerminalLaunch | null = null) => {
    setTerminalLaunch(launch)
    setTerminalMode(current => current === 'closed' ? 'docked' : current)
  }, [])

  // A full-screen doc overlay (markdown/email preview) can launch the shared
  // terminal. When the overlay closes we close that terminal too — but only if
  // the overlay was what opened it, so a terminal you already had running in the
  // main view survives. We capture "was a terminal open?" at overlay-open time.
  const overlayOpen = !!(mdPath || previewPath)
  const terminalOpenAtOverlayOpenRef = useRef(false)
  const prevOverlayOpenRef = useRef(false)
  useEffect(() => {
    if (overlayOpen && !prevOverlayOpenRef.current) {
      terminalOpenAtOverlayOpenRef.current = terminalMode !== 'closed'
    }
    prevOverlayOpenRef.current = overlayOpen
  }, [overlayOpen, terminalMode])

  const closeOverlay = useCallback((clear: () => void) => {
    clear()
    if (!terminalOpenAtOverlayOpenRef.current) setTerminalMode('closed')
  }, [])

  function terminalLaunchForFile(filePath: string): TerminalLaunch {
    const name = basename(filePath)
    return { cwd: dirname(filePath), title: name }
  }

  async function chatWithDoc(filePath: string) {
    const settings = await fetchSettings().catch(() => ({} as Record<string, string>))
    const agentCmd = settings.defaultAgentCommand || 'claude --dangerously-skip-permissions'
    const name = basename(filePath)
    openTerminal({
      cwd: dirname(filePath),
      title: `Chat: ${name}`,
      command: `${agentCmd} ${shellQuote(`I want to work on ${name}`)}`,
    })
  }

  const load = useCallback(async (d: string, silent = false) => {
    if (!silent) setLoading(true)
    try {
      const data = await fetchTasks(d)
      setTaskData(data)
      setApiError(null)
    } catch (err: any) {
      const msg = err?.message ?? String(err)
      console.error('[App] fetchTasks failed:', msg)
      if (!silent) setApiError(msg)
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => { load(date) }, [date, load])

  useEffect(() => {
    if ((nav === 'boxWeb' && !boxWebItem) || (nav === 'desktop' && desktopAvailable === false)) {
      setNav(sidebarConfig.landing)
      setSelectedId(null)
    }
  }, [nav, boxWebItem, desktopAvailable, sidebarConfig.landing])

  // Background poll — 30s normally, 5s while agent jobs are running
  useEffect(() => {
    const allTasks = Object.values(taskData ?? {}).flat().filter(t => t && typeof t === 'object' && 'id' in t) as { agent_job_status?: string }[]
    const hasActive = allTasks.some(t => t.agent_job_status === 'queued' || t.agent_job_status === 'running')
    const interval = setInterval(() => load(date, true), hasActive ? 5000 : 30_000)
    return () => clearInterval(interval)
  }, [taskData, date, load])

  // Active agent count for sidebar badge (from today's taskData)
  const activeAgentCount = useMemo(() => {
    return Object.values(taskData ?? {})
      .flat()
      .filter(t => t && typeof t === 'object' && 'agent_job_status' in t)
      .filter((t: any) => t.agent_job_status === 'queued' || t.agent_job_status === 'running')
      .length
  }, [taskData])

  // A Markdown file clicked in a chat (components/agents/openChatPath.ts).
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<OpenFileDetail>).detail
      if (detail?.path) setMd(detail)
    }
    window.addEventListener('qalatra:open-file', onOpen)
    return () => window.removeEventListener('qalatra:open-file', onOpen)
  }, [])

  // File > Open File… from the native menu, and a file opened with Qalatra from Finder / Explorer
  // (a Markdown file goes straight to the editor). Both are on this computer and chosen by the
  // person, so the desktop app reads them directly, wherever they live.
  useEffect(() => {
    const api = (window as any).electronAPI
    if (!api) return
    const open = (filePath: string) => {
      if (/\.(md|markdown)$/i.test(filePath)) setMd({ path: filePath, localFile: true })
      else setPreviewPath(filePath)
    }
    const unsub = api.onOpenFile(open)
    // A file that launched the app arrived before this window could listen.
    void api.takeOpenedFile?.().then((p: string | null) => { if (p) open(p) })
    return typeof unsub === 'function' ? unsub : undefined
  }, [])

  // Update status banner
  useEffect(() => {
    const api = (window as any).electronAPI
    if (!api?.onUpdaterStatus) return
    const unsub = api.onUpdaterStatus((data: { status: string; version?: string; percent?: number; message?: string }) => {
      setUpdateStatus(data)
      if (data.status === 'not-available') {
        setTimeout(() => setUpdateStatus(s => s?.status === 'not-available' ? null : s), 3000)
      }
    })
    return unsub
  }, [])

  // The Code nav item became Tasks → Background. A remembered 'code' tab (or landing) lands there.
  useEffect(() => {
    if (nav === 'code') { setNav('priority'); setTasksTab('background') }
  }, [nav, setTasksTab])

  // Keyboard shortcuts
  useEffect(() => {
    const NAV_KEYS: Record<string, NavSection> = {
      '1': 'priority', '2': 'agents', '3': 'questions', '4': 'project', '5': 'terminals',
      '6': 'files',    '7': 'reading', '8': 'backlog', '9': 'habits',
    }

    const handler = async (e: KeyboardEvent) => {
      if (allChats) return
      const target = e.target as HTMLElement
      const isInInput = (target instanceof HTMLInputElement) ||
        (target instanceof HTMLTextAreaElement) ||
        target.isContentEditable ||
        !!target.closest?.('.ide-terminal-xterm, .server-terminal-xterm')

      // Always-active shortcuts (work even in inputs)
      if (e.key === '`' && e.ctrlKey) { toggleTerminal(); return }
      if (e.key === 'Escape') {
        if (shortcutsOpen) { setShortcutsOpen(false); return }
        if (createOpen) { setCreateOpen(false); return }
        if (selectedId) { setSelectedId(null); return }
        if (meetingId) { setMeetingId(null); return }
        return
      }

      if (isInInput) return

      // ⌘ / Ctrl combos. Only these exact combos are claimed — everything else
      // with a modifier held still falls through untouched (menu accelerators,
      // copy/paste, devtools). They never fire inside inputs, where ⌘⌫ and ⌘←
      // are text-editing keys.
      const mod = e.metaKey || e.ctrlKey
      if (mod && !e.altKey && !e.shiftKey) {
        if (e.key === 'Backspace') {
          // Archive the selected task (same effect as the MCP archive_task tool, no resurface date).
          if (!selectedId) return
          e.preventDefault()
          const id = selectedId
          setSelectedId(null)
          await updateTask(id, { status: 'archived', surface_after: null })
          if (nav === 'backlog') setBacklogRefresh(n => n + 1)
          else if (nav === 'priority' && tasksTab === 'background') setCodeRefresh(n => n + 1)
          else if (nav === 'reading') setReadingRefresh(n => n + 1)
          else load(date, true)
          return
        }
        if (e.key === '[' || e.key === 'ArrowLeft') {
          // Back: close the innermost open surface, else return to the previous section.
          e.preventDefault()
          if (meetingId) { setMeetingId(null); return }
          if (selectedId) { setSelectedId(null); return }
          const prev = navHistoryRef.current.pop()
          if (prev && prev !== nav) {
            navigatingBackRef.current = true
            setNav(prev)
          }
          return
        }
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return

      // Navigation: number keys 1–7
      if (NAV_KEYS[e.key]) {
        setNav(NAV_KEYS[e.key])
        setSelectedId(null)
        return
      }

      // Single-key shortcuts
      switch (e.key) {
        case 'n':
          setCreateOpen(true)
          break
        case 'r':
          if (nav === 'backlog') setBacklogRefresh(n => n + 1)
          else if (nav === 'daily') setDailyNoteRefresh(n => n + 1)
          else load(date)
          break
        case 't':
          toggleTerminal()
          break
        case 'd':
          setNav('daily')
          setSelectedId(null)
          break
        case ',':
          setNav(n => n === 'settings' ? 'priority' : 'settings')
          break
        case '?':
          setShortcutsOpen(o => !o)
          break
        case '/': {
          const searchInput = document.querySelector<HTMLInputElement>('[data-task-search-input]')
          if (searchInput) {
            e.preventDefault()
            searchInput.focus()
          }
          break
        }
        case 'j':
        case 'k': {
          const rows = Array.from(document.querySelectorAll<HTMLElement>('.task-row[data-id]'))
          if (!rows.length) break
          const currentIdx = rows.findIndex(r => r.dataset.id === selectedId)
          const nextIdx = e.key === 'j'
            ? (currentIdx === -1 ? 0 : Math.min(currentIdx + 1, rows.length - 1))
            : (currentIdx === -1 ? rows.length - 1 : Math.max(currentIdx - 1, 0))
          const nextId = rows[nextIdx]?.dataset.id
          if (nextId) {
            setSelectedId(nextId)
            rows[nextIdx].scrollIntoView({ block: 'nearest' })
          }
          break
        }
        case 'e': {
          // Edit: the selected task's detail panel is already open; put the caret at the
          // end of its (contentEditable) title. Retry briefly while the panel is loading.
          if (!selectedId) break
          e.preventDefault()
          const focusTitle = (attempt: number) => {
            const el = document.querySelector<HTMLElement>('.detail-title')
            if (!el) {
              if (attempt < 20) setTimeout(() => focusTitle(attempt + 1), 50)
              return
            }
            el.focus()
            const range = document.createRange()
            range.selectNodeContents(el)
            range.collapse(false)
            const sel = window.getSelection()
            sel?.removeAllRanges()
            sel?.addRange(range)
          }
          focusTitle(0)
          break
        }
        case 'c':
          if (selectedId) {
            await api.complete(selectedId)
            setSelectedId(null)
            if (nav === 'backlog') setBacklogRefresh(n => n + 1)
            else load(date, true)
          }
          break
        case 'b':
          if (selectedId) {
            await updateTask(selectedId, { status: 'backlog' })
            setSelectedId(null)
            if (nav === 'backlog') setBacklogRefresh(n => n + 1)
            else load(date, true)
          }
          break
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [selectedId, meetingId, createOpen, shortcutsOpen, nav, date, load, toggleTerminal, tasksTab, allChats])

  if (meetingId) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
        <MeetingView taskId={meetingId} onBack={() => setMeetingId(null)} />
      </div>
    )
  }

  // Terminal and Chat open on the server the app shows terminals for, so they are offered only for
  // a file there (not one read from another server, nor this computer's file while on a cloud one).
  const mdOnTerminalServer = !!md && !md.server && (!md.localFile || !getActiveInstanceId())
  const mdView = md && (
    <MdView
      key={`${md.server?.id ?? ''}:${md.path}`}
      filePath={md.path}
      server={md.server}
      localFile={md.localFile}
      onClose={() => closeOverlay(() => setMd(null))}
      terminalOpen={terminalMode !== 'closed'}
      onTerminalToggle={mdOnTerminalServer && !allChats ? (fp) => toggleTerminal(terminalLaunchForFile(fp)) : undefined}
      onChatWithDoc={mdOnTerminalServer && !allChats ? chatWithDoc : undefined}
    />
  )

  const header = (
    <Header
      date={date}
      nav={nav}
      allView={allView}
      onAllView={setAllView}
      onDateChange={d => { setDate(d); setSelectedId(null) }}
      onRefresh={() => {
        if (nav === 'backlog') setBacklogRefresh(n => n + 1)
        else if (nav === 'daily') setDailyNoteRefresh(n => n + 1)
        else load(date)
      }}
    />
  )

  if (allChats) {
    return (
      <ContextsProvider>
        <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', overflow: 'hidden' }}>
          {header}
          <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
            <ViewBoundary resetKey={allView}>
            {allView === 'questions'
              ? <div style={{ height: '100%', overflowY: 'auto' }}><AllQuestionsView onOpenOnServer={openOnServer} onOpenTaskOnServer={(serverId, taskId) => openOnServer(serverId, undefined, taskId)} /></div>
              : <AllChatsView onOpenOnServer={openOnServer} />}
            </ViewBoundary>
          </div>
        </div>
        {mdView}
        <JustAnsweredReason />
        <UpdateBanner fullWidth status={updateStatus} onDismiss={() => setUpdateStatus(null)} />
      </ContextsProvider>
    )
  }

  return (
    <ContextsProvider>
    <div style={{ display: 'flex', height: '100vh', overflow: 'hidden' }}>
      <Sidebar
        nav={nav}
        onNavChange={n => { setNav(n); setSelectedId(null) }}
        activeAgentCount={activeAgentCount}
        agentsNeedingYou={agentsNeedingYou}
        openQuestions={openQuestions}
        boxWebItem={boxWebItem}
        hiddenSections={sidebarHidden}
        onNewTask={() => setCreateOpen(true)}
        dailyNoteActive={nav === 'daily'}
        onDailyNoteOpen={() => { setNav('daily'); setSelectedId(null) }}
        themeMode={mode}
        onThemeModeChange={setMode}
      />

      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
        {header}

        <div className={`layout ${selectedId ? 'panel-open' : ''}`} style={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <div style={{ flex: 1, overflowY: nav === 'settings' || nav === 'agents' || nav === 'threads' || nav === 'daily' || nav === 'terminals' || nav === 'files' || nav === 'desktop' || nav === 'boxWeb' ? 'hidden' : 'auto', minWidth: 0 }}>
            <ViewBoundary resetKey={nav}>
            {nav === 'settings' ? (
              <SettingsView sidebarConfig={sidebarConfig} onSidebarConfigChange={handleSidebarConfigChange} />
            ) : nav === 'daily' ? (
              <Suspense fallback={<div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading Daily Note...</div>}>
                <DailyNote date={date} refreshToken={dailyNoteRefresh} />
              </Suspense>
            ) : nav === 'heartbeats' ? (
              <HeartbeatsView />
            ) : nav === 'threads' ? (
              <ThreadsView />
            ) : nav === 'terminals' ? (
              <Suspense fallback={<div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading terminals...</div>}>
                <TerminalManagerView />
              </Suspense>
            ) : nav === 'files' ? (
              <Suspense fallback={<div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading files...</div>}>
                <WorkspaceFilesView />
              </Suspense>
            ) : nav === 'desktop' ? (
              <Suspense fallback={<div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading desktop...</div>}>
                <DesktopView />
              </Suspense>
            ) : nav === 'boxWeb' ? (
              <Suspense fallback={<div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading Box Web App...</div>}>
                <BoxWebView label={boxWebItem?.label || 'Tools'} />
              </Suspense>
            ) : nav === 'habits' ? (
              <HabitsView onMutate={() => load(date, true)} />
            ) : nav === 'backlog' ? (
              <BacklogView
                refreshToken={backlogRefresh}
                selectedId={selectedId}
                onSelect={id => setSelectedId(id)}
                onMutate={() => setBacklogRefresh(n => n + 1)}
              />
            ) : nav === 'agents' ? (
              <ChatsView onSelectTask={openChatTask} onOpenQuestions={() => { setNav('questions'); setSelectedId(null) }}
                focus={agentsFocus} onFocusHandled={clearAgentsFocus} />
            ) : nav === 'questions' ? (
              <QuestionsView onSelectTask={id => setSelectedId(id)} onOpenConversation={(agentPath, conversationId) => { setAgentsFocus({ agentPath, conversationId }); setNav('agents'); setSelectedId(null) }} />
            ) : nav === 'reading' ? (
              <ReadingView
                selectedId={selectedId}
                onSelect={id => setSelectedId(id)}
                onMutate={() => { setReadingRefresh(n => n + 1); load(date, true) }}
                refreshToken={readingRefresh}
              />
            ) : nav === 'project' ? (
              <ProjectDashboardView
                selectedId={selectedId}
                onSelect={id => setSelectedId(id)}
                onMutate={() => load(date, true)}
                onOpenAgent={(agentPath, conversationId) => { setAgentsFocus({ agentPath, conversationId }); setNav('agents'); setSelectedId(null) }}
              />
            ) : (
              <>
                <div className="tasks-tabs" role="tablist" aria-label="Task lists">
                  <button type="button" role="tab" aria-selected={tasksTab === 'priority'} className={`tasks-tab${tasksTab === 'priority' ? ' is-on' : ''}`} onClick={() => setTasksTab('priority')}>Priority</button>
                  <button type="button" role="tab" aria-selected={tasksTab === 'background'} className={`tasks-tab${tasksTab === 'background' ? ' is-on' : ''}`} onClick={() => setTasksTab('background')}>
                    Background{activeAgentCount > 0 && <span className="tasks-tab-count">{activeAgentCount} running</span>}
                  </button>
                </div>
                {tasksTab === 'priority' && loading && <div style={{ color: 'var(--muted)', padding: '40px', textAlign: 'center' }}>Loading…</div>}
                {tasksTab === 'priority' && !loading && apiError && (
                  <div style={{ padding: '40px', color: '#e55', fontFamily: 'monospace', fontSize: 13 }}>
                    <div style={{ marginBottom: 8, fontWeight: 600 }}>Could not load tasks</div>
                    <div style={{ marginBottom: 12, opacity: 0.8 }}>Error: {apiError}</div>
                    <button onClick={() => load(date)} style={{ padding: '6px 14px', cursor: 'pointer' }}>Retry</button>
                  </div>
                )}
                {tasksTab === 'background' && (
                  <CodeAgentsView
                    onOpenChat={(agentPath, conversationId) => { setAgentsFocus({ agentPath, conversationId }); setNav('agents'); setSelectedId(null) }}
                    selectedId={selectedId}
                    onSelect={id => setSelectedId(id)}
                    onMutate={() => { setCodeRefresh(n => n + 1); load(date, true) }}
                    refreshToken={codeRefresh}
                  />
                )}
                {tasksTab === 'priority' && !loading && !apiError && taskData && (
                  <TaskList
                    data={taskData}
                    view="priority"
                    selectedId={selectedId}
                    onSelect={id => setSelectedId(id)}
                    onMeetingOpen={id => setMeetingId(id)}
                    onMutate={() => load(date, true)}
                  />
                )}
              </>
            )}
            </ViewBoundary>
          </div>

          <DetailPanel
            taskId={selectedId}
            onClose={() => setSelectedId(null)}
            onMutate={() => {
              if (nav === 'backlog') setBacklogRefresh(n => n + 1)
              else if (nav === 'priority' && tasksTab === 'background') setCodeRefresh(n => n + 1)
              else if (nav === 'reading') setReadingRefresh(n => n + 1)
              else load(date, true)
            }}
            onDelete={() => {
              setSelectedId(null)
              if (nav === 'backlog') setBacklogRefresh(n => n + 1)
              else if (nav === 'priority' && tasksTab === 'background') setCodeRefresh(n => n + 1)
              else if (nav === 'reading') setReadingRefresh(n => n + 1)
              else load(date, true)
            }}
            onSelectTask={id => setSelectedId(id)}
            terminalOpen={terminalMode !== 'closed'}
            onPreview={path => path.endsWith('.md') ? setMdPath(path) : setPreviewPath(path)}
            onRunInTerminal={cmd => openTerminal({ command: cmd, title: 'Task terminal' })}
          />
        </div>

        <Terminal
          mode={terminalMode}
          onClose={() => setTerminalMode('closed')}
          onToggleFullscreen={() => setTerminalMode(m => m === 'fullscreen' ? 'docked' : 'fullscreen')}
          pendingLaunch={terminalLaunch}
          onCommandConsumed={() => setTerminalLaunch(null)}
          floatOverlay={!!(mdPath || previewPath)}
        />
      </div>

      <CreateTask
        open={createOpen}
        defaultDate={date}
        onClose={() => setCreateOpen(false)}
        onCreated={id => { load(date); setSelectedId(id) }}
      />
      {previewPath && (
        <EmailPreview
          filePath={previewPath}
          onClose={() => closeOverlay(() => setPreviewPath(null))}
          terminalOpen={terminalMode !== 'closed'}
          onTerminalToggle={(fp) => toggleTerminal(terminalLaunchForFile(fp))}
          onChatWithDoc={chatWithDoc}
        />
      )}
      {mdView}
      <JustAnsweredReason />
      <UpdateBanner status={updateStatus} onDismiss={() => setUpdateStatus(null)} />
      {shortcutsOpen && <ShortcutsHelp onClose={() => setShortcutsOpen(false)} />}
    </div>
    </ContextsProvider>
  )
}

/** `fullWidth`: the all-servers views have no sidebar for the banner to sit beside. */
function UpdateBanner({ status, onDismiss, fullWidth = false }: { fullWidth?: boolean; status: { status: string; version?: string; percent?: number; message?: string } | null; onDismiss: () => void }) {
  if (!status) return null

  const { status: s, version, percent, message } = status

  const bg: Record<string, string> = {
    checking: 'var(--surface2)',
    'not-available': 'var(--surface2)',
    available: 'var(--surface2)',
    downloading: 'var(--surface2)',
    downloaded: '#1a6b3c',
    error: '#6b2a1a',
  }

  let text = ''
  if (s === 'checking') text = 'Checking for updates…'
  else if (s === 'not-available') text = `Up to date${version ? ` (v${version})` : ''}`
  else if (s === 'available') text = `Update v${version} available`
  else if (s === 'downloading') text = `Downloading update… ${percent ?? 0}%`
  else if (s === 'downloaded') text = `v${version} ready to install`
  else if (s === 'error') text = message ?? 'Update check failed'

  const canDismiss = s === 'not-available' || s === 'error' || s === 'available' || s === 'downloaded'

  return (
    <div style={{
      position: 'fixed',
      bottom: 0,
      left: fullWidth ? 0 : 160,
      right: 0,
      height: 32,
      background: bg[s] ?? 'var(--surface2)',
      borderTop: '1px solid var(--border)',
      display: 'flex',
      alignItems: 'center',
      padding: '0 12px',
      gap: 8,
      fontSize: 12,
      color: 'var(--text)',
      zIndex: 9999,
    }}>
      {s === 'checking' && (
        <span style={{ width: 12, height: 12, border: '2px solid var(--muted)', borderTopColor: 'var(--text)', borderRadius: '50%', display: 'inline-block', animation: 'agent-spin 0.7s linear infinite' }} />
      )}
      {s === 'downloading' && (
        <div style={{ width: 80, height: 4, background: 'var(--border)', borderRadius: 2, overflow: 'hidden' }}>
          <div style={{ width: `${percent ?? 0}%`, height: '100%', background: 'var(--accent, #4a9eff)', transition: 'width 0.3s' }} />
        </div>
      )}
      <span style={{ flex: 1 }}>{text}</span>
      {s === 'available' && (
        <button
          onClick={() => (window as any).electronAPI?.downloadUpdate?.()}
          style={{ fontSize: 11, padding: '2px 10px', cursor: 'pointer', borderRadius: 4, background: 'var(--accent, #4a9eff)', color: '#fff', border: 'none' }}
        >
          Download
        </button>
      )}
      {s === 'downloaded' && (
        <button
          onClick={() => (window as any).electronAPI?.installUpdate?.()}
          style={{ fontSize: 11, padding: '2px 10px', cursor: 'pointer', borderRadius: 4, background: '#2d9e5f', color: '#fff', border: 'none' }}
        >
          Restart &amp; Install
        </button>
      )}
      {canDismiss && (
        <button
          onClick={onDismiss}
          style={{ fontSize: 11, padding: '2px 6px', cursor: 'pointer', borderRadius: 4, background: 'transparent', color: 'var(--muted)', border: 'none', lineHeight: 1 }}
          aria-label="Dismiss"
        >
          ✕
        </button>
      )}
    </div>
  )
}
