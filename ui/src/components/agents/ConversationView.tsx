import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import {
  closeConversation, conversationHome, conversationPeer, currentServerInstance, fetchConversationChat, fetchConversationQuestions, fetchConversationQuestionsOn, listTerminalSessions, onQuestionsChanged, openConversationTerminal,
  pauseConversation, reopenConversation, resumeConversationSession, sendConversationMessage, subscribeServerEvents, updateConversation,
  type ChatItem, type ConversationChat, type DirectoryAgent, type QalatraInstance, type Question, type ResumeChoice, type TerminalSession, type ToolCall,
} from '../../api'
import AgentAvatar from './AgentAvatar'
import ChatMarkdown, { LinkedText, type OpenPath } from './ChatMarkdown'
import { openChatPath } from './openChatPath'
import { ConversationBadge } from './ConversationList'
import LiveQuestionCard from './LiveQuestionCard'
import ConversationTasks from './ConversationTasks'
import ChatQuestions from './ChatQuestions'
import { listServers } from './servers'
import ChatComposer from './ChatComposer'
import LocationBadge from './LocationBadge'
import { profileLabel, runtimeLabel } from './useServerRuntimes'
import { splitAttachments } from './chatAttachments'
import { relativeTime } from './useAgentWorkspace'
import FindBar from '../FindBar'
import { isFindKey, TERMINAL_FIND_EVENT } from '../findKey'

const ServerTerminal = lazy(() => import('../ServerTerminal'))

interface Props {
  conversationId: string
  agent: DirectoryAgent
  onBack: () => void
  /**
   * Open a task. `on` is the server that holds it when that is not the one the app is on; the
   * conversation id lets the caller land on this chat there.
   */
  onSelectTask?: (taskId: string, on?: QalatraInstance, conversationId?: string) => void
  /** Text of the back link; the agent's name by default. */
  backLabel?: string
  /** Open the agent's page (avatar click). */
  onOpenAgent?: (agentPath: string) => void
}

const PAGE = 150

/** Servers store SQLite ("2026-12-07 13:48:37", UTC) or ISO times; compare them as instants. */
const askedAt = (q: Question) => Date.parse(q.created_at.includes('T') ? q.created_at : `${q.created_at.replace(' ', 'T')}Z`)

/** One conversation: the chat (from Claude's transcript), its questions, a composer, and the raw terminal. */
export default function ConversationView({ conversationId, agent, onBack, onSelectTask: selectTask, backLabel, onOpenAgent }: Props) {
  const onSelectTask = selectTask ? (taskId: string, on?: QalatraInstance) => selectTask(taskId, on, conversationId) : undefined
  const back = backLabel ?? agent.name
  // Set when this chat runs on another server than the one the app is on (a laptop copy, or All chats).
  const home = conversationHome(conversationId)
  const [chat, setChat] = useState<ConversationChat | null>(null)
  const [items, setItems] = useState<ChatItem[]>([])
  const [start, setStart] = useState(0)
  const [questions, setQuestions] = useState<Question[]>([])
  // The same chat's questions on other connected servers (where the agent's MCP may point).
  const [elsewhere, setElsewhere] = useState<Question[]>([])
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [linkNotice, setLinkNotice] = useState<string | null>(null)
  const openPath = useCallback<OpenPath>(path => {
    void openChatPath(path, home).then(msg => {
      setLinkNotice(msg)
      if (msg) window.setTimeout(() => setLinkNotice(n => (n === msg ? null : n)), 6000)
    })
  }, [home])
  const [view, setView] = useState<'chat' | 'terminal'>('chat')
  const [terminal, setTerminal] = useState<TerminalSession | null>(null)
  const [editingTitle, setEditingTitle] = useState(false)
  const [closeMenu, setCloseMenu] = useState(false)
  const [showTasks, setShowTasks] = useState(false)

  const scroller = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  const itemsRef = useRef<ChatItem[]>([])
  itemsRef.current = items
  const [atBottom, setAtBottom] = useState(true)
  const terminalPane = useRef<HTMLDivElement>(null)

  const conv = chat?.conversation ?? null
  const cli = runtimeLabel(conv?.runtime)
  const active = conv ? conv.state === 'working' || conv.state === 'live' || conv.closing : false
  // Turns run headless, one process per message, so there is no terminal to show. The tab is for
  // Live, or for a terminal still running after the chat was switched back to Turns.
  const hasTerminal = !!conv && (conv.mode === 'live' || conv.live_running)
  useEffect(() => { if (conv && !hasTerminal && view === 'terminal') setView('chat') }, [conv, hasTerminal, view])

  // First load: the newest page. Later: everything from the last item on (it may have grown).
  const load = useCallback(async (mode: 'initial' | 'poll' = 'poll') => {
    try {
      const current = itemsRef.current
      const fromIndex = mode === 'poll' && current.length ? current[current.length - 1].index : null
      const next = await fetchConversationChat(conversationId, fromIndex != null ? { after: fromIndex } : { limit: PAGE })
      setChat(next)
      setError(null)
      if (fromIndex == null) {
        setItems(next.transcript.items)
        setStart(next.transcript.start)
      } else if (next.transcript.total < fromIndex) {
        // The transcript was replaced (rare): start over.
        const fresh = await fetchConversationChat(conversationId, { limit: PAGE })
        setChat(fresh); setItems(fresh.transcript.items); setStart(fresh.transcript.start)
      } else {
        setItems(prev => [...prev.filter(i => i.index < fromIndex), ...next.transcript.items])
      }
      setQuestions(await fetchConversationQuestions(conversationId, { sessionId: next.conversation.session_id }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [conversationId])

  useEffect(() => {
    setItems([]); setChat(null); setStart(0); stickToBottom.current = true
    void load('initial')
  }, [load])

  // Poll fast while something runs, slowly otherwise; the event stream nudges in between.
  useEffect(() => {
    // Fast while Claude waits at a prompt too, so an answer given in the terminal clears it here.
    const fast = active || !!conv?.waiting_prompt
    const t = setInterval(() => void load('poll'), fast ? 2000 : 12000)
    return () => clearInterval(t)
  }, [active, conv?.waiting_prompt, load])
  useEffect(() => {
    let unsub = () => {}
    try {
      unsub = subscribeServerEvents(e => {
        if (e.type === 'question:changed' || (e.type === 'conversation:changed' && (!e.conversationId || e.conversationId === conversationId))) void load('poll')
      })
    } catch { /* polling covers it */ }
    return () => unsub()
  }, [conversationId, load])

  // Look on the other servers every 15 s, and at once when a question changes anywhere.
  const sessionId = conv?.session_id ?? null
  useEffect(() => {
    setElsewhere([])
    let live = true
    const look = async () => {
      try {
        const own = new Set([(home ?? await currentServerInstance()).url, conversationPeer(conversationId)?.url])
        const others = (await listServers()).filter(s => !own.has(s.url))
        if (!others.length) return
        const found = await fetchConversationQuestionsOn(others, conversationId, { sessionId })
        if (live) setElsewhere(found)
      } catch { /* the next look retries */ }
    }
    void look()
    const t = setInterval(() => void look(), 15000)
    const unsub = onQuestionsChanged(() => void look())
    return () => { live = false; clearInterval(t); unsub() }
  }, [conversationId, home, sessionId])

  // Keep the view pinned to the newest message unless the user scrolled up to read.
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [items, questions, chat?.pending.length])

  function onScroll() {
    const el = scroller.current
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stickToBottom.current = near
    setAtBottom(near)
  }

  function jumpToLatest() {
    const el = scroller.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    stickToBottom.current = true
    setAtBottom(true)
  }

  // ⌘F: the chat's find bar, or the terminal's when the Terminal tab is showing.
  const find = useChatFind(scroller, [items, chat, questions])
  const { show: showFind, hide: hideFind } = find
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isFindKey(e)) return
      // A focused terminal opens its own bar (ServerTerminal); elsewhere this view decides.
      if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return
      e.preventDefault()
      if (view === 'terminal') terminalPane.current?.querySelector('.server-terminal-wrap')?.dispatchEvent(new Event(TERMINAL_FIND_EVENT))
      else showFind()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [view, showFind])
  useEffect(() => { if (view !== 'chat') hideFind() }, [view, hideFind])

  async function loadEarlier() {
    const el = scroller.current
    const before = el ? el.scrollHeight - el.scrollTop : 0
    try {
      const page = await fetchConversationChat(conversationId, { before: start, limit: PAGE })
      setItems(prev => [...page.transcript.items, ...prev])
      setStart(page.transcript.start)
      // Keep the reader's place after prepending.
      requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - before })
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    }
  }

  async function act(name: string, fn: () => Promise<unknown>) {
    setBusy(name); setActionError(null)
    try { await fn(); await load('poll') } catch (e) { setActionError(e instanceof Error ? e.message : String(e)) } finally { setBusy(null) }
  }

  async function showTerminal() {
    setView('terminal')
    if (terminal && conv?.live_running && conv.live_terminal_id === terminal.id) return
    await act('terminal', async () => {
      const id = await openConversationTerminal(conversationId)
      const status = await listTerminalSessions(home)
      setTerminal(status.sessions.find(s => s.id === id) ?? null)
    })
  }

  const allQuestions = useMemo(() => {
    const seen = new Set<string>()
    return [...questions, ...elsewhere]
      .filter(q => !seen.has(q.id) && !!seen.add(q.id))
      .sort((a, b) => askedAt(a) - askedAt(b))
  }, [questions, elsewhere])
  const openQuestions = allQuestions.filter(q => q.status === 'open')

  if (error && !chat) {
    return <div className="aw-page"><button type="button" className="aw-back aw-conv-back" onClick={onBack}>‹ {back}</button><div className="aw-error" role="alert">Could not load this conversation: {error}</div></div>
  }
  if (!chat || !conv) return <div className="aw-page"><button type="button" className="aw-back aw-conv-back" onClick={onBack}>‹ {back}</button><div className="aw-empty">Loading…</div></div>

  const closed = conv.state === 'closed'

  /** The folder's sessions to resume, this chat's own marked and offered first. */
  function resumeRows(choices: ResumeChoice[]) {
    const primary = choices.find(c => c.this_chat)?.session_id ?? choices[0]?.session_id
    return (
      <>
        <span className="aw-small">Resume a session in this folder:</span>
        {choices.map((s, i) => (
          <div key={s.session_id} className="aw-resume-row">
            <div className="aw-resume-main">
              <div className="aw-resume-title">
                {s.title ?? 'Untitled session'}
                {s.this_chat ? <span className="aw-resume-tag">This chat</span> : i === 0 && <span className="aw-resume-tag">Latest</span>}
              </div>
              <div className="aw-dim aw-small">{s.account} account · {relativeTime(s.last_activity_at)} · {s.session_id.slice(0, 8)}</div>
              {s.preview && <div className="aw-resume-preview">{s.preview.role === 'user' ? 'You: ' : ''}{s.preview.text}</div>}
            </div>
            <button type="button" className={`aw-btn ${s.session_id === primary ? 'primary' : 'soft'}`} disabled={busy !== null}
              onClick={() => void act('resume', () => resumeConversationSession(conversationId, s.session_id))}>
              {busy === 'resume' ? 'Resuming…' : 'Resume'}
            </button>
          </div>
        ))}
      </>
    )
  }

  return (
    <div className="aw-conv-page" style={{ '--hue': agent.hue } as CSSProperties}>
      <header className="aw-conv-head">
        <button type="button" className="aw-back aw-conv-back" onClick={onBack}>‹ {back}</button>
        <div className="aw-conv-head-row">
          {onOpenAgent
            ? <button type="button" className="aw-avatar-btn" title={`Open ${agent.name}`} onClick={() => onOpenAgent(agent.path)}>
                <AgentAvatar initials={agent.initials} hue={agent.hue} image={agent.avatar} size={44} />
              </button>
            : <AgentAvatar initials={agent.initials} hue={agent.hue} image={agent.avatar} size={44} />}
          <div className="aw-conv-head-main">
            {editingTitle
              ? <TitleEditor initial={conv.title ?? ''} onDone={async t => { setEditingTitle(false); if (t !== (conv.title ?? '')) await act('title', () => updateConversation(conv.id, { title: t || null })) }} />
              : <button type="button" className="aw-conv-h1" title="Rename" onClick={() => setEditingTitle(true)}>{conv.title || 'New conversation'}</button>}
            <div className="aw-conv-head-meta">
              <ConversationBadge c={conv} />
              <LocationBadge on={home} />
              {conv.claude_profile && <span className="aw-chip">Claude · {profileLabel(conv.claude_profile)}</span>}
              {conv.runtime && conv.runtime !== 'claude' && <span className="aw-chip" title={`This chat runs ${cli}${conv.model ? ` (${conv.model})` : ''}`}>{cli}{conv.model ? ` · ${conv.model.split('/').pop()}` : ''}</span>}
              {/* OpenCode chats run one turn per message; there is no Live terminal for them. */}
              {conv.runtime !== 'opencode' && <div className="aw-segmented small" role="radiogroup" aria-label="Mode">
                <button type="button" role="radio" aria-checked={conv.mode === 'turns'} className={conv.mode === 'turns' ? 'is-on' : ''}
                  disabled={busy === 'mode'} onClick={() => conv.mode !== 'turns' && void act('mode', () => updateConversation(conv.id, { mode: 'turns' }))}>Turns</button>
                <button type="button" role="radio" aria-checked={conv.mode === 'live'} className={conv.mode === 'live' ? 'is-on' : ''}
                  disabled={busy === 'mode'} onClick={() => conv.mode !== 'live' && void act('mode', () => updateConversation(conv.id, { mode: 'live' }))}>Live</button>
              </div>}
              <button type="button" className={`aw-chip aw-chip-btn${showTasks ? ' is-on' : ''}`} aria-expanded={showTasks}
                title="Tasks the agent created in this conversation" onClick={() => setShowTasks(s => !s)}>
                ☑ {conv.task_count ? `${conv.open_task_count} open · ${conv.task_count} tasks` : 'Tasks'}
              </button>
              {conv.linked_task_id && (
                <button type="button" className="aw-chip aw-chip-btn" onClick={() => onSelectTask?.(conv.linked_task_id!, home)}>↳ {conv.linked_task_title ?? 'Linked task'}</button>
              )}
              <span className="aw-dim aw-small">{relativeTime(conv.last_activity_at)}</span>
            </div>
          </div>
          <div className="aw-conv-actions">
            {hasTerminal && (
              <div className="aw-segmented" role="tablist" aria-label="View">
                <button type="button" role="tab" aria-selected={view === 'chat'} className={view === 'chat' ? 'is-on' : ''} onClick={() => setView('chat')}>Chat</button>
                <button type="button" role="tab" aria-selected={view === 'terminal'} className={view === 'terminal' ? 'is-on' : ''}
                  disabled={busy === 'terminal' || closed} onClick={() => void showTerminal()}
                  title={`The raw ${cli} terminal on this same session`}>Terminal</button>
              </div>
            )}
            {(conv.state === 'working' || conv.state === 'live' || conv.closing) && (
              <button type="button" className="aw-btn soft" disabled={busy === 'pause'} title="Stop what's running. Nothing restarts until you send a message."
                onClick={() => void act('pause', () => pauseConversation(conv.id))}>❚❚ Pause</button>
            )}
            {closed
              ? <button type="button" className="aw-btn soft" disabled={busy === 'reopen'} onClick={() => void act('reopen', () => reopenConversation(conv.id))}>Reopen</button>
              : (
                <div className="aw-menu-wrap">
                  {/* Once Close has started, the chat closes itself as soon as the agent says nothing is
                      left open, however many messages that takes; the button then closes at once. */}
                  <button type="button" className="aw-btn soft" disabled={busy === 'close'}
                    title={conv.closing
                      ? 'Closing: this chat closes by itself as soon as the agent says nothing is left open. Click to close it now.'
                      : "Runs the agent's wrap-up routine; closes when nothing is left open"}
                    onClick={() => void act('close', () => closeConversation(conv.id, conv.closing ? { force: true } : undefined))}>
                    {conv.closing ? 'Closing… Close now' : 'Close'}
                  </button>
                  <button type="button" className="aw-btn soft aw-menu-caret" aria-label="More close options" aria-expanded={closeMenu} onClick={() => setCloseMenu(m => !m)}>▾</button>
                  {closeMenu && (
                    <div className="aw-menu" role="menu">
                      {conv.closing
                        ? (
                          <button type="button" role="menuitem" onClick={() => { setCloseMenu(false); void act('close', () => updateConversation(conv.id, { closing: false })) }}>
                            Don't close: keep this chat open
                          </button>
                        )
                        : (
                          <button type="button" role="menuitem" onClick={() => { setCloseMenu(false); void act('close', () => closeConversation(conv.id, { force: true })) }}>
                            Close now, without the wrap-up
                          </button>
                        )}
                    </div>
                  )}
                </div>
              )}
          </div>
        </div>
        {actionError && <div className="aw-error" role="alert">{actionError}</div>}
        {showTasks && <ConversationTasks conv={conv} onSelectTask={onSelectTask} onClose={() => setShowTasks(false)} />}
        {view === 'chat' && (
          <ChatQuestions questions={openQuestions} conversationId={conversationId} agentName={agent.name} initials={agent.initials} hue={agent.hue}
            onChanged={() => void load('poll')} />
        )}
      </header>

      {view === 'terminal' ? (
        <div className="aw-conv-terminal" ref={terminalPane}>
          {terminal
            ? (
              <Suspense fallback={<div className="aw-empty">Loading terminal…</div>}>
                <ServerTerminal session={terminal} instance={home} className="ide-terminal-xterm" />
              </Suspense>
            )
            : <div className="aw-empty">{busy === 'terminal' ? `Starting ${cli}…` : 'No terminal.'}</div>}
          <div className="aw-dim aw-small aw-conv-terminal-note">
            Same session as the chat. While this terminal runs, messages from the chat are typed into it. Pause stops it.
          </div>
        </div>
      ) : (
        <>
          <div className="aw-chat-frame">
          {find.open && (
            <FindBar
              query={find.query}
              onQuery={find.setQuery}
              current={find.current}
              total={find.query ? find.total : null}
              onNext={() => find.step(1)}
              onPrev={() => find.step(-1)}
              onClose={find.hide}
              focusKey={find.focusKey}
              extra={start > 0 ? (
                <button type="button" className="find-bar-link" title="Find searches the messages loaded so far"
                  onClick={() => void loadEarlier()}>Load earlier</button>
              ) : undefined}
            />
          )}
          <div className="aw-chat" ref={scroller} onScroll={onScroll}>
            {start > 0 && (
              <button type="button" className="aw-btn ghost aw-self-center" onClick={() => void loadEarlier()}>Load earlier ({start} more)</button>
            )}
            {chat.live_question && (
              <LiveQuestionCard key={chat.live_question.id} conversationId={conversationId} question={chat.live_question}
                onAnswered={() => void load('poll')} onOpenTerminal={() => void showTerminal()} />
            )}
            {chat.live_screen && (
              <div className="aw-problem aw-live-screen" role="status">
                <strong>
                  {chat.live_screen.reason === 'prompt' ? `${cli} is waiting for you in the terminal.`
                    : chat.live_screen.reason === 'no_claude' ? `${cli} isn’t running in this conversation’s terminal.`
                    : chat.live_screen.reason === 'not_started' ? `${cli}’s terminal is waiting for you.`
                    : `${cli} hasn’t picked up your message.`}
                </strong>
                <span className="aw-dim aw-small">
                  {chat.live_screen.reason === 'no_claude'
                    ? (chat.live_resume?.length ? 'It exited to the shell. Messages can’t reach it until it runs again.' : 'It may have exited or stopped at a prompt. This is what the terminal shows:')
                    : chat.live_screen.reason === 'prompt' ? 'It stopped at a prompt that only the terminal can answer:'
                    : 'It may be asking something in the terminal. This is what it shows:'}
                </span>
                {chat.live_screen.reason === 'no_claude' && chat.live_resume && chat.live_resume.length > 0 ? (
                  <div className="aw-resume-list">
                    {resumeRows(chat.live_resume)}
                    <details className="aw-resume-screen">
                      <summary className="aw-dim aw-small">What the terminal shows</summary>
                      <pre>{chat.live_screen.text}</pre>
                    </details>
                  </div>
                ) : (
                  <pre>{chat.live_screen.text}</pre>
                )}
                <button type="button" className="aw-btn soft aw-self-start" disabled={busy === 'terminal'} onClick={() => void showTerminal()}>Open terminal</button>
              </div>
            )}
            {items.length === 0 && chat.pending.length === 0 && !chat.live_screen && (
              <div className="aw-empty">
                {conv.session_started ? 'This session has no messages yet.' : `Say something to start talking to ${agent.name}.`}
              </div>
            )}
            {items.map(item => <ChatRow key={item.index} item={item} agentName={agent.name} onOpenPath={openPath} />)}
            {chat.pending.map(p => (
              <div key={p.job_id} className="aw-bubble-row is-user">
                <div className="aw-bubble user is-pending">
                  {p.text ? <span className="aw-pre">{p.kind === 'wrap_up' ? 'Wrap-up routine' : p.text}</span> : null}
                  <div className="aw-bubble-status">{p.status === 'queued' ? 'Queued' : p.status === 'sent' ? 'Sent to the terminal' : 'Starting…'}</div>
                </div>
              </div>
            ))}
            {conv.state === 'working' && (
              <div className="aw-typing"><span className="aw-spin" aria-hidden="true" /> {agent.name} is working…</div>
            )}
            {chat.last_problem && !active && (
              <div className="aw-problem" role="alert">
                <strong>The last turn {chat.last_problem.status === 'timed_out' ? 'timed out' : chat.last_problem.status === 'orphaned' ? 'was interrupted' : 'failed'}.</strong>
                <pre>{chat.last_problem.message}</pre>
                <span className="aw-dim aw-small">Send another message to continue; the session is kept.</span>
              </div>
            )}
            {conv.state === 'ended' && (
              <div className="aw-problem" role="status">
                <strong>The terminal ended.</strong>
                <span className="aw-dim aw-small">
                  It stopped without being paused or closed{endedAgo(conv.live_ended_at)}: it may have
                  exited, crashed, or {cli} was quit in it. The session is kept. Resume picks it up where it left off, and so does
                  sending a message.
                </span>
                <button type="button" className="aw-btn soft aw-self-start" disabled={busy === 'terminal'} onClick={() => void showTerminal()}>Resume</button>
                {chat.live_resume && chat.live_resume.length > 0 && (
                  <details className="aw-resume-list" open={!chat.live_resume.some(r => r.this_chat)}>
                    <summary className="aw-dim aw-small">Resume a different session</summary>
                    {resumeRows(chat.live_resume)}
                  </details>
                )}
              </div>
            )}
          </div>
          </div>
          {linkNotice && <div className="aw-link-notice" role="status">{linkNotice}</div>}
          <div className="aw-chat-jumps">
            {!atBottom && <button type="button" className="aw-pill-btn" onClick={jumpToLatest}>↓ Latest</button>}
          </div>
          <ChatComposer
            conversationId={conv.id}
            agentName={agent.name}
            hint={composerHint(conv.state, conv.mode, conv.live_running, cli)}
            onSend={text => act('send', () => sendConversationMessage(conv.id, text)).then(() => { stickToBottom.current = true })}
            busy={busy === 'send'}
          />
        </>
      )}
    </div>
  )
}

/** " (5m ago)" / " (just now)" for the ended notice; empty when the time isn't known yet. */
function endedAgo(iso: string | null | undefined): string {
  const when = relativeTime(iso)
  return when ? ` (${when === 'now' ? 'just now' : `${when} ago`})` : ''
}

function composerHint(state: string, mode: string, live: boolean, cli: string): string {
  if (state === 'closed') return 'Sending reopens this conversation.'
  if (live) return 'Goes straight into the running session, even mid-turn.'
  if (state === 'working') return 'Waits until the current turn finishes, then runs.'
  return mode === 'live' ? `Starts ${cli} on this session with your message.` : 'Runs one turn with your message, then stops.'
}

function UserText({ text, onOpenPath }: { text: string; onOpenPath: OpenPath }) {
  const { body, paths } = splitAttachments(text)
  return (
    <>
      {body && <LinkedText text={body} onOpenPath={onOpenPath} />}
      {paths.length > 0 && (
        <div className="aw-attach-row in-bubble">
          {paths.map(p => <span key={p} className="aw-attach-chip" title={p}>📎 <span className="aw-attach-name">{p.split('/').pop()}</span></span>)}
        </div>
      )}
    </>
  )
}

/**
 * What the person chose, without the instructions Qalatra added for the agent. A message approval's
 * delivery (server/conversations.js answerDeliveryMessage) carries the approved text in
 * <message_text> tags or the change request after "What to change:".
 */
function answerShown(rest: string): string {
  const sent = /^([^.]+)\.[\s\S]*?<message_text>\n([\s\S]*)\n<\/message_text>$/.exec(rest)
  if (sent) return `${sent[1]}:\n${sent[2]}`
  const change = /^([^.]+)\. Send nothing yet\.[\s\S]*?What to change: ([\s\S]*)$/.exec(rest)
  if (change) return `${change[1]}: ${change[2]}`
  const skip = /^(.+)\. Do not send it\.$/.exec(rest)
  return skip ? skip[1] : rest
}

const ANSWER_RE = /^Answer to your question “([^”]*)” \(question [^)]+\): ([\s\S]*)$/

const ChatRow = ({ item, agentName, onOpenPath }: { item: ChatItem; agentName: string; onOpenPath: OpenPath }) => {
  if (item.kind === 'user') {
    // An answer Qalatra delivered for you (server/conversations.js answerDeliveryMessage).
    const answer = ANSWER_RE.exec(item.text)
    return (
      <div className="aw-bubble-row is-user">
        <div className="aw-bubble user">
          {answer
            ? <><div className="aw-bubble-status">Answered “{answer[1]}”</div><span className="aw-pre">{answerShown(answer[2])}</span></>
            : <UserText text={item.text} onOpenPath={onOpenPath} />}
        </div>
      </div>
    )
  }
  if (item.kind === 'assistant') {
    return (
      <div className="aw-bubble-row">
        <div className="aw-bubble agent" aria-label={`${agentName} said`}><ChatMarkdown text={item.text} onOpenPath={onOpenPath} /></div>
      </div>
    )
  }
  if (item.kind === 'compact') {
    return <div className="aw-compact"><span>The conversation was compacted here; older context is summarised.</span></div>
  }
  if (item.kind === 'tools') return <ToolRun calls={item.calls} />
  return null
}

function ToolRun({ calls }: { calls: ToolCall[] }) {
  const [open, setOpen] = useState(false)
  const failed = calls.filter(c => c.ok === false).length
  const headline = useMemo(() => {
    const counts = new Map<string, number>()
    for (const c of calls) {
      const verb = c.summary.split(' ')[0]
      counts.set(verb, (counts.get(verb) ?? 0) + 1)
    }
    if (calls.length === 1) return calls[0].summary
    const first = calls[calls.length - 1].summary
    return `${calls.length} actions · ${first}${counts.size > 1 ? ' …' : ''}`
  }, [calls])
  return (
    <div className={`aw-tools${open ? ' is-open' : ''}`}>
      <button type="button" className="aw-tools-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="aw-tools-caret">{open ? '▾' : '▸'}</span>
        <span className="aw-tools-text">{headline}</span>
        {failed > 0 && <span className="aw-tools-fail">{failed} failed</span>}
      </button>
      {open && (
        <ul className="aw-tools-list">
          {calls.map((c, i) => (
            <li key={i} className={c.ok === false ? 'is-fail' : ''}>
              <span aria-hidden="true">{c.ok === false ? '✗' : c.ok ? '✓' : '·'}</span> {c.summary}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function TitleEditor({ initial, onDone }: { initial: string; onDone: (title: string) => void }) {
  const [value, setValue] = useState(initial)
  return (
    <input
      className="aw-input aw-title-input"
      autoFocus
      value={value}
      aria-label="Conversation title"
      onChange={e => setValue(e.target.value)}
      onBlur={() => onDone(value.trim())}
      onKeyDown={e => {
        if (e.key === 'Enter') onDone(value.trim())
        if (e.key === 'Escape') onDone(initial)
      }}
    />
  )
}

/**
 * Find in the chat: matches in the rendered messages are painted with the CSS Custom Highlight API
 * (no DOM changes, so React's tree is untouched), and the current one is scrolled into view. It
 * searches what is loaded; older messages come in with Load earlier.
 */
function useChatFind(root: RefObject<HTMLDivElement | null>, deps: unknown[]) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [focusKey, setFocusKey] = useState(0)
  const [ranges, setRanges] = useState<Range[]>([])
  const [current, setCurrent] = useState(0)
  const scrollNext = useRef(false)

  const show = useCallback(() => {
    const selected = window.getSelection()?.toString().trim()
    if (selected && !selected.includes('\n') && selected.length < 200) setQuery(selected)
    setOpen(true)
    setFocusKey(k => k + 1)
    scrollNext.current = true
  }, [])
  const hide = useCallback(() => { setOpen(false) }, [])

  // Recompute on every new query and whenever the chat's content changes.
  useEffect(() => {
    const el = root.current
    if (!open || !el || !query) { setRanges([]); return }
    const needle = query.toLowerCase()
    const found: Range[] = []
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      const hay = node.data.toLowerCase()
      for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
        const r = document.createRange()
        r.setStart(node, at)
        r.setEnd(node, at + needle.length)
        found.push(r)
      }
    }
    setRanges(found)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, ...deps])

  // A new query starts at the newest match (the bottom of the chat, where the reader usually is).
  useEffect(() => { scrollNext.current = true }, [query])
  useEffect(() => {
    setCurrent(c => {
      if (ranges.length === 0) return 0
      if (scrollNext.current) return ranges.length - 1
      return Math.min(c, ranges.length - 1)
    })
  }, [ranges])

  // Paint the matches and bring the current one into view.
  useEffect(() => {
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights
    const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight
    if (!registry || !HighlightCtor) return
    if (!open || ranges.length === 0) {
      registry.delete('chat-find'); registry.delete('chat-find-current')
      return
    }
    const cur = ranges[current]
    registry.set('chat-find', new HighlightCtor(...ranges.filter(r => r !== cur)))
    if (cur) registry.set('chat-find-current', new HighlightCtor(cur))
    if (cur && scrollNext.current) {
      scrollNext.current = false
      const el = root.current
      const box = cur.getBoundingClientRect()
      const view = el?.getBoundingClientRect()
      if (el && view && (box.top < view.top + 40 || box.bottom > view.bottom - 40)) {
        el.scrollTop += box.top - view.top - el.clientHeight / 2
      }
    }
  }, [open, ranges, current, root])
  useEffect(() => () => {
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights
    registry?.delete('chat-find'); registry?.delete('chat-find-current')
  }, [])

  const step = useCallback((by: number) => {
    if (ranges.length === 0) return
    scrollNext.current = true
    setCurrent(c => (c + by + ranges.length) % ranges.length)
  }, [ranges.length])

  return { open, query, setQuery, focusKey, current, total: ranges.length, show, hide, step }
}
