// Agents tab + Questions inbox endpoints (server/v1.js `agent-directory`, `agent-categories`,
// `questions`). Agent paths travel in query strings and bodies, never the URL path.

import type {
  AgentCategory, AgentDirectory, AgentProfilePatch, DirectoryAgent,
  Question, QuestionCounts, QuestionStatus,
  Conversation, ConversationChat, ConversationMode, ConversationTask, FolderSession,
} from './types'
import { currentServerInstance, enc, jsonRequest, v1 } from './runtime'

export async function fetchAgentDirectory(agentPath?: string): Promise<AgentDirectory> {
  const q = agentPath ? `?agent_path=${encodeURIComponent(agentPath)}` : ''
  const data = await v1(`/agent-directory${q}`, { method: 'GET' })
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

export async function fetchQuestions(filters: { status?: QuestionStatus | 'all' | string; agentPath?: string; limit?: number } = {}): Promise<Question[]> {
  const sp = new URLSearchParams()
  if (filters.status) sp.set('status', filters.status)
  if (filters.agentPath) sp.set('agent_path', filters.agentPath)
  if (filters.limit) sp.set('limit', String(filters.limit))
  const qs = sp.toString()
  const data = await v1(`/questions${qs ? `?${qs}` : ''}`, { method: 'GET' })
  return data.questions ?? []
}

export async function fetchQuestionCounts(): Promise<QuestionCounts> {
  const data = await v1('/questions/counts', { method: 'GET' })
  return data.counts
}

export async function answerQuestion(id: string, answer: { choices?: string[]; text?: string | null }): Promise<Question> {
  const data = await v1(`/questions/${enc(id)}/answer`, jsonRequest('POST', { choices: answer.choices ?? [], text: answer.text ?? null }))
  return data.question
}

export async function withdrawQuestion(id: string, reason?: string): Promise<Question> {
  const data = await v1(`/questions/${enc(id)}/withdraw`, jsonRequest('POST', { reason: reason ?? null }))
  return data.question
}

// ── Conversations ────────────────────────────────────────────────────────────

export async function fetchConversations(filters: { agentPath?: string; status?: 'open' | 'closed' | 'all' } = {}): Promise<Conversation[]> {
  const sp = new URLSearchParams()
  if (filters.agentPath) sp.set('agent_path', filters.agentPath)
  if (filters.status) sp.set('status', filters.status)
  const qs = sp.toString()
  const data = await v1(`/conversations${qs ? `?${qs}` : ''}`, { method: 'GET' })
  return data.conversations ?? []
}

export async function createConversation(input: {
  agentPath: string; mode?: ConversationMode; title?: string | null; message?: string | null
  sessionId?: string | null; linkedTaskId?: string | null
}): Promise<Conversation> {
  const data = await v1('/conversations', jsonRequest('POST', {
    agent_path: input.agentPath, mode: input.mode ?? 'turns', title: input.title ?? null, message: input.message ?? null,
    session_id: input.sessionId ?? null, linked_task_id: input.linkedTaskId ?? null,
  }))
  return data.conversation
}

export async function fetchConversation(id: string): Promise<Conversation> {
  const data = await v1(`/conversations/${enc(id)}`, { method: 'GET' })
  return data.conversation
}

export async function fetchConversationChat(id: string, opts: { limit?: number; before?: number; after?: number } = {}): Promise<ConversationChat> {
  const sp = new URLSearchParams()
  if (opts.limit != null) sp.set('limit', String(opts.limit))
  if (opts.before != null) sp.set('before', String(opts.before))
  if (opts.after != null) sp.set('after', String(opts.after))
  const qs = sp.toString()
  const data = await v1(`/conversations/${enc(id)}/transcript${qs ? `?${qs}` : ''}`, { method: 'GET' })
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
  const active = await currentServerInstance()
  const res = await fetch(`${active.url}/api/v1/conversations/${enc(id)}/files?name=${enc(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream', Authorization: `Bearer ${active.token}` },
    body: file,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) throw new Error(data.error || `Upload failed (HTTP ${res.status})`)
  return data.file
}

export async function fetchConversationTasks(id: string): Promise<ConversationTask[]> {
  const data = await v1(`/conversations/${enc(id)}/tasks`, { method: 'GET' })
  return data.tasks ?? []
}

export async function fetchConversationQuestions(id: string): Promise<Question[]> {
  const data = await v1(`/conversations/${enc(id)}/questions`, { method: 'GET' })
  return data.questions ?? []
}

export async function updateConversation(id: string, patch: { title?: string | null; mode?: ConversationMode; linked_task_id?: string | null }): Promise<Conversation> {
  const data = await v1(`/conversations/${enc(id)}`, jsonRequest('PATCH', patch))
  return data.conversation
}

export async function sendConversationMessage(id: string, text: string): Promise<Conversation> {
  const data = await v1(`/conversations/${enc(id)}/messages`, jsonRequest('POST', { text }))
  return data.conversation
}

export async function pauseConversation(id: string): Promise<Conversation> {
  const data = await v1(`/conversations/${enc(id)}/pause`, jsonRequest('POST', {}))
  return data.conversation
}

/** Runs the agent's wrap-up routine (closes itself if nothing is left open); `force` closes now. */
export async function closeConversation(id: string, opts: { force?: boolean } = {}): Promise<Conversation> {
  const data = await v1(`/conversations/${enc(id)}/close`, jsonRequest('POST', { force: opts.force === true }))
  return data.conversation
}

export async function reopenConversation(id: string): Promise<Conversation> {
  const data = await v1(`/conversations/${enc(id)}/reopen`, jsonRequest('POST', {}))
  return data.conversation
}

export async function clearClosedConversations(agentPath: string): Promise<number> {
  const data = await v1('/conversations/clear-closed', jsonRequest('POST', { agent_path: agentPath }))
  return data.cleared?.cleared ?? 0
}

/** The raw Claude TUI on the conversation's session (starts one if needed). Returns its terminal id. */
export async function openConversationTerminal(id: string): Promise<string> {
  const data = await v1(`/conversations/${enc(id)}/terminal`, jsonRequest('POST', {}))
  return data.terminal.terminal_id
}

/** Claude sessions started in a folder (terminal sessions you can continue as conversations). */
export async function fetchFolderSessions(agentPath: string): Promise<FolderSession[]> {
  const data = await v1(`/conversations/sessions?agent_path=${encodeURIComponent(agentPath)}`, { method: 'GET' })
  return data.sessions ?? []
}
