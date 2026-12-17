// Qalatra HTTP API client — every backend endpoint, platform-agnostic.
//
// Ported verbatim from the desktop UI's api.ts. The only platform-specific
// function, openAttachmentFile (which used window.open), is intentionally left to
// the host; this module exposes the portable fetchAttachmentBlob primitive
// instead, and the host decides how to present the blob.

import type {
  Agent,
  AgentJob,
  AgentRecord,
  Attachment,
  BackupItem,
  BoxWebSession,
  BoxWebStatus,
  DesktopStatus,
  Context,
  DirectoryEntry,
  Habit,
  HabitHistory,
  Heartbeat,
  HeartbeatJob,
  HeartbeatSchedulePreview,
  Note,
  Project,
  ProjectDetail,
  ProjectSummary,
  Task,
  TaskData,
  TerminalSession,
  TerminalStatus,
  ThreadDetail,
  ThreadMessage,
  ThreadMessagePage,
  Thread,
  OpenThreadInput,
  ThreadPeerListing,
  WorkspaceRoot,
  QalatraInstance,
} from './types'
import { currentServerInstance, enc, httpJson, jsonRequest, v1 } from './runtime'

export async function createBoxWebSession(): Promise<BoxWebSession> {
  const active = await currentServerInstance()
  const data = await httpJson(active, '/api/box-web/session', { method: 'POST' })
  return {
    url: `${active.url}${data.session.path}`,
    path: data.session.path,
    expiresAt: data.session.expiresAt,
    target: data.session.target,
  }
}

export async function getBoxWebStatus(): Promise<BoxWebStatus> {
  const active = await currentServerInstance()
  const data = await httpJson(active, '/api/box-web/status', { method: 'GET' })
  return {
    ok: !!data.ok,
    available: !!data.available,
    target: data.target,
    statusCode: data.statusCode,
    error: data.error,
  }
}

/** The box's desktop. An older server without the route has no desktop. */
export async function getDesktopStatus(): Promise<DesktopStatus> {
  const active = await currentServerInstance()
  try {
    const data = await httpJson(active, '/api/desktop/status', { method: 'GET' })
    return { available: !!data.available, protocol: data.protocol ?? null, target: data.target ?? null, error: data.error ?? null }
  } catch (e) {
    return { available: false, protocol: null, target: null, error: e instanceof Error ? e.message : String(e) }
  }
}

/** A one-time socket URL for the desktop; the ticket in it works once, within a minute. */
export async function desktopSocketUrl(): Promise<string> {
  const active = await currentServerInstance()
  const data = await httpJson(active, '/api/desktop/session', { method: 'POST' })
  const url = new URL(active.url)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/api/desktop/socket'
  url.searchParams.set('ticket', data.session.ticket)
  return url.toString()
}

// The Markdown editor's file calls take `on`: a file named in a chat that runs on another server
// is read and saved there.
const fileServer = async (on?: QalatraInstance | null) => on ?? currentServerInstance()

export async function readTextFile(path: string, on?: QalatraInstance | null): Promise<string> {
  const active = await fileServer(on)
  const data = await httpJson(active, `/api/files?path=${encodeURIComponent(path)}`, { method: 'GET' })
  return data.content
}

export async function writeTextFile(path: string, contents: string, on?: QalatraInstance | null): Promise<void> {
  const active = await fileServer(on)
  await httpJson(active, `/api/files?path=${encodeURIComponent(path)}`, { method: 'PUT', body: JSON.stringify({ content: contents }) })
}

export async function textFileExists(path: string, on?: QalatraInstance | null): Promise<boolean> {
  const active = await fileServer(on)
  const data = await httpJson(active, `/api/files/exists?path=${encodeURIComponent(path)}`, { method: 'GET' })
  return !!data.exists
}

export async function listWorkspaceRoots(on?: QalatraInstance): Promise<WorkspaceRoot[]> {
  const active = on ?? await currentServerInstance()
  const data = await httpJson(active, '/api/workspace/roots', { method: 'GET' })
  return data.roots ?? []
}

export async function listDirectory(path: string, on?: QalatraInstance): Promise<{ path: string; entries: DirectoryEntry[] }> {
  const active = on ?? await currentServerInstance()
  const data = await httpJson(active, `/api/files/list?path=${encodeURIComponent(path)}`, { method: 'GET' })
  return { path: data.path, entries: data.entries ?? [] }
}

/** `on`: another server's terminals (a chat that runs on this computer's server). */
export async function listTerminalSessions(on?: QalatraInstance): Promise<TerminalStatus> {
  const active = on ?? await currentServerInstance()
  const data = await httpJson(active, '/api/terminal/sessions', { method: 'GET' })
  return { tmux: data.tmux, sessions: data.sessions ?? [] }
}

export async function createTerminalSession(body: { title?: string; cwd?: string; taskId?: string | null; agentPath?: string | null; command?: string; /** Run Claude or Codex in it, with the folder's command; the server picks it. */ start?: string; claude_profile?: string }, on?: QalatraInstance): Promise<TerminalSession> {
  const active = on ?? await currentServerInstance()
  const data = await httpJson(active, '/api/terminal/sessions', { method: 'POST', body: JSON.stringify(body) })
  return data.session
}

export async function updateTerminalSession(id: string, body: { title?: string; taskId?: string | null; agentPath?: string | null }, on?: QalatraInstance): Promise<TerminalSession> {
  const active = on ?? await currentServerInstance()
  const data = await httpJson(active, `/api/terminal/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) })
  return data.session
}

export async function killTerminalSession(id: string): Promise<void> {
  const active = await currentServerInstance()
  await httpJson(active, `/api/terminal/sessions/${encodeURIComponent(id)}/kill`, { method: 'POST' })
}

export async function removeTerminalSession(id: string, on?: QalatraInstance): Promise<void> {
  const active = on ?? await currentServerInstance()
  await httpJson(active, `/api/terminal/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** Upload an image (dragged/pasted into the terminal) to the backend, which
 *  writes it to a temp file ON THE SERVER and returns that path. The path is
 *  reachable by the pty/CLI — which on a remote backend runs on a different
 *  machine than the client — unlike a client-local file path. */
export async function saveTerminalImage(id: string, bytes: Uint8Array, ext: string, on?: QalatraInstance): Promise<string> {
  const active = on ?? await currentServerInstance()
  const data = await httpJson(active, `/api/terminal/sessions/${encodeURIComponent(id)}/image?ext=${encodeURIComponent(ext)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes as unknown as BodyInit,
  })
  return data.path as string
}

export async function terminalSocketUrl(id: string, cols: number, rows: number, on?: QalatraInstance): Promise<string> {
  const active = on ?? await currentServerInstance()
  const url = new URL(active.url)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `/api/terminal/sessions/${encodeURIComponent(id)}/socket`
  url.searchParams.set('token', active.token)
  url.searchParams.set('cols', String(cols))
  url.searchParams.set('rows', String(rows))
  return url.toString()
}

export async function findInheritedStyle(dir: string, on?: QalatraInstance | null): Promise<{ foundPath: string; content: string } | null> {
  const active = await fileServer(on)
  const data = await httpJson(active, `/api/styles/inherited?dir=${encodeURIComponent(dir)}`, { method: 'GET' })
  return data.style ?? null
}

export async function writeUserStyle(contents: string, on?: QalatraInstance | null): Promise<void> {
  const active = await fileServer(on)
  await httpJson(active, '/api/styles/user', { method: 'PUT', body: JSON.stringify({ content: contents }) })
}

export async function writeFolderStyle(dir: string, contents: string, on?: QalatraInstance | null): Promise<void> {
  const active = await fileServer(on)
  await httpJson(active, '/api/styles/folder', { method: 'PUT', body: JSON.stringify({ dir, content: contents }) })
}

export async function fetchTasks(date: string): Promise<TaskData> {
  const data = await v1(`/tasks?date=${enc(date)}`, { method: 'GET' })
  return data.data
}

export async function fetchTask(id: string): Promise<Task> {
  const data = await v1(`/tasks/${enc(id)}`, { method: 'GET' })
  return data.task
}

export async function fetchSubtasks(id: string): Promise<Task[]> {
  const data = await v1(`/tasks/${enc(id)}/subtasks`, { method: 'GET' })
  return data.tasks ?? []
}

export async function fetchBacklog(): Promise<Task[]> {
  const data = await v1('/tasks/backlog', { method: 'GET' })
  return data.tasks ?? []
}

/** A meeting: the event task, its timed blocks (with items) and follow-ups, as data and as one record. */
export interface MeetingBlock extends Task { start: string | null; items: Task[] }
export interface Meeting {
  meeting: Task
  blocks: MeetingBlock[]
  followups: Pick<Task, 'id' | 'title' | 'status' | 'due_date' | 'agent_path' | 'tags'>[]
  record: string
  prompt: string
}

export async function fetchMeeting(id: string): Promise<Meeting> {
  const data = await v1(`/tasks/${enc(id)}/meeting`, { method: 'GET' })
  return data.meeting
}

/** Save the meeting's record on it (outcome) and return the meeting. */
export async function finishMeeting(id: string): Promise<Meeting> {
  const data = await v1(`/tasks/${enc(id)}/meeting-finish`, jsonRequest('POST', {}))
  return data.meeting
}

/** An agent job queued or running, with what started it. */
export interface ActiveAgentJob {
  id: string
  status: 'queued' | 'running'
  agent_path: string
  created_at: string
  started_at: string | null
  task_id: string | null
  heartbeat_id: string | null
  conversation_id: string | null
  task_title: string | null
  task_type: string | null
  heartbeat_title: string | null
  conversation_title: string | null
}

export async function fetchActiveAgentJobs(): Promise<ActiveAgentJob[]> {
  const data = await v1('/agent-jobs?active=1', { method: 'GET' })
  return data.jobs ?? []
}

export async function fetchCodingTasks(): Promise<Task[]> {
  const data = await v1('/tasks/coding', { method: 'GET' })
  return data.tasks ?? []
}

export async function fetchReadingTasks(): Promise<Task[]> {
  const data = await v1('/tasks/reading', { method: 'GET' })
  return data.tasks ?? []
}

export async function fetchStaleTasks(days?: number): Promise<Task[]> {
  const suffix = days == null ? '' : `?days=${enc(String(days))}`
  const data = await v1(`/tasks/stale${suffix}`, { method: 'GET' })
  return data.tasks ?? []
}

export async function searchTasks(query: string, scope: 'open' | 'all' = 'open', limit = 80): Promise<Task[]> {
  const params = new URLSearchParams({ query, scope, limit: String(limit) })
  const data = await v1(`/tasks/search?${params.toString()}`, { method: 'GET' })
  return data.tasks ?? []
}

export async function fetchDailyNote(date: string): Promise<{ date: string; content: string }> {
  const data = await v1(`/daily-notes/${enc(date)}`, { method: 'GET' })
  return data.note
}

export async function saveDailyNote(date: string, content: string): Promise<void> {
  await v1(`/daily-notes/${enc(date)}`, jsonRequest('PUT', { content }))
}

export async function fetchContexts(): Promise<Context[]> {
  const data = await v1('/contexts', { method: 'GET' })
  return data.contexts ?? []
}

export async function createContext(slug: string, label: string, color: string): Promise<void> {
  await v1('/contexts', jsonRequest('POST', { slug, label, color }))
}

export async function updateContext(slug: string, fields: Partial<Pick<Context, 'label' | 'color' | 'sort_order'>>): Promise<void> {
  await v1(`/contexts/${enc(slug)}`, jsonRequest('PATCH', fields))
}

export async function deleteContext(slug: string): Promise<void> {
  await v1(`/contexts/${enc(slug)}`, { method: 'DELETE' })
}

export async function fetchProjects(includeArchived = false): Promise<Project[]> {
  const data = await v1(`/projects?includeArchived=${includeArchived ? '1' : '0'}`, { method: 'GET' })
  return data.projects ?? []
}

export async function fetchProjectSummaries(): Promise<ProjectSummary[]> {
  const data = await v1('/projects/summaries', { method: 'GET' })
  return data.summaries ?? []
}

export async function fetchProjectDetail(name: string): Promise<ProjectDetail> {
  const data = await v1(`/projects/${enc(name)}`, { method: 'GET' })
  return data.project
}

export async function fetchAgentsDb(): Promise<AgentRecord[]> {
  const data = await v1('/agents/db', { method: 'GET' })
  return data.agents ?? []
}

export async function createProjectExplicit(name: string): Promise<void> {
  await v1('/projects', jsonRequest('POST', { name }))
}

export async function updateProject(name: string, fields: { is_repo?: number; archived?: number }): Promise<void> {
  await v1(`/projects/${enc(name)}`, jsonRequest('PATCH', fields))
}

export async function rescanAgents(): Promise<void> {
  await v1('/agents/rescan', { method: 'POST' })
}

export async function renameProject(oldName: string, newName: string): Promise<{ ok: boolean; merged: boolean }> {
  const data = await v1(`/projects/${enc(oldName)}/rename`, jsonRequest('POST', { name: newName }))
  return data.result
}

export async function setProjectContext(name: string, context: string): Promise<void> {
  await v1(`/projects/${enc(name)}/context`, jsonRequest('PUT', { context }))
}

export async function archiveProject(name: string): Promise<void> {
  await v1(`/projects/${enc(name)}/archive`, { method: 'POST' })
}

export async function unarchiveProject(name: string): Promise<void> {
  await v1(`/projects/${enc(name)}/unarchive`, { method: 'POST' })
}

export async function deleteProject(name: string): Promise<void> {
  await v1(`/projects/${enc(name)}`, { method: 'DELETE' })
}

export interface IntegrationFolderStatus {
  path: string
  apiUrl: string | null
  lastPollAt: string | null
  lastOkAt: string | null
  lastError: string | null
  rejectedAt: string | null
  open: number
  queuedTotal: number
  sessionOpsTotal: number
  outbox: { sent: number; failed: number; pending: number }
}

export interface IntegrationStatus {
  enabled: boolean
  pollIntervalMs: number
  folders: IntegrationFolderStatus[]
}

export async function fetchIntegrations(): Promise<Record<string, IntegrationStatus>> {
  const data = await v1('/integrations', { method: 'GET' })
  return data.integrations ?? {}
}

export async function pollIntegration(name: string): Promise<IntegrationStatus> {
  const data = await v1(`/integrations/${encodeURIComponent(name)}/poll`, { method: 'POST' })
  return data.integration
}

export async function fetchAgents(): Promise<Agent[]> {
  const data = await v1('/agents', { method: 'GET' })
  return data.agents ?? []
}

export async function listHabits(date: string): Promise<Habit[]> {
  const data = await v1(`/habits?date=${enc(date)}`, { method: 'GET' })
  return data.habits ?? []
}

export async function getHabitHistory(habitId: string, start: string, end: string): Promise<HabitHistory> {
  const data = await v1(`/habits/${enc(habitId)}/history?start=${enc(start)}&end=${enc(end)}`, { method: 'GET' })
  return data.history
}

export async function createHabit(body: Record<string, unknown>): Promise<void> {
  await v1('/habits', jsonRequest('POST', body))
}

export async function updateHabit(body: Record<string, unknown>): Promise<void> {
  const id = String(body.id ?? '')
  await v1(`/habits/${enc(id)}`, jsonRequest('PATCH', body))
}

export async function logHabit(habitId: string, date: string, status: 'done' | 'skipped', notes: string | null): Promise<void> {
  await v1(`/habits/${enc(habitId)}/log`, jsonRequest('POST', { date, status, notes }))
}

export async function unlogHabit(habitId: string, date: string): Promise<void> {
  await v1(`/habits/${enc(habitId)}/log?date=${enc(date)}`, { method: 'DELETE' })
}

export async function queueAgentJob(taskId: string, userMessage?: string): Promise<AgentJob> {
  const data = await v1(`/tasks/${enc(taskId)}/agent-jobs`, jsonRequest('POST', { userMessage: userMessage ?? null }))
  return data.job
}

export async function fetchNotes(taskId: string): Promise<Note[]> {
  const data = await v1(`/tasks/${enc(taskId)}/notes`, { method: 'GET' })
  return data.notes ?? []
}

export async function addNote(taskId: string, body: string): Promise<{ id: string }> {
  const data = await v1(`/tasks/${enc(taskId)}/notes`, jsonRequest('POST', { body }))
  return data.note
}

export async function fetchAgentJobs(taskId: string): Promise<AgentJob[]> {
  const data = await v1(`/tasks/${enc(taskId)}/agent-jobs`, { method: 'GET' })
  return data.jobs ?? []
}

export async function listHeartbeats(): Promise<Heartbeat[]> {
  const data = await v1('/heartbeats', { method: 'GET' })
  return data.heartbeats ?? []
}

export async function createHeartbeat(body: Record<string, unknown>): Promise<void> {
  await v1('/heartbeats', jsonRequest('POST', body))
}

export async function updateHeartbeat(id: string, fields: Record<string, unknown>): Promise<void> {
  await v1(`/heartbeats/${enc(id)}`, jsonRequest('PATCH', fields))
}

// Validates a schedule without saving it; rejects (HTTP 400) on a bad cron expression or timezone.
// An empty body returns the server's timezone, the default for new cron schedules.
export async function previewHeartbeatSchedule(body: Record<string, unknown>): Promise<HeartbeatSchedulePreview> {
  const data = await v1('/heartbeats/schedule-preview', jsonRequest('POST', body))
  return data.preview
}

export async function deleteHeartbeat(id: string): Promise<void> {
  await v1(`/heartbeats/${enc(id)}`, { method: 'DELETE' })
}

export async function toggleHeartbeat(id: string): Promise<void> {
  await v1(`/heartbeats/${enc(id)}/toggle`, { method: 'POST' })
}

export async function listHeartbeatJobs(id: string, limit = 10): Promise<HeartbeatJob[]> {
  const data = await v1(`/heartbeats/${enc(id)}/jobs?limit=${limit}`, { method: 'GET' })
  return data.jobs ?? []
}

// ── Threads ──────────────────────────────────────────────────────────────────

export async function listThreads(filters: { status?: string; task_id?: string } = {}): Promise<Thread[]> {
  const q = new URLSearchParams()
  if (filters.status) q.set('status', filters.status)
  if (filters.task_id) q.set('task_id', filters.task_id)
  const qs = q.toString()
  const data = await v1(`/threads${qs ? `?${qs}` : ''}`, { method: 'GET' })
  return data.threads ?? []
}

export async function openThread(input: OpenThreadInput): Promise<ThreadDetail> {
  const data = await v1('/threads', jsonRequest('POST', input))
  return data.thread
}

export async function getThread(id: string, tail = 0): Promise<ThreadDetail> {
  const data = await v1(`/threads/${enc(id)}?tail=${tail}`, { method: 'GET' })
  return data.thread
}

export async function readThreadMessages(id: string, sinceSeq = 0, limit = 200): Promise<ThreadMessagePage> {
  const data = await v1(`/threads/${enc(id)}/messages?since_seq=${sinceSeq}&limit=${limit}`, { method: 'GET' })
  return data.messages
}

export async function postThreadMessage(id: string, body: string): Promise<ThreadMessage> {
  const data = await v1(`/threads/${enc(id)}/messages`, jsonRequest('POST', { body }))
  return data.message
}

export async function closeThread(id: string, decision: string): Promise<ThreadDetail> {
  const data = await v1(`/threads/${enc(id)}/actions/close`, jsonRequest('POST', { decision }))
  return data.thread
}

export async function freezeThread(id: string): Promise<ThreadDetail> {
  const data = await v1(`/threads/${enc(id)}/actions/freeze`, jsonRequest('POST', {}))
  return data.thread
}

/** Other boxes this one can thread with (cross-box). Pairing is done by scripts/pair-thread-peers.mjs. */
export async function listThreadPeers(): Promise<ThreadPeerListing> {
  const data = await v1('/threads/peers', { method: 'GET' })
  return { instance_name: data.instance_name ?? null, peers: data.peers ?? [], issued: data.issued ?? [] }
}

export async function fetchAttachments(taskId: string): Promise<Attachment[]> {
  const active = await currentServerInstance()
  const data = await httpJson(active, `/api/attachments?taskId=${encodeURIComponent(taskId)}`, { method: 'GET' })
  return data.attachments ?? []
}

export async function deleteAttachment(id: string): Promise<void> {
  const active = await currentServerInstance()
  await httpJson(active, `/api/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function uploadAttachment(taskId: string, filename: string, mimeType: string, bufferArray: number[]): Promise<void> {
  const active = await currentServerInstance()
  const body = new Uint8Array(bufferArray)
  const qs = new URLSearchParams({ taskId, filename, mimeType: mimeType || 'application/octet-stream' })
  const res = await fetch(`${active.url}/api/attachments?${qs.toString()}`, {
    method: 'POST',
    headers: {
      'Content-Type': mimeType || 'application/octet-stream',
      Authorization: `Bearer ${active.token}`,
    },
    body,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`)
}

/**
 * Fetch an attachment's raw bytes as a Blob. The host decides how to present it
 * (the desktop UI opens it in a new window via window.open; mobile would hand it
 * to a share/preview sheet).
 */
export async function fetchAttachmentBlob(id: string): Promise<Blob> {
  const active = await currentServerInstance()
  const res = await fetch(`${active.url}/api/attachments/${encodeURIComponent(id)}/content`, {
    headers: { Authorization: `Bearer ${active.token}` },
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new Error(data.error || `HTTP ${res.status}`)
  }
  return res.blob()
}

export async function updateTask(id: string, fields: Record<string, unknown>): Promise<void> {
  await v1(`/tasks/${enc(id)}`, jsonRequest('PATCH', fields))
}

export async function markReviewed(taskId: string): Promise<void> {
  await v1(`/tasks/${enc(taskId)}/reviewed`, { method: 'POST' })
}

export async function fetchSettings(): Promise<Record<string, string>> {
  const data = await v1('/settings', { method: 'GET' })
  return data.settings ?? {}
}

export async function saveSettings(data: Record<string, string>): Promise<void> {
  await v1('/settings', jsonRequest('PUT', data))
}

export async function syncAttachments(): Promise<{ ok: boolean; synced?: number; failed?: number; total?: number; error?: string }> {
  const data = await v1('/attachments/sync', { method: 'POST' })
  return data.result
}

export async function getMcpStatus(): Promise<{ port: number; isHttpConfigured: boolean; currentEntry: unknown }> {
  return v1('/mcp', { method: 'GET' })
}

export async function applyMcpPort(port: number): Promise<{ ok: boolean; port: number; url: string; error?: string }> {
  return v1('/mcp', jsonRequest('PUT', { port }))
}

export async function testS3Connection(creds: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
  const data = await v1('/s3/test', jsonRequest('POST', creds))
  return data.result
}

// ── Encryption / Backup / Recovery ───────────────────────────────────────────

export const getKeyStatus = async (): Promise<{ present: boolean }> => v1('/key', { method: 'GET' })
export const generateKey = async (): Promise<{ ok: boolean }> => {
  const data = await v1('/key', { method: 'POST' })
  return data.result
}
export const exportKey = async (): Promise<{ ok: boolean; key?: string; error?: string }> => {
  const data = await v1('/key/export', { method: 'GET' })
  return data.result
}
export const importKey = async (base64: string): Promise<{ ok: boolean; error?: string }> => {
  const data = await v1('/key/import', jsonRequest('PUT', { base64 }))
  return data.result
}
export const runBackup = async (): Promise<{ ok: boolean; key?: string; size?: number; error?: string }> => {
  const data = await v1('/backup', { method: 'POST' })
  return data.result
}
export const getBackupStatus = async (): Promise<{ lastTime: string | null; lastStatus: string | null }> => v1('/backup/status', { method: 'GET' })
export const listBackups = async (): Promise<{ ok: boolean; items?: BackupItem[]; error?: string }> => {
  const data = await v1('/backup', { method: 'GET' })
  return data.result
}
export const restoreBackup = async (key: string): Promise<{ ok: boolean; message?: string; error?: string }> => {
  const data = await v1('/backup/restore', jsonRequest('POST', { key }))
  return data.result
}
export const exportSettings = (): Promise<{ ok: boolean; json?: string }> => v1('/settings/export', { method: 'GET' })
export const importSettings = (json: string): Promise<{ ok: boolean; error?: string }> => v1('/settings/import', jsonRequest('POST', { json }))

export const api = {
  // `note` is optional: an outcome note recorded in ai_context and posted to the task's notes thread.
  complete: async (taskId: string, note?: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/actions/complete`, note ? jsonRequest('POST', { note }) : { method: 'POST' })
    return data.result
  },
  completeWithSubtasks: async (taskId: string, note?: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/actions/complete-with-subtasks`, note ? jsonRequest('POST', { note }) : { method: 'POST' })
    return data.result
  },
  uncomplete: async (taskId: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/actions/uncomplete`, { method: 'POST' })
    return data.result
  },
  skip: async (taskId: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/actions/skip`, { method: 'POST' })
    return data.result
  },
  activate: async (taskId: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/actions/activate`, { method: 'POST' })
    return data.result
  },
  snooze: async (taskId: string, until: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/actions/snooze`, jsonRequest('POST', { until }))
    return data.result
  },
  updateTitle: async (taskId: string, title: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/title`, jsonRequest('PATCH', { title }))
    return data.result
  },
  updateDescription: async (taskId: string, description: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/description`, jsonRequest('PATCH', { description }))
    return data.result
  },
  updateDueDate: async (taskId: string, due_date: string | null) => {
    const data = await v1(`/tasks/${enc(taskId)}/due-date`, jsonRequest('PATCH', { due_date }))
    return data.result
  },
  updateRecurrence: async (taskId: string, recurrence: string | null) => {
    const data = await v1(`/tasks/${enc(taskId)}/recurrence`, jsonRequest('PATCH', { recurrence }))
    return data.result
  },
  addLink: async (taskId: string, url: string) => {
    const data = await v1(`/tasks/${enc(taskId)}/links`, jsonRequest('POST', { url }))
    return data.result
  },
  reorder: async (ids: string[]) => {
    const data = await v1('/tasks/reorder', jsonRequest('POST', { ids }))
    return data.result
  },
  createSubtask: async (parentId: string, title: string) => {
    const data = await v1(`/tasks/${enc(parentId)}/subtasks`, jsonRequest('POST', { title }))
    return data.task
  },
  createTask: async (body: Partial<Task> & { title: string }) => {
    const data = await v1('/tasks', jsonRequest('POST', body))
    return data.task
  },
  deleteTask: async (taskId: string) => {
    const data = await v1(`/tasks/${enc(taskId)}`, { method: 'DELETE' })
    return data.result
  },
  updateNotes: (taskId: string, notes: string) => updateTask(taskId, { notes }),
  markReviewed,
  clearInbox: (taskId: string) => updateTask(taskId, { inbox: 0 }),
}
