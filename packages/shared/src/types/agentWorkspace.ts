// Agents tab + Questions inbox (plan/AGENT_WORKSPACE_DESIGN_BRIEF.md). Shapes match
// server/agent-profiles.js and server/questions.js.

import type { QalatraInstance } from './instance'

export type AgentState = 'needs_you' | 'working' | 'queued' | 'idle'

/** One agent as the Agents tab sees it: scanned definition + the human's profile + live activity. */
export interface DirectoryAgent {
  path: string
  /** The folder is gone (moved/deleted, or the scan root is missing). Nothing can run there. */
  missing?: boolean
  name: string
  scanned_name: string
  initials: string
  hue: string
  blurb: string | null
  context: string | null
  project: string | null
  coding: boolean
  folder: string | null
  relative_path: string | null
  category_id: string | null
  category_chosen: boolean
  favorite: boolean
  hidden: boolean
  state: AgentState
  open_questions: number
  blocking_questions: number
  running_jobs: number
  queued_jobs: number
  current_work: string | null
  last_activity: string | null
  open_conversations: number
  wrap_up_prompt: string | null
  /** Uploaded picture as a small data URL; null means initials on the colour. */
  avatar?: string | null
}

export interface AgentCategory {
  id: string
  name: string
  sort_order: number
  is_primary: boolean
}

export interface AgentRecentJob {
  id: string
  task_id: string | null
  task_title: string | null
  status: string
  session_id: string | null
  created_at: string | null
  started_at: string | null
  completed_at: string | null
}

export interface AgentDirectory {
  agents: DirectoryAgent[]
  categories: AgentCategory[]
  /** Present only when the directory was fetched for one agent. */
  recent?: AgentRecentJob[]
}

export interface AgentProfilePatch {
  display_name?: string | null
  blurb?: string | null
  category_id?: string | null
  favorite?: boolean
  hidden?: boolean
  hue?: string | null
  wrap_up_prompt?: string | null
  avatar?: string | null
}

export type QuestionStatus = 'open' | 'answered' | 'withdrawn'
export type QuestionAnswerType = 'single_choice' | 'multi_choice' | 'free_text' | 'message_approval'

/** A message an agent drafted and wants approved before sending (answer_type message_approval). */
export interface ApprovalMessage {
  channel: 'email' | 'slack' | 'other'
  channel_label: string | null
  send_as: string | null
  link: string | null
  /** What is being replied to, oldest first. */
  thread: Array<{ from: string; at: string | null; subject: string | null; text: string }>
  draft: { to: string | null; cc: string | null; subject: string | null; body: string }
  /** What the person asked to change last time, when this is a redraft. */
  previous_feedback?: string | null
}

export interface QuestionOption { id: string; label: string; description?: string }

export interface QuestionAnswer {
  choices: string[]
  labels: string[]
  text: string | null
  message_text?: string | null
  relayed_from?: string | null
  delegate_reason?: string
  revised_by?: 'human'
  /** A failed-job card: what pressing its button did ("A new run is queued."). */
  incident_result?: string
  /** Why a card was withdrawn, when a reason was given. */
  withdrawn_reason?: string
}

/** Why the owner edited, declined or overrode a card (server/questions.js OVERRIDE_REASONS). */
export type OverrideReason = 'wrong_fact' | 'wrong_call' | 'wording' | 'preference'

export interface QuestionHistoryEntry {
  answered_by: string
  answered_at: string
  delivered_at: string | null
  overruled_at: string
  answer: QuestionAnswer
}

export interface Question {
  id: string
  agent_path: string
  agent_name: string | null
  verified: boolean
  job_id: string | null
  session_id: string | null
  conversation_id: string | null
  task_id: string | null
  title: string
  context: string | null
  /** Technical detail kept collapsed under the plain text. Only on cards the server raises itself. */
  details?: string | null
  answer_type: QuestionAnswerType
  options: QuestionOption[]
  recommendation: string | null
  default_if_unanswered: string | null
  blocking: boolean
  status: QuestionStatus
  answer: QuestionAnswer | null
  answer_history?: QuestionHistoryEntry[]
  /** The owner's one-tap reason for not taking the draft or the recommendation, if they gave one. */
  override_reason?: OverrideReason | null
  /** The answer went against the asking agent, so a reason can be set. Absent on older servers. */
  override_reason_allowed?: boolean
  revised_by?: 'human'
  /** Only the human may answer it: answer_question refuses to relay one. */
  requires_human?: boolean
  /** message_approval only. */
  message?: ApprovalMessage | null
  /** Starts at 1. Increments on a redraft or overrule. */
  revision?: number
  /** "Talk about this": the chat this card is being discussed in. Never the asker; never told the answer. */
  discussion_conversation_id?: string | null
  discussion_started_at?: string | null
  /** message_approval: when a new draft last replaced one that was still open for approval. */
  changed_open_at?: string | null
  /** The agent this card is for; null or absent means the person. Absent on older servers. */
  addressed_to?: string | null
  /** When an addressed card came back to the person, and why. */
  returned_at?: string | null
  return_reason?: 'timeout' | 'handed' | 'overruled' | null
  /** What the agent said when it handed the card over. */
  return_note?: string | null
  /** False while the card is with an agent and out of the person's inbox. */
  for_person?: boolean
  answered_at: string | null
  answered_by: string | null
  delivered_at: string | null
  created_at: string
  updated_at: string
}

/** `open` and `blocking` count the person's cards only; `with_agents` (newer servers) the rest. */
export interface QuestionCounts { open: number; blocking: number; with_agents?: number }

// ── Conversations (server/conversations.js, server/conversation-service.js) ──

export type ConversationMode = 'turns' | 'live'
/**
 * paused: nothing running · live: a Live terminal is up and idle · ended: a Live terminal went away
 * without a pause or close (the session is kept; resume it) · working · needs_you · closed
 */
export type ConversationState = 'paused' | 'live' | 'ended' | 'working' | 'needs_you' | 'closed'

export type ConversationRuntime = 'claude' | 'codex' | 'opencode'

export interface Conversation {
  id: string
  agent_path: string
  title: string | null
  title_chosen: boolean
  session_id: string
  session_started: boolean
  mode: ConversationMode
  /** Which CLI the chat runs; older servers don't send it (Claude). */
  runtime?: ConversationRuntime
  claude_profile?: string | null
  /** The model an OpenCode chat runs (provider/model); null leaves it to OpenCode's default. */
  model?: string | null
  status: 'open' | 'closed'
  closing: boolean
  live_terminal_id: string | null
  /** When the Live terminal was found gone without a pause or close; cleared on resume, pause or close. */
  live_ended_at?: string | null
  linked_task_id: string | null
  linked_task_title: string | null
  created_at: string
  last_activity_at: string
  closed_at: string | null
  running_turns: number
  queued_turns: number
  open_questions: number
  /** Tasks the agent created in this conversation (MCP create_task conversation_id). */
  task_count: number
  open_task_count: number
  live_running: boolean
turn_open: boolean
  /** Claude in the Live terminal is waiting at a prompt (a question, a permission or plan approval). */
  waiting_prompt?: boolean
  state: ConversationState
}

/** A task created in a conversation. */
export interface ConversationTask {
  id: string
  title: string
  status: string
  due_date: string | null
  context: string | null
  project: string | null
  created_at: string
  /** Set by the client: the server that holds the task, when it is not the one the app is on. */
  on?: QalatraInstance
}

export interface ToolCall { name: string; summary: string; ok: boolean | null }

export type ChatItem =
  | { index: number; kind: 'user' | 'assistant'; text: string; at: string | null }
  | { index: number; kind: 'tools'; calls: ToolCall[]; at: string | null; at_end?: string | null }
  | { index: number; kind: 'compact'; at: string | null }

export interface ConversationTranscript {
  session_id: string
  total: number
  start: number
  items: ChatItem[]
  title: string | null
  last_activity_at: string | null
  turn_open: boolean
}

export interface ConversationChat {
  conversation: Conversation
  transcript: ConversationTranscript
  pending: { job_id: string; text: string | null; status: string; kind: string | null }[] // status 'sent': typed into a Live terminal, not yet recorded
  last_problem: { job_id: string; status: string; message: string; at: string | null } | null
  /**
   * A Live terminal the chat can't account for: no Claude running in it, no transcript yet, or a
   * sent message Claude hasn't recorded while idle. `text` is the terminal's screen, usually a
   * prompt waiting for a keypress.
   */
  live_screen?: { reason: 'no_claude' | 'not_started' | 'not_received' | 'prompt'; text: string } | null
  /** An AskUserQuestion the Live terminal is waiting on; answer with answerConversationPrompt. */
  live_question?: LiveQuestion | null
  /**
   * Claude exited in the Live terminal, or the terminal ended unpaused: the folder's recent
   * sessions, any account, newest first, with this chat's own session marked `this_chat`.
   */
  live_resume?: ResumeChoice[] | null
}

export interface LiveQuestion {
  id: string // the tool_use id
  at: string | null
  questions: {
    question: string
    header: string | null
    multi_select: boolean
    options: { label: string; description: string | null }[]
  }[]
}

/** One per question: an option's index, or your own answer. */
export type LiveQuestionAnswer = { option: number } | { text: string }

/** A Claude session a Live chat can resume, with the account (config dir) that holds it. */
export interface ResumeChoice {
  session_id: string
  last_activity_at: string
  title: string | null
  account: string
  config_dir: string
  preview: { role: 'user' | 'assistant'; text: string } | null
  /** The session this chat holds (Codex: the one carrying this chat's note). */
  this_chat?: boolean
}

export interface FolderSession {
  account?: string
  session_id: string
  size: number
  last_activity_at: string
  title: string | null
  conversation_id: string | null
}
