// Agents tab + Questions inbox endpoints (server/v1.js `agent-directory`, `agent-categories`,
// `questions`). Agent paths travel in query strings and bodies, never the URL path.

import type {
  AgentCategory, AgentDirectory, AgentProfilePatch, DirectoryAgent,
  OverrideReason, Question, QuestionAnswer, QuestionCounts,
  Conversation, ConversationChat, ConversationMode, ConversationRuntime, ConversationTask, FolderSession, LiveQuestionAnswer, QalatraInstance,
} from './types'
import {
  canRunLocally, conversationHome, conversationPeer, currentServerInstance, getActiveInstanceId, enc, httpJson, jsonRequest,
  localServerInstance, setConversationHome, v1,
} from './runtime'
import { getPlatform } from './platform'
import { createEmitter } from './emitter'

// Answering or dismissing a question here changes the counts at once; badges listen so they
// don't wait for their next poll.
const questionsChanged = createEmitter()
export function onQuestionsChanged(listener: () => void): () => void { return questionsChanged.on(listener) }

/** v1 on a given server, or on the one the app is on. */
function v1On(on: QalatraInstance | null | undefined, path: string, init: RequestInit = {}) {
  return on ? httpJson(on, `/api/v1${path}`, init) : v1(path, init)
}

/** A conversation's calls go to the server that runs it (see setConversationHome). */
function onConversation(id: string, path: string, init: RequestInit = {}) {
  return v1On(conversationHome(id), path, init)
}

// Questions listed from another server (a laptop chat's agent may report to either) are answered
// there.
const questionHomes = new Map<string, QalatraInstance>()

export async function fetchAgentDirectory(agentPath?: string, on?: QalatraInstance): Promise<AgentDirectory> {
  const q = agentPath ? `?agent_path=${encodeURIComponent(agentPath)}` : ''
  const data = await v1On(on, `/agent-directory${q}`, { method: 'GET' })
  // Offline or mid-reconnect a server can answer without a directory; fail like a network error.
  if (!data?.directory) throw new Error('No agent directory in the response')
  return data.directory
}

export interface AddAgentInput { path: string; name?: string; description?: string; coding?: boolean; create?: boolean }

/** Make a folder under the agents root an agent (writes agent.config if missing) and rescan. */
export async function addAgent(input: AddAgentInput): Promise<{ path: string; agent: DirectoryAgent | null; created_folder: boolean; wrote_config: boolean }> {
  const data = await v1('/agent-directory/agents', jsonRequest('POST', input))
  return data.added
}

export async function updateAgentProfile(agentPath: string, patch: AgentProfilePatch): Promise<DirectoryAgent> {
  const data = await v1('/agent-directory/profile', jsonRequest('PATCH', { ...patch, agent_path: agentPath }))
  return data.agent
}

export async function createAgentCategory(name: string): Promise<AgentCategory> {
  const data = await v1('/agent-categories', jsonRequest('POST', { name }))
  return data.category
}

export async function updateAgentCategory(id: string, patch: { name?: string; sort_order?: number; is_primary?: boolean }): Promise<AgentCategory> {
  const data = await v1(`/agent-categories/${enc(id)}`, jsonRequest('PATCH', patch))
  return data.category
}

export async function deleteAgentCategory(id: string): Promise<void> {
  await v1(`/agent-categories/${enc(id)}`, { method: 'DELETE' })
}

export function delegateBy(q: Pick<Question, 'answered_by'>): string | null {
  return q.answered_by?.startsWith('delegate:') ? q.answered_by.slice(9) || null : null
}

export function answerText(a: QuestionAnswer | null): string {
  return [a?.labels?.join(', '), a?.message_text ?? a?.text].filter(Boolean).join(' — ')
}

interface QuestionFilters {
  status?: string; agentPath?: string; limit?: number; decidedByToday?: string | null
  /** 'agents': only cards that are with another agent (the "With <agent>" section). Default: the person's. */
  audience?: 'agents'
}

/** Whether a card is with an agent and so out of the person's inbox. Older servers have none. */
export function withAgent(q: Pick<Question, 'addressed_to' | 'for_person'>): boolean {
  return !!q.addressed_to && q.for_person === false
}

/**
 * The line a card shows about who it is for: while it is with an agent, and once it has come back
 * to the person. Null for an ordinary card.
 */
export function addresseeNote(q: Pick<Question, 'addressed_to' | 'for_person' | 'returned_at' | 'return_reason' | 'return_note' | 'status'>): string | null {
  const to = q.addressed_to
  if (!to) return null
  if (withAgent(q)) return q.status === 'open' ? `For ${to}, not you. You can still answer it.` : `Was for ${to}`
  if (q.return_reason === 'handed') return `${to} handed this to you${q.return_note ? `: ${q.return_note}` : ''}`
  if (q.return_reason === 'overruled') return `Was with ${to}; you overruled the answer`
  if (q.returned_at) return `Waiting on ${to}: asked of ${to} and still unanswered, so it came to you`
  return null
}

/** Cards that are with agents, grouped by agent, names in alphabetical order. */
export function groupByAddressee<T>(items: T[], questionOf: (item: T) => Question): { name: string; items: T[] }[] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const q = questionOf(item)
    if (!withAgent(q)) continue
    const name = q.addressed_to!
    groups.set(name, [...(groups.get(name) ?? []), item])
  }
  return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, list]) => ({ name, items: list }))
}

/** Filter before limiting, using the viewer's local day even when a server runs on UTC. */
export async function fetchQuestionInbox(filters: QuestionFilters = {}, on?: QalatraInstance): Promise<{ questions: Question[]; delegates: string[] }> {
  const sp = new URLSearchParams()
  if (filters.decidedByToday) {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    sp.set('status', 'all')
    sp.set('decided_by', filters.decidedByToday)
    sp.set('decided_from', start.toISOString())
    sp.set('decided_before', end.toISOString())
  } else if (filters.status) sp.set('status', filters.status)
  if (filters.agentPath) sp.set('agent_path', filters.agentPath)
  if (filters.limit) sp.set('limit', String(filters.limit))
  if (filters.audience) sp.set('audience', filters.audience)
  const qs = sp.toString()
  const data = await v1On(on, `/questions${qs ? `?${qs}` : ''}`, { method: 'GET' })
  // Older servers ignore the date filter. Never mix their entire inbox into a delegate view.
  // They ignore `audience` too and would answer with the person's own inbox: a server that
  // understood echoes it back, and anything else has no cards with agents.
  const understood = !filters.audience || data.audience === filters.audience
  const questions: Question[] = (filters.decidedByToday && !data.delegates) || !understood ? [] : data.questions ?? []
  if (on) for (const q of questions) questionHomes.set(q.id, on)
  return { questions, delegates: data.delegates ?? [] }
}

export async function fetchQuestions(filters: QuestionFilters = {}, on?: QalatraInstance): Promise<Question[]> {
  return (await fetchQuestionInbox(filters, on)).questions
}

export async function overruleQuestion(id: string): Promise<Question> {
  const data = await v1On(questionHomes.get(id), `/questions/${enc(id)}/overrule`, jsonRequest('POST', {}))
  questionsChanged.emit()
  return data.question
}

export async function incidentJobLog(questionId: string, jobId: string): Promise<string> {
  const data = await v1On(questionHomes.get(questionId), '/agent-jobs/' + enc(jobId), { method: 'GET' })
  return data.job?.result || 'No log available.'
}

/**
 * A card Qalatra raised itself because an agent job failed, in the form the apps show with action
 * buttons. A card from a server that still offers "I'll fix it" is shown as an ordinary question.
 */
export function isIncidentCard(q: Pick<Question, 'agent_path' | 'options'>): boolean {
  return q.agent_path === 'qalatra:incidents' && !q.options.some(o => o.id === 'fix')
}

/** What a closed failed-job card says happened to it. */
export function incidentOutcome(q: Pick<Question, 'status' | 'answer' | 'answered_by'>): string {
  if (q.status === 'withdrawn') {
    return /closed/i.test(q.answer?.withdrawn_reason ?? '') ? 'Cleared: the work behind this card was closed' : 'Dismissed'
  }
  const by = q.answered_by?.startsWith('delegate:') ? ` by ${q.answered_by.slice(9)}` : ''
  const choice = q.answer?.choices?.[0]
  if (choice === 'dismiss') return `Dismissed${by}`
  if (choice === 'pause') return 'Heartbeat paused'
  if (choice === 'run_again') return `Run it again${by}: ${q.answer?.incident_result ?? 'asked for a new run'}`
  return answerText(q.answer) || 'Answered'
}

export interface JobIncident {
  id: string
  failure_class: string
  first_seen: string
  failures: number
  /** The person or an agent dismissed its card: still failing, but quiet until a job fails again. */
  dismissed_at?: string | null
  /** Why it closed without a successful run: its task or heartbeat was closed, or its folder is gone. */
  closed_reason?: string | null
  last_event: { title: string; box: string }
}

export async function openJobIncidents(on?: QalatraInstance): Promise<JobIncident[]> {
  const data = await v1On(on, '/incidents', { method: 'GET' })
  return data.incidents ?? []
}

export async function fetchQuestionCounts(on?: QalatraInstance): Promise<QuestionCounts> {
  const data = await v1On(on, '/questions/counts', { method: 'GET' })
  return data.counts
}

/**
 * `revision` is the one the card was showing when the person answered. The server refuses the
 * answer if the card has changed since (a new draft), so nobody approves words they have not seen.
 */
export async function answerQuestion(id: string, answer: { choices?: string[]; text?: string | null; revision?: number | null }): Promise<Question> {
  const on = questionHomes.get(id)
  const data = await v1On(on, `/questions/${enc(id)}/answer`, jsonRequest('POST', {
    choices: answer.choices ?? [], text: answer.text ?? null,
    ...(answer.revision != null ? { revision: answer.revision } : {}),
  }))
  const question: Question = data.question
  questionsChanged.emit()
  const final = (await forwardAnswer(question, on)) ?? question
  if (final.override_reason_allowed) for (const listener of [...overrideListeners]) listener(final)
  return final
}

/** The four one-tap reasons, in the order both apps show them. */
export const OVERRIDE_REASONS: { id: OverrideReason; label: string }[] = [
  { id: 'wrong_fact', label: 'Wrong fact' },
  { id: 'wrong_call', label: 'Wrong call' },
  { id: 'wording', label: 'Wording' },
  { id: 'preference', label: 'My preference' },
]

// An answer that went against the agent (an edit, a "no", a non-recommended option) was just
// given here. Lists usually drop the card at once, so one strip per app offers the reason.
const overrideListeners = new Set<(question: Question) => void>()
export function onOverrideAnswered(listener: (question: Question) => void): () => void {
  overrideListeners.add(listener)
  return () => { overrideListeners.delete(listener) }
}

/**
 * Why the owner edited, declined or overrode an answered card; null clears it. Stored beside the
 * answer only: the agent is not sent the answer again and the card stays answered. `revision` is
 * the draft the owner was looking at, so a reason never lands on a newer one.
 */
export async function setQuestionReason(id: string, reason: OverrideReason | null, revision?: number): Promise<Question> {
  const data = await v1On(questionHomes.get(id), `/questions/${enc(id)}/reason`, jsonRequest('POST', { reason, revision: revision ?? null }))
  questionsChanged.emit()
  return data.question
}

/**
 * A question asked from a chat that runs on another server than the one storing the question
 * (a laptop chat whose agent's MCP points at the cloud box) can't be typed in by that server, so
 * the app hands the answer to the server running the chat. Best effort: a closed or unknown chat
 * is left alone.
 */
async function forwardAnswer(q: Question, answeredOn: QalatraInstance | undefined): Promise<Question | null> {
  if (q.status !== 'answered' || q.delivered_at || !q.conversation_id) return null
  let home = conversationHome(q.conversation_id) ?? null
  if (!home) {
    // The app hasn't seen where this chat runs yet (answered from All questions before any chat list
    // loaded it). A chat whose question sits on another server runs on this computer, so try its
    // server: one without the chat answers 404 and nothing is typed. Leaving it undelivered let the
    // agent's other open chat collect it with get_answers.
    if (!canRunLocally()) return null
    home = await localServerInstance().catch(() => null)
  }
  if (!home || (answeredOn && answeredOn.id === home.id)) return null
  try {
    await httpJson(home, `/api/v1/conversations/${enc(q.conversation_id)}/deliver-answer`, jsonRequest('POST', { question: q }))
  } catch { return null /* not a chat on that server, or closed */ }
  try {
    // Tell the question's own server, so it stops showing as waiting to be picked up.
    return (await v1On(answeredOn, `/questions/${enc(q.id)}/delivered`, jsonRequest('POST', { revision: q.revision }))).question
  } catch { return null /* older server */ }
}

/** Whether "Talk about this" applies: an open card from an agent folder (not a system card). */
export function canDiscussQuestion(q: Question): boolean {
  return q.status === 'open' && /^(\/|[A-Za-z]:[\\/])/.test(q.agent_path)
}

/**
 * "Talk about this": open the chat this card is discussed in, on the server that holds the card.
 * The first call creates the chat and gives the agent the card; later calls return the same chat
 * (reopened if it was closed). The card stays open, and its answer still goes to whoever asked.
 */
export async function discussQuestion(id: string): Promise<{ question: Question; conversation: Conversation; created: boolean; server: QalatraInstance | null }> {
  const on = questionHomes.get(id)
  let data
  try {
    data = await v1On(on, `/questions/${enc(id)}/discuss`, jsonRequest('POST', {}))
  } catch (e) {
    // A server from before this feature has no such route.
    if (/^(HTTP 404|Not found)$/i.test(e instanceof Error ? e.message : String(e))) {
      throw new Error('This server needs an update to start a discussion.')
    }
    throw e
  }
  if (!data?.conversation) throw new Error('This server needs an update to start a discussion.')
  // The chat runs where the card is: its calls go there when that is not the server the app is on.
  if (on && on.id !== getActiveInstanceId()) setConversationHome(data.conversation.id, on)
  questionsChanged.emit()
  return { question: data.question, conversation: data.conversation, created: !!data.created, server: on ?? null }
}

// The revision of each card the person has looked at, so a card whose text changed since can say
// so. Kept across restarts where the platform's store is warm (the web and desktop apps); the
// phone remembers for the session, and the server's `changed_open_at` covers the rest.
const SEEN_KEY = 'qalatra.questions.seenRevisions'
const SEEN_MAX = 200
let seen: Map<string, number> | null = null
function seenMap(): Map<string, number> {
  if (seen) return seen
  seen = new Map()
  try {
    const raw = JSON.parse(getPlatform().persistent.getItem(SEEN_KEY) ?? '[]')
    if (Array.isArray(raw)) for (const [id, rev] of raw) if (typeof id === 'string' && Number.isInteger(rev)) seen.set(id, rev)
  } catch { /* unreadable: start empty */ }
  return seen
}

/** The revision of this card the person last saw, or null when they have not seen it here. */
export function seenRevision(id: string): number | null {
  return seenMap().get(id) ?? null
}

export function markRevisionSeen(id: string, revision: number): void {
  const map = seenMap()
  if (map.get(id) === revision) return
  map.delete(id) // re-insert: newest last
  map.set(id, revision)
  while (map.size > SEEN_MAX) map.delete(map.keys().next().value as string)
  try { getPlatform().persistent.setItem(SEEN_KEY, JSON.stringify([...map])) } catch { /* memory only */ }
}

/**
 * Whether the card's text changed since the person last saw it: a newer revision than the one
 * they looked at here, or (never seen here) a draft the agent replaced while the card was open.
 */
export function questionChangedSince(q: Question, lastSeen: number | null): boolean {
  if (q.status !== 'open') return false
  const revision = q.revision ?? 1
  return lastSeen != null ? revision > lastSeen : !!q.changed_open_at
}

export async function withdrawQuestion(id: string, reason?: string): Promise<Question> {
  const data = await v1On(questionHomes.get(id), `/questions/${enc(id)}/withdraw`, jsonRequest('POST', { reason: reason ?? null }))
  questionsChanged.emit()
  return data.question
}

// ── Conversations ────────────────────────────────────────────────────────────

export async function fetchConversations(filters: { agentPath?: string; status?: 'open' | 'closed' | 'all' } = {}, on?: QalatraInstance): Promise<Conversation[]> {
  const sp = new URLSearchParams()
  if (filters.agentPath) sp.set('agent_path', filters.agentPath)
  if (filters.status) sp.set('status', filters.status)
  const qs = sp.toString()
  const data = await v1On(on, `/conversations${qs ? `?${qs}` : ''}`, { method: 'GET' })
  return data.conversations ?? []
}

export async function createConversation(input: {
  agentPath: string; mode?: ConversationMode; title?: string | null; message?: string | null
  sessionId?: string | null; linkedTaskId?: string | null
  /** A chat in this computer's copy of a remote server's agent, and that server's local command. */
  localCopy?: boolean; localCommand?: string | null
  /** Claude (default), Codex or OpenCode (with its model); fixed for the chat's life. */
  runtime?: ConversationRuntime
  claudeProfile?: string | null
  model?: string | null
}, on?: QalatraInstance): Promise<Conversation> {
  const data = await v1On(on, '/conversations', jsonRequest('POST', {
    agent_path: input.agentPath, mode: input.mode ?? 'turns', title: input.title ?? null, message: input.message ?? null,
    session_id: input.sessionId ?? null, linked_task_id: input.linkedTaskId ?? null,
    ...(input.runtime && input.runtime !== 'claude' ? { runtime: input.runtime } : {}),
    ...(input.claudeProfile ? { claude_profile: input.claudeProfile } : {}),
    ...(input.runtime === 'opencode' && input.model ? { model: input.model } : {}),
    ...(input.localCopy ? { local_copy: true, local_command: input.localCommand?.trim() || null } : {}),
  }))
  return data.conversation
}

export async function fetchConversation(id: string): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}`, { method: 'GET' })
  return data.conversation
}

export async function fetchConversationChat(id: string, opts: { limit?: number; before?: number; after?: number } = {}): Promise<ConversationChat> {
  const sp = new URLSearchParams()
  if (opts.limit != null) sp.set('limit', String(opts.limit))
  if (opts.before != null) sp.set('before', String(opts.before))
  if (opts.after != null) sp.set('after', String(opts.after))
  const qs = sp.toString()
  const data = await onConversation(id, `/conversations/${enc(id)}/transcript${qs ? `?${qs}` : ''}`, { method: 'GET' })
  return data.chat
}

export type InstanceLocation = 'laptop' | 'cloud'
export interface InstanceInfo { name: string; location: InstanceLocation }

/** Which server the app is talking to, and whether it is the laptop or a cloud box. */
export async function fetchInstanceInfo(): Promise<InstanceInfo> {
  const active = await currentServerInstance()
  const res = await fetch(`${active.url}/api/instance`, { headers: { Authorization: `Bearer ${active.token}` } })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`)
  return { name: String(data.name || 'Qalatra'), location: data.location === 'cloud' ? 'cloud' : 'laptop' }
}

/** A file saved for the agent on the conversation's server, in its folder. */
export interface ConversationFile { path: string; name: string; size: number }

/** Upload one file for a conversation. Goes to whichever server runs it, laptop or cloud. */
export async function uploadConversationFile(id: string, file: Blob, name: string): Promise<ConversationFile> {
  const active = conversationHome(id) ?? await currentServerInstance()
  const res = await fetch(`${active.url}/api/v1/conversations/${enc(id)}/files?name=${enc(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream', Authorization: `Bearer ${active.token}` },
    body: file,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) throw new Error(data.error || `Upload failed (HTTP ${res.status})`)
  return data.file
}

/**
 * Tasks the chat's agent created. A chat running on another server (a laptop copy) may have its
 * agent report to either server, so both are asked and merged.
 */
export async function fetchConversationTasks(id: string): Promise<ConversationTask[]> {
  const home = conversationHome(id)
  const peer = conversationPeer(id)
  const path = `/conversations/${enc(id)}/tasks`
  if (!home && !peer) return (await v1(path, { method: 'GET' })).tasks ?? []
  // Each task is tagged with the server that holds it (none: the one the app is on).
  const [here, there] = await Promise.all([
    v1On(home, path, { method: 'GET' }).then(d => (d.tasks ?? []).map((t: ConversationTask) => ({ ...t, on: home }))),
    v1On(peer, path, { method: 'GET' }).then(d => (d.tasks ?? []).map((t: ConversationTask) => ({ ...t, on: peer })))
      .catch(() => [] as ConversationTask[]), // older server: unknown chat
  ])
  const seen = new Set<string>()
  return [...here, ...there].filter((t: ConversationTask) => !seen.has(t.id) && !!seen.add(t.id))
}

/** Questions the chat's agent asked; for a chat on another server, from both (see tasks above). */
export async function fetchConversationQuestions(id: string, opts: { sessionId?: string | null } = {}): Promise<Question[]> {
  const home = conversationHome(id)
  const peer = conversationPeer(id)
  const path = `/conversations/${enc(id)}/questions`
  if (!home && !peer) return (await v1(path, { method: 'GET' })).questions ?? []
  const remote = `${path}${opts.sessionId ? `?session_id=${encodeURIComponent(opts.sessionId)}` : ''}`
  const [here, there] = await Promise.all([
    v1On(home, path, { method: 'GET' }).then(d => (d.questions ?? []) as Question[]),
    v1On(peer, remote, { method: 'GET' }).then(d => (d.questions ?? []) as Question[]).catch(() => [] as Question[]),
  ])
  const remember = (q: Question, on: QalatraInstance | undefined) => { if (on) questionHomes.set(q.id, on); else questionHomes.delete(q.id) }
  for (const q of there) remember(q, peer)
  for (const q of here) remember(q, home)
  const seen = new Set<string>()
  return [...here, ...there]
    .filter(q => !seen.has(q.id) && !!seen.add(q.id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
}

/**
 * The same chat's questions on other servers. An agent's ask_question goes to whichever server its
 * MCP points at (on the Mac often a cloud box, not the server running the chat), so the chat looks
 * on every connected server for questions carrying its id or session. Each is remembered with its
 * server so answering goes there.
 */
export async function fetchConversationQuestionsOn(servers: QalatraInstance[], id: string, opts: { sessionId?: string | null } = {}): Promise<Question[]> {
  const path = `/conversations/${enc(id)}/questions${opts.sessionId ? `?session_id=${encodeURIComponent(opts.sessionId)}` : ''}`
  const lists = await Promise.all(servers.map(on =>
    v1On(on, path, { method: 'GET' })
      .then(d => { const qs = (d.questions ?? []) as Question[]; for (const q of qs) questionHomes.set(q.id, on); return qs })
      .catch(() => [] as Question[]))) // offline or older server
  return lists.flat()
}

/** `closing: false` stops a Close in progress ("Don't close"): the chat no longer closes itself. */
export async function updateConversation(id: string, patch: { title?: string | null; mode?: ConversationMode; linked_task_id?: string | null; closing?: false }): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}`, jsonRequest('PATCH', patch))
  return data.conversation
}

export async function sendConversationMessage(id: string, text: string): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}/messages`, jsonRequest('POST', { text }))
  return data.conversation
}

export async function pauseConversation(id: string): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}/pause`, jsonRequest('POST', {}))
  return data.conversation
}

/** Runs the agent's wrap-up routine (closes itself if nothing is left open); `force` closes now. */
export async function closeConversation(id: string, opts: { force?: boolean } = {}): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}/close`, jsonRequest('POST', { force: opts.force === true }))
  return data.conversation
}

export async function reopenConversation(id: string): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}/reopen`, jsonRequest('POST', {}))
  return data.conversation
}

export async function clearClosedConversations(agentPath: string): Promise<number> {
  const data = await v1('/conversations/clear-closed', jsonRequest('POST', { agent_path: agentPath }))
  return data.cleared?.cleared ?? 0
}

/** The raw Claude TUI on the conversation's session (starts one if needed). Returns its terminal id. */
export async function openConversationTerminal(id: string): Promise<string> {
  const data = await onConversation(id, `/conversations/${enc(id)}/terminal`, jsonRequest('POST', {}))
  return data.terminal.terminal_id
}

/** Run Claude again in the chat's Live terminal on a session picked from the folder's recent ones. */
export async function resumeConversationSession(id: string, sessionId: string): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}/resume-live`, jsonRequest('POST', { session_id: sessionId }))
  return data.conversation
}

/** Answer the question a Live terminal's Claude is waiting on (typed into the terminal for you). */
export async function answerConversationPrompt(id: string, toolUseId: string, answers: LiveQuestionAnswer[]): Promise<Conversation> {
  const data = await onConversation(id, `/conversations/${enc(id)}/answer-prompt`, jsonRequest('POST', { tool_use_id: toolUseId, answers }))
  return data.conversation
}

/** Claude sessions started in a folder (terminal sessions you can continue as conversations). */
export async function fetchFolderSessions(agentPath: string, on?: QalatraInstance, runtime: ConversationRuntime = 'claude', claudeProfile?: string | null): Promise<FolderSession[]> {
  const params = new URLSearchParams({ agent_path: agentPath, runtime })
  if (claudeProfile) params.set('claude_profile', claudeProfile)
  const data = await v1On(on, `/conversations/sessions?${params}`, { method: 'GET' })
  return data.sessions ?? []
}

/**
 * An agent a server offers for chats and terminals: Claude, Codex, OpenCode, or a terminal command
 * added in that server's settings (`custom:<n>`). `available` false comes with a `reason` ("isn't
 * signed in on this server"). OpenCode lists the models it can launch.
 */
export interface ServerAgent {
  id: string; name: string
  chat: boolean; live: boolean; terminal: boolean
  available: boolean; reason: string | null
  models?: string[]
  profiles?: string[]
}
// A server from before this existed only ran Claude.
const CLAUDE_ONLY: ServerAgent[] = [{ id: 'claude', name: 'Claude', chat: true, live: true, terminal: true, available: true, reason: null }]
const agentsCache = new Map<string, { at: number; value: Promise<ServerAgent[]> }>()
export function fetchServerAgents(on?: QalatraInstance, opts: { fresh?: boolean } = {}): Promise<ServerAgent[]> {
  const key = on?.url ?? getActiveInstanceId() ?? 'local'
  const hit = agentsCache.get(key)
  if (!opts.fresh && hit && Date.now() - hit.at < 60_000) return hit.value
  const value = v1On(on, `/conversations/runtimes${opts.fresh ? '?fresh=1' : ''}`, { method: 'GET' })
    .then(d => (Array.isArray(d.agents) && d.agents.length ? d.agents as ServerAgent[] : CLAUDE_ONLY))
    .catch(() => CLAUDE_ONLY)
  agentsCache.set(key, { at: Date.now(), value })
  return value
}

/**
 * Which of these folders exist on that server's machine (used with this computer's own server to
 * pair a remote server's agents with their local copies). `~` is that machine's home folder.
 * Returns the given path → its absolute form, for those that exist.
 */
export async function checkFolders(on: QalatraInstance, paths: string[]): Promise<Map<string, string>> {
  if (!paths.length) return new Map()
  const data = await httpJson(on, '/api/v1/agent-directory/folders', jsonRequest('POST', { paths }))
  const found = new Map<string, string>()
  for (const f of (data.folders ?? []) as { path: string; resolved: string | null; exists: boolean }[]) {
    if (f.exists && f.resolved) found.set(f.path, f.resolved)
  }
  return found
}
