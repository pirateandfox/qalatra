import { v4 as uuidv4 } from 'uuid';
import { openDb, nowIso, today, appendAiContext, nextRecurrenceDate, withTimestampZones } from '../db.js';
import { enrichTaskRows, getTaskDependencies, staleWhereClause } from './trust-signals.js';
import { selectFields, fieldsSchema, withoutBodies } from '../field-select.js';
import { NEXT_OCCURRENCE_SQL, nextOccurrenceRow } from '../../server/task-logic.js';
import { loadMeeting, meetingRecord } from '../../server/meeting-record.js';

// Freeform bodies get_task leaves out unless asked. A pipeline polling a task's status every pass
// otherwise re-reads the whole plan each time, and the plan is the bulk of the record.
const TASK_BODY_FIELDS = ['description', 'ai_context', 'notes'];
const SEARCH_TASK_FIELDS = 'id,title,status,task_type,context,project,due_date,surface_after,my_priority,assigned_agent,agent_path';
const AGENT_TASK_FIELDS = 'id,title,status,task_type,context,project,due_date,my_priority,assigned_agent,agent_path,job_id,job_status,job_started_at,job_completed_at';

// 'keep' (default, stored as NULL) leaves a missed occurrence active until it is completed or
// skipped; 'skip' lets the briefing roll it over. Mirrors db-worker normalizeMissedOccurrence.
function normalizeMissedOccurrence(value) {
  if (value == null || value === '' || value === 'keep') return null;
  if (value === 'skip') return 'skip';
  throw new Error("missed_occurrence must be 'keep' or 'skip'");
}

// The series' active occurrence when `task` is a finished occurrence of a recurring task. The
// series is keyed by its first occurrence's id (series_id on every later one).
function currentOccurrenceId(db, task) {
  if (!task.recurrence || task.status === 'active') return null;
  const series = task.series_id ?? task.id;
  return db.prepare(`SELECT id FROM tasks WHERE (series_id = ? OR id = ?) AND status = 'active' AND id != ? ORDER BY created_at DESC LIMIT 1`)
    .get(series, series, task.id)?.id ?? null;
}

const MISSED_OCCURRENCE_DESCRIPTION = 'Recurring tasks only. What happens when an occurrence passes its date undone: "keep" (default) leaves it active until it is completed or skipped, "skip" moves on to the next occurrence automatically. Use "skip" only for routines where a missed day does not matter.';

function spawnNextOccurrence(db, task, now) {
  if (!task.recurrence) return null;
  // Advance from the task's due_date (or start_date) to today-or-future in one shot,
  // so completing a long-overdue task spawns for today (or next future occurrence),
  // not for a date that's already in the past.
  const t = today();
  let baseDate = task.due_date ?? task.start_date ?? t;
  let nextDate = nextRecurrenceDate(baseDate, task.recurrence);
  while (nextDate && nextDate < t) {
    baseDate = nextDate;
    nextDate = nextRecurrenceDate(baseDate, task.recurrence);
  }
  if (!nextDate) return null;
  const next_task_id = uuidv4();
  // Shared with db-worker and the briefing rollover (server/task-logic.js); never starts in the Inbox.
  db.prepare(NEXT_OCCURRENCE_SQL).run(nextOccurrenceRow(task, { id: next_task_id, nextDate, now, reason: `Recurred from task ${task.id}` }));
  return { next_task_id, next_start_date: nextDate };
}

function queueSyncEntry(db, task_id, source, action, payload) {
  db.prepare(`
    INSERT INTO sync_log (id, task_id, source, action, payload, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'))
  `).run(uuidv4(), task_id, source, action, JSON.stringify(payload));
}

export const toolDefs = [
  {
    name: 'create_task',
    description: 'Create a new task. Returns the new task ID.',
    inputSchema: {
      type: 'object',
      properties: {
        title:           { type: 'string', description: 'Task title (required)' },
        description:     { type: 'string', description: 'Detailed task description / agent prompt' },
        context:         { type: 'string', description: 'Context slug. Use list_contexts to see the registered values.' },
        project:         { type: 'string', description: 'Project name within the context' },
        my_priority:     { type: 'integer', description: '1 (highest) to 5 (lowest)' },
        energy_required: { type: 'string', description: 'high | medium | low | async' },
        time_estimate:   { type: 'integer', description: 'Estimated duration in minutes (e.g. 30, 60, 90). Used for daily capacity planning.' },
        due_date:        { type: 'string', description: 'ISO date YYYY-MM-DD' },
        hard_deadline:   { type: 'boolean', description: 'True when due_date is a non-slippable drop-dead deadline.' },
        start_date:      { type: 'string', description: 'Do not surface before this date' },
        surface_after:   { type: 'string', description: 'Snooze/defer: surface on or after this date' },
        source:          { type: 'string', description: 'asana | notion | linear | github | manual' },
        source_id:       { type: 'string' },
        source_url:      { type: 'string', description: 'Deep link back to the original task/item' },
        source_priority: { type: 'string', description: 'Priority in the originating system' },
        tags:            { type: 'string', description: 'Comma-separated tags' },
        ai_context:      { type: 'string', description: 'Initial context note (day-stamped automatically; later notes append newest-last)' },
        status:          { type: 'string', description: 'active (default) | snoozed | backlog | archived' },
        task_type:       { type: 'string', description: 'task (default) | event | reminder | reading | coding | background. task is work the human does and sees in Priority. coding and background are agent work that runs out of sight on the Background tab (coding: code changes in a repo; background: any other agent-owned work such as research, filing or inbox sweeps); they never appear in Priority or the briefings. Agents can be assigned to any task type.' },
        event_time:      { type: 'string', description: 'HH:MM start time for events (e.g. 14:30). Null = all-day.' },
        end_time:        { type: 'string', description: 'HH:MM end time for events. If omitted, defaults to 1hr after event_time.' },
        parent_id:       { type: 'string', description: 'ID of parent task (for subtasks)' },
        recurrence:      { type: 'string', description: 'daily | weekdays | weekly | monthly — auto-respawns on completion. Also accepts full RRULE strings for precision (e.g. FREQ=WEEKLY;BYDAY=MO for every Monday, FREQ=MONTHLY;BYMONTHDAY=1 for 1st of month). Each occurrence is a new task; series_id (the first occurrence\'s id) is shared by all of them.' },
        missed_occurrence: { type: 'string', enum: ['keep', 'skip'], description: MISSED_OCCURRENCE_DESCRIPTION },
        agent_path:      { type: 'string', description: 'Absolute path to the agent folder to dispatch this task to.' },
        assigned_agent:  { type: 'string', description: 'Human-readable name of the agent assigned to this task (e.g. "Code Planner", "Research Agent"). Used to filter tasks by agent.' },
        links:           { type: 'array', items: { type: 'string' }, description: 'Array of URLs or file paths to attach to the task. Write workspace files relative to the workspace root (e.g. "projects/research/notes.md") so the link opens on every machine.' },
        inbox:           { type: 'boolean', description: 'Mark as inbox item — surfaces in a separate Inbox section for human review before scheduling. Use when creating tasks on behalf of the user that need triage.' },
        conversation_id: { type: 'string', description: 'If you are in a Qalatra conversation (your system prompt or QALATRA_CONVERSATION_ID gives its id): pass it, and the task is listed under that conversation.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_task',
    description: 'Update fields on a task. ai_context is appended (day-stamped, newest last) rather than overwritten, and its oldest entries are trimmed once it passes 50 entries or 8k characters — a visible "[…] N earlier entries trimmed" marker replaces them. Keep notes short; the full running history is not preserved forever.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id:         { type: 'string' },
        title:           { type: 'string' },
        description:     { type: 'string', description: 'Detailed task description / agent prompt (also accepted as "notes")' },
        notes:           { type: 'string', description: 'Alias for description — use either field name' },
        status:          { type: 'string', description: 'active | snoozed | backlog | archived | done' },
        context:         { type: 'string' },
        project:         { type: 'string' },
        my_priority:     { type: 'integer' },
        energy_required: { type: 'string' },
        time_estimate:   { type: 'integer', description: 'Estimated duration in minutes. Pass 0 or null to clear.' },
        due_date:        { type: 'string' },
        hard_deadline:   { type: 'boolean', description: 'True when due_date is a non-slippable drop-dead deadline.' },
        start_date:      { type: 'string' },
        surface_after:   { type: 'string' },
        source_url:      { type: 'string' },
        tags:            { type: 'string' },
        ai_context:      { type: 'string', description: 'New note to append (day-stamped automatically, newest last). Oldest entries are trimmed past 50 entries / 8k chars.' },
        task_type:       { type: 'string', description: 'task | event | reminder | coding | background | reading' },
        event_time:      { type: 'string', description: 'HH:MM start time for events. Null = all-day.' },
        end_time:        { type: 'string', description: 'HH:MM end time for events. Defaults to 1hr after event_time if omitted.' },
        recurrence:      { type: 'string', description: 'daily | weekdays | weekly | monthly | null to clear. Also accepts full RRULE strings (e.g. FREQ=WEEKLY;BYDAY=MO for every Monday).' },
        missed_occurrence: { type: 'string', enum: ['keep', 'skip'], description: MISSED_OCCURRENCE_DESCRIPTION },
        parent_id:       { type: 'string', description: 'ID of parent task (for subtasks). Pass empty string to clear.' },
        links:           { type: 'array', items: { type: 'object' }, description: 'Array of link objects e.g. [{"url": "projects/research/notes.md"}]. Replaces existing links. Write workspace files relative to the workspace root so the link opens on every machine.' },
        agent_path:          { type: 'string', description: 'Absolute path to the agent folder for this task. Pass empty string to clear.' },
        assigned_agent:      { type: 'string', description: 'Human-readable agent name (e.g. "Code Planner"). Pass empty string to clear.' },
        agent_autorun:       { type: 'boolean', description: 'Whether the agent should run automatically on a schedule.' },
        agent_autorun_time:  { type: 'string', description: 'HH:MM time for the daily auto-run (e.g. "05:00"). Requires agent_autorun: true.' },
        inbox:               { type: 'boolean', description: 'Set to false to clear from inbox (move to normal task list).' },
        transcript:          { type: 'string', description: 'Meetings: the meeting transcript.' },
        recording_url:       { type: 'string', description: 'Meetings: link to the recording.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'get_task',
    description: 'Get a single task by ID. description, ai_context and notes are omitted by default; their sizes are reported under `omitted`. Pass fields="description" (or "*") when the plan text is needed. Each occurrence of a recurring task has its own id: when task_id is a finished occurrence, current_occurrence_id names the series\' active one.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        fields:  { type: 'string', description: 'Comma-separated columns to return, e.g. "status,due_date,agent_path" or "description". Defaults to every column except description, ai_context and notes; "*" returns the complete record. id is always included; unknown names error.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'get_meeting',
    description: 'Everything about a meeting as one Markdown record: goal, the timed run sheet with what was covered and the notes taken, items not covered, follow-ups, other notes, the recording link and the transcript. Use this when told a meeting happened and given its id. '
      + 'Setting one up (a run sheet the human works through in the Qalatra meeting screen): create the meeting with create_task task_type="event", due_date, event_time "HH:MM", end_time, and description = the one goal; '
      + 'each timed block is a subtask (parent_id = meeting id) with time_estimate = minutes and description = what to do in it, created in order; '
      + 'each question or point to cover inside a block is a subtask of that block, with description = the prepared answer and tags = a label such as "Bug", "Missing", "Unclear" (add "Spend time here" for the important ones). Put a call link in links.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The meeting (event task) id.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'mark_reviewed',
    description: 'Mark a task as reviewed without changing any other task fields.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'get_stale_tasks',
    description: 'Return active/backlog non-recurring tasks whose last_reviewed_at is older than the review threshold. Defaults to 14 days for active tasks and 30 days for backlog; pass days to override both.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Optional override threshold in days.' },
      },
    },
  },
  {
    name: 'add_dependency',
    description: 'Mark task_id as blocked by blocked_by_task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        blocked_by_task_id: { type: 'string' },
      },
      required: ['task_id', 'blocked_by_task_id'],
    },
  },
  {
    name: 'remove_dependency',
    description: 'Remove a blocking relationship between task_id and blocked_by_task_id.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        blocked_by_task_id: { type: 'string' },
      },
      required: ['task_id', 'blocked_by_task_id'],
    },
  },
  {
    name: 'get_dependencies',
    description: 'Return tasks this task blocks and tasks this task is blocked by.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'search_tasks',
    description: 'Search tasks by keyword, context, status, task_type, tags, or assigned agent.',
    inputSchema: {
      type: 'object',
      properties: {
        query:          { type: 'string', description: 'Searches title, description, ai_context' },
        context:        { type: 'string', description: 'Context slug or label (e.g. "support" or "Customer Support"). Use list_contexts to see all values.' },
        status:         { type: 'string', description: 'active | snoozed | backlog | archived | done' },
        task_type:      { type: 'string', description: 'Filter by type: task | event | reminder | coding | background | reading' },
        tags:           { type: 'string' },
        assigned_agent: { type: 'string', description: 'Filter by assigned_agent name (partial match, case-insensitive)' },
        agent_path:     { type: 'string', description: 'Filter by agent_path folder (partial match, e.g. "store/agents/plan")' },
        series_id:      { type: 'string', description: 'Every occurrence of a recurring task: pass the series_id (or the id of the series\' first occurrence)' },
        limit:          { type: 'integer', description: 'Default 20' },
        fields:         fieldsSchema('id,title,status,due_date,my_priority', SEARCH_TASK_FIELDS),
      },
    },
  },
  {
    name: 'get_tasks_by_agent',
    description: 'List an agent\'s tasks with latest job status. Matches assigned_agent or agent_path. orphaned and timed_out are infrastructure states, not agent failures; timed_out sessions may be resumed.',
    inputSchema: {
      type: 'object',
      properties: {
        agent:      { type: 'string', description: 'Agent name or path fragment (partial match against assigned_agent OR agent_path, case-insensitive)' },
        status:     { type: 'string', description: 'Task status: active | snoozed | backlog | archived | done. Defaults to active.' },
        job_status: { type: 'string', description: 'Filter by latest agent job status: queued | running | done | failed | orphaned | timed_out | none (no job ever queued)' },
        context:    { type: 'string', description: 'Optional context filter' },
        limit:      { type: 'integer', description: 'Default 50' },
        fields:     fieldsSchema('id,title,status,agent_path,job_status,job_started_at', AGENT_TASK_FIELDS),
      },
      required: ['agent'],
    },
  },
  {
    name: 'complete_task',
    description: 'Mark a task as done. Queues a sync entry if the task has an external source.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        notes:   { type: 'string', description: 'Optional completion notes' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'snooze_task',
    description: 'Snooze a task until a future date. Reason is written to ai_context.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id:       { type: 'string' },
        surface_after: { type: 'string', description: 'ISO date to resurface (required)' },
        reason:        { type: 'string' },
      },
      required: ['task_id', 'surface_after'],
    },
  },
  {
    name: 'skip_task',
    description: 'Skip a recurring task for today. Marks it done with outcome=skipped and spawns the next occurrence. Use this instead of complete_task when the habit was not done.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'get_tasks_by_source',
    description: 'Get tasks from a specific external source (asana, linear, notion, github, manual), optionally filtered by context, status, or a specific source_id.',
    inputSchema: {
      type: 'object',
      properties: {
        source:    { type: 'string', description: 'asana | linear | notion | github | manual' },
        source_id: { type: 'string', description: 'Exact external ID to look up a specific task' },
        context:   { type: 'string', description: 'Optional context filter' },
        status:    { type: 'string', description: 'active | snoozed | backlog | done | archived. Defaults to active.' },
      },
      required: ['source'],
    },
  },
  {
    name: 'delete_task',
    description: 'Permanently delete a task and all its subtasks. Use only when the task is wrong/invalid, not just done or deferred.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'list_contexts',
    description: 'List all registered contexts with label, color, and task counts by status.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_context',
    description: 'Register a new context (client, project area, or life area) so it appears in the UI with proper label and color.',
    inputSchema: {
      type: 'object',
      properties: {
        slug:  { type: 'string', description: 'Unique identifier, lowercase, no spaces (e.g. "jamtronica")' },
        label: { type: 'string', description: 'Display name (e.g. "Jamtronica")' },
        color: { type: 'string', description: 'Hex color code (e.g. "#f59e0b"). Defaults to #888888.' },
      },
      required: ['slug', 'label'],
    },
  },
  {
    name: 'archive_task',
    description: 'Archive a task, optionally with a future resurface date.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id:       { type: 'string' },
        surface_after: { type: 'string', description: 'Optional: resurface on this date' },
        reason:        { type: 'string' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'list_projects',
    description: 'List all projects with their task counts. Use this before rename_project to see the current project names.',
    inputSchema: {
      type: 'object',
      properties: {
        include_archived: { type: 'boolean', description: 'Include archived projects (default false)' },
      },
    },
  },
  {
    name: 'rename_project',
    description: 'Rename a project. If the target name already exists, the two projects are merged (all tasks from "from" move to "to", the "from" project is deleted). Use this to clean up slug/title duplicates like "website" → "Website" or to consolidate projects.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Current project name (exact match)' },
        to:   { type: 'string', description: 'New project name. If this already exists, projects will be merged.' },
      },
      required: ['from', 'to'],
    },
  },
  {
    name: 'delete_context',
    description: 'Delete a context. Tasks referencing this context will have their context field cleared (set to null). Use list_contexts first to confirm the slug.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'The context slug to delete (exact match)' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'delete_project',
    description: 'Delete a project. Tasks referencing this project will have their project field cleared (set to null). Use list_projects first to confirm the name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The project name to delete (exact match)' },
      },
      required: ['name'],
    },
  },
];

// A conversation id an agent passed, kept only if that conversation exists: a guessed or stale id
// must not fail the task, it just goes unlinked.
const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A conversation id is kept when this server has that conversation, or when it has the shape of
// one: a chat can run on another Qalatra (a laptop copy of this agent's folder) while its agent's
// MCP points here, and the app lists the task under that chat by id. Anything else is dropped.
function knownConversation(db, id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  const trimmed = id.trim();
  try {
    if (db.prepare('SELECT id FROM conversations WHERE id = ?').get(trimmed)) return trimmed;
  } catch { /* conversations table not created yet (server never started on this DB) */ }
  return CONVERSATION_ID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export const handlers = {
  create_task(args, { caller } = {}) {
    const db = openDb();
    const id = uuidv4();
    const now = nowIso();
    db.prepare(`
      INSERT INTO tasks (
        id, title, description, status, my_priority, energy_required, context, project, tags,
        source, source_id, source_url, source_priority, due_date, hard_deadline, start_date, surface_after,
        created_at, updated_at, last_reviewed_at, ai_context, task_type, event_time, end_time, parent_id, recurrence,
        agent_path, assigned_agent, links, inbox, time_estimate, missed_occurrence, conversation_id
      ) VALUES (
        @id, @title, @description, @status, @my_priority, @energy_required, @context, @project, @tags,
        @source, @source_id, @source_url, @source_priority, @due_date, @hard_deadline, @start_date, @surface_after,
        @created_at, @updated_at, @last_reviewed_at, @ai_context, @task_type, @event_time, @end_time, @parent_id, @recurrence,
        @agent_path, @assigned_agent, @links, @inbox, @time_estimate, @missed_occurrence, @conversation_id
      )
    `).run({
      id,
      title:           args.title,
      description:     args.description      ?? null,
      status:          args.status          ?? 'active',
      my_priority:     args.my_priority     ?? null,
      energy_required: args.energy_required ?? null,
      context:         args.context         ?? 'personal',
      project:         args.project         ?? null,
      tags:            args.tags            ?? null,
      source:          args.source          ?? 'manual',
      source_id:       args.source_id       ?? null,
      source_url:      args.source_url      ?? null,
      source_priority: args.source_priority ?? null,
      due_date:        args.due_date        ?? null,
      hard_deadline:   args.hard_deadline   ? 1 : 0,
      start_date:      args.start_date      ?? null,
      surface_after:   args.surface_after   ?? null,
      created_at:      now,
      updated_at:      now,
      last_reviewed_at: now,
      ai_context:      args.ai_context ? appendAiContext(null, args.ai_context) : null,
      task_type:       args.task_type       ?? 'task',
      event_time:      args.event_time      ?? null,
      end_time:        args.end_time        ?? null,
      parent_id:       args.parent_id       ?? null,
      recurrence:      args.recurrence      ?? null,
      agent_path:      args.agent_path      ?? null,
      assigned_agent:  args.assigned_agent  ?? null,
      links:           args.links ? JSON.stringify(args.links) : null,
      inbox:           args.inbox ? 1 : 0,
      time_estimate:   args.time_estimate   ?? null,
      missed_occurrence: normalizeMissedOccurrence(args.missed_occurrence),
      conversation_id: knownConversation(db, caller?.conversation_id || args.conversation_id),
    });
    // Register the project so it appears in list/summary views (bug C22): those read exclusively
    // FROM the projects table, whose backfill runs only at server startup. Mirror db-worker.
    if (args.project) db.prepare(`INSERT OR IGNORE INTO projects (name) VALUES (?)`).run(args.project);
    const status = args.status ?? 'active';
    return withTimestampZones({ task_id: id, title: args.title, status, created_at: now }, 'tasks');
  },

  update_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);

    // Accept 'notes' as an alias for 'description' (legacy field name)
    if (args.notes !== undefined && args.description === undefined) args.description = args.notes;

    const mutableFields = [
      'title', 'description', 'status', 'my_priority', 'energy_required',
      'context', 'project', 'tags', 'source_url', 'due_date', 'hard_deadline', 'start_date', 'surface_after',
      'task_type', 'event_time', 'end_time', 'recurrence', 'parent_id', 'agent_path',
      'assigned_agent', 'agent_autorun', 'agent_autorun_time', 'inbox', 'time_estimate',
      'missed_occurrence', 'transcript', 'recording_url',
    ];
    if (args.missed_occurrence !== undefined) args.missed_occurrence = normalizeMissedOccurrence(args.missed_occurrence);

    const updates = {};
    const setClauses = [];
    if (args.agent_path !== undefined && args.agent_path !== task.agent_path) setClauses.push('claude_profile = NULL');

    // Reference/nullable fields that MUST become NULL (never '') when cleared. An empty
    // string here matches neither `parent_id IS NULL` nor any real id, so the task vanishes
    // from every top-level UI list while still active (bug C3). Mirror db-worker.js updateTask,
    // which converts '' → null on clear.
    const NULLABLE_ON_EMPTY = new Set(['parent_id', 'agent_path', 'assigned_agent']);

    for (const field of mutableFields) {
      if (args[field] !== undefined) {
        let v = args[field];
        if (v === '' && NULLABLE_ON_EMPTY.has(field)) v = null;
        updates[field] = typeof v === 'boolean' ? (v ? 1 : 0) : v;
        setClauses.push(`${field} = @${field}`);
      }
    }

    if (args.ai_context !== undefined) {
      updates.ai_context = appendAiContext(task.ai_context, args.ai_context);
      setClauses.push('ai_context = @ai_context');
    }

    if (args.agent_autorun !== undefined) {
      updates.agent_autorun = args.agent_autorun ? 1 : 0;
    }

    if (args.links !== undefined) {
      updates.links = JSON.stringify(args.links);
      setClauses.push('links = @links');
    }

    const didReviewRelevantChange = setClauses.length > 0;
    const now = nowIso();
    if (didReviewRelevantChange) {
      updates.last_reviewed_at = now;
      setClauses.push('last_reviewed_at = @last_reviewed_at');
    }

    updates.last_touched_ai = now;
    setClauses.push('last_touched_ai = @last_touched_ai');

    if (args.status === 'done' && task.status !== 'done') {
      updates.last_touched_human = now;
      setClauses.push('last_touched_human = @last_touched_human');
    }

    updates.task_id = args.task_id;
    db.prepare(`UPDATE tasks SET ${setClauses.join(', ')} WHERE id = @task_id`).run(updates);

    // Register a newly-assigned project (bug C22) so it shows in project listings; mirror db-worker.
    if (args.project) db.prepare(`INSERT OR IGNORE INTO projects (name) VALUES (?)`).run(args.project);

    // bug C14: setting status='done' on a recurring task via update_task must preserve the chain,
    // exactly like complete_task — otherwise the series silently dies (nothing rolls a done
    // recurring task forward). Set outcome, queue the sync entry, and spawn the next occurrence.
    let spawned = null;
    if (args.status === 'done' && task.status !== 'done' && task.recurrence) {
      db.prepare(`UPDATE tasks SET outcome = 'completed' WHERE id = ?`).run(args.task_id);
      if (task.source && task.source !== 'manual' && !task.orchestrator) {
        queueSyncEntry(db, args.task_id, task.source, 'completed', { title: task.title });
      }
      spawned = spawnNextOccurrence(db, task, now);
    }

    return { task_id: args.task_id, updated_fields: Object.keys(updates).filter(k => k !== 'task_id'), ...(spawned ?? {}) };
  },

  get_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);
    task.current_occurrence_id = currentOccurrenceId(db, task);
    return withoutBodies(enrichTaskRows(db, [task])[0], args.fields, TASK_BODY_FIELDS);
  },

  get_meeting(args) {
    const db = openDb();
    const m = loadMeeting(db, args.task_id);
    if (!m) throw new Error(`Task not found: ${args.task_id}`);
    return { meeting_id: m.meeting.id, title: m.meeting.title, finished: Boolean(m.meeting.outcome), record: meetingRecord(m) };
  },

  mark_reviewed(args) {
    const db = openDb();
    const task = db.prepare('SELECT id FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);
    const now = nowIso();
    db.prepare('UPDATE tasks SET last_reviewed_at = ?, last_touched_human = ? WHERE id = ?')
      .run(now, now, args.task_id);
    return withTimestampZones({ task_id: args.task_id, last_reviewed_at: now }, 'tasks');
  },

  get_stale_tasks(args) {
    const db = openDb();
    const days = args.days == null ? null : Number(args.days);
    const where = staleWhereClause(days);
    const stmt = db.prepare(`
      SELECT * FROM tasks
      WHERE status IN ('active', 'backlog')
        AND task_type != 'event'
        AND orchestrator IS NULL
        AND recurrence IS NULL
        AND ${where.sql}
      ORDER BY date(COALESCE(last_reviewed_at, created_at)) ASC,
               my_priority ASC NULLS LAST,
               due_date ASC NULLS LAST
    `);
    const rows = Number.isFinite(days) ? stmt.all(where.params) : stmt.all();
    return enrichTaskRows(db, rows, { daysOverride: Number.isFinite(days) ? days : undefined });
  },

  add_dependency(args) {
    const db = openDb();
    if (args.task_id === args.blocked_by_task_id) throw new Error('A task cannot depend on itself');
    const task = db.prepare('SELECT id FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);
    const blocker = db.prepare('SELECT id FROM tasks WHERE id = ?').get(args.blocked_by_task_id);
    if (!blocker) throw new Error(`Blocking task not found: ${args.blocked_by_task_id}`);
    const cycle = db.prepare(`
      WITH RECURSIVE chain(id) AS (
        SELECT blocked_by_task_id FROM task_dependencies WHERE task_id = @blocked_by_task_id
        UNION
        SELECT d.blocked_by_task_id
        FROM task_dependencies d
        JOIN chain c ON d.task_id = c.id
      )
      SELECT 1 FROM chain WHERE id = @task_id LIMIT 1
    `).get(args);
    if (cycle) throw new Error('Dependency would create a cycle');
    db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, blocked_by_task_id) VALUES (?, ?)')
      .run(args.task_id, args.blocked_by_task_id);
    const now = nowIso();
    db.prepare('UPDATE tasks SET last_reviewed_at = ?, last_touched_human = ? WHERE id = ?').run(now, now, args.task_id);
    return { task_id: args.task_id, blocked_by_task_id: args.blocked_by_task_id, ...getTaskDependencies(db, args.task_id) };
  },

  remove_dependency(args) {
    const db = openDb();
    const task = db.prepare('SELECT id FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);
    db.prepare('DELETE FROM task_dependencies WHERE task_id = ? AND blocked_by_task_id = ?')
      .run(args.task_id, args.blocked_by_task_id);
    const now = nowIso();
    db.prepare('UPDATE tasks SET last_reviewed_at = ?, last_touched_human = ? WHERE id = ?').run(now, now, args.task_id);
    return { task_id: args.task_id, blocked_by_task_id: args.blocked_by_task_id, ...getTaskDependencies(db, args.task_id) };
  },

  get_dependencies(args) {
    const db = openDb();
    return getTaskDependencies(db, args.task_id);
  },

  search_tasks(args) {
    const db = openDb();
    const conditions = [];
    const params = {};

    if (args.query) {
      conditions.push('(title LIKE @query OR description LIKE @query OR ai_context LIKE @query)');
      params.query = `%${args.query}%`;
    }
    if (args.context) {
      const ctx = db.prepare(
        `SELECT slug FROM contexts WHERE LOWER(slug) = LOWER(?) OR LOWER(label) = LOWER(?) LIMIT 1`
      ).get(args.context, args.context);
      conditions.push('context = @context');
      params.context = ctx ? ctx.slug : args.context;
    }
    if (args.status) {
      conditions.push('status = @status');
      params.status = args.status;
    }
    if (args.tags) {
      conditions.push('tags LIKE @tags');
      params.tags = `%${args.tags}%`;
    }
    if (args.assigned_agent) {
      conditions.push('assigned_agent LIKE @assigned_agent');
      params.assigned_agent = `%${args.assigned_agent}%`;
    }
    if (args.agent_path) {
      conditions.push('agent_path LIKE @agent_path');
      params.agent_path = `%${args.agent_path}%`;
    }
    if (args.task_type) {
      conditions.push('task_type = @task_type');
      params.task_type = args.task_type;
    }
    if (args.series_id) {
      conditions.push('(series_id = @series_id OR id = @series_id)');
      params.series_id = args.series_id;
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = args.limit ?? 20;
    const rows = db.prepare(
      `SELECT * FROM tasks ${where} ORDER BY my_priority ASC, due_date ASC LIMIT ${limit}`
    ).all(params);
    return selectFields(rows, args.fields ?? SEARCH_TASK_FIELDS);
  },

  get_tasks_by_agent(args) {
    const db = openDb();
    const pattern = `%${args.agent}%`;
    const conditions = [
      '(LOWER(t.assigned_agent) LIKE LOWER(@pattern) OR LOWER(t.agent_path) LIKE LOWER(@pattern))',
    ];
    const params = { pattern };

    const status = args.status ?? 'active';
    conditions.push('t.status = @status');
    params.status = status;

    if (args.context) {
      const ctx = db.prepare(
        `SELECT slug FROM contexts WHERE LOWER(slug) = LOWER(?) OR LOWER(label) = LOWER(?) LIMIT 1`
      ).get(args.context, args.context);
      conditions.push('t.context = @context');
      params.context = ctx ? ctx.slug : args.context;
    }

    const limit = args.limit ?? 50;
    let rows = db.prepare(`
      SELECT t.*,
             aj.id         AS job_id,
             aj.status     AS job_status,
             aj.started_at AS job_started_at,
             aj.completed_at AS job_completed_at
      FROM tasks t
      LEFT JOIN agent_jobs aj ON aj.task_id = t.id
        AND aj.id = (
          SELECT id FROM agent_jobs WHERE task_id = t.id ORDER BY created_at DESC LIMIT 1
        )
      WHERE ${conditions.join(' AND ')}
      ORDER BY t.my_priority ASC, t.due_date ASC
      LIMIT ${limit}
    `).all(params);

    if (args.job_status) {
      if (args.job_status === 'none') {
        rows = rows.filter(r => r.job_status == null);
      } else {
        rows = rows.filter(r => r.job_status === args.job_status);
      }
    }

    return { agent: args.agent, status, count: rows.length, tasks: selectFields(rows, args.fields ?? AGENT_TASK_FIELDS) };
  },

  complete_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);

    const now = nowIso();
    const note = args.notes ? `Completed: ${args.notes}` : 'Marked complete.';
    const ai_context = appendAiContext(task.ai_context, note);

    db.prepare(`
      UPDATE tasks SET status = 'done', outcome = 'completed', last_touched_human = @now, last_reviewed_at = @now, ai_context = @ai_context
      WHERE id = @id
    `).run({ now, ai_context, id: args.task_id });

    // An orchestrated task's orchestrator is the system of record and already knows it's done —
    // pushing a completion back would be noise at best and a stale overwrite at worst.
    if (task.source && task.source !== 'manual' && !task.orchestrator) {
      queueSyncEntry(db, args.task_id, task.source, 'completed', { title: task.title });
    }

    const next = spawnNextOccurrence(db, task, now);
    return { task_id: args.task_id, completed_at: now, ...( next ?? {}) };
  },

  skip_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);
    if (!task.recurrence) throw new Error(`Task ${args.task_id} is not a recurring task — use complete_task instead.`);

    const now = nowIso();
    const ai_context = appendAiContext(task.ai_context, 'Skipped.');

    db.prepare(`
      UPDATE tasks SET status = 'done', outcome = 'skipped', last_touched_human = @now, last_reviewed_at = @now, ai_context = @ai_context
      WHERE id = @id
    `).run({ now, ai_context, id: args.task_id });

    const next = spawnNextOccurrence(db, task, now);
    return { task_id: args.task_id, skipped_at: now, ...( next ?? {}) };
  },

  snooze_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);

    const reason = args.reason ?? 'No reason given.';
    const ai_context = appendAiContext(task.ai_context, `Snoozed until ${args.surface_after}: ${reason}`);

    const now = nowIso();
    db.prepare(`
      UPDATE tasks SET status = 'snoozed', surface_after = @surface_after,
      ai_context = @ai_context, last_touched_human = @now, last_reviewed_at = @now WHERE id = @id
    `).run({ surface_after: args.surface_after, ai_context, now, id: args.task_id });

    return { task_id: args.task_id, surface_after: args.surface_after };
  },

  get_tasks_by_source(args) {
    const db = openDb();
    const conditions = ['source = @source'];
    const params = { source: args.source };

    if (args.source_id) { conditions.push('source_id = @source_id'); params.source_id = args.source_id; }
    if (args.context)   { conditions.push('context = @context');     params.context   = args.context; }
    conditions.push('status = @status');
    params.status = args.status ?? 'active';

    return db.prepare(
      `SELECT id, title, status, context, project, due_date, my_priority, source_id, source_url, energy_required
       FROM tasks WHERE ${conditions.join(' AND ')}
       ORDER BY my_priority ASC NULLS LAST, due_date ASC NULLS LAST`
    ).all(params);
  },

  delete_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);
    const subtaskIds = db.prepare('SELECT id FROM tasks WHERE parent_id = ?').all(args.task_id).map(r => r.id);
    const allIds = [args.task_id, ...subtaskIds];
    const ph = allIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM task_dependencies WHERE task_id IN (${ph}) OR blocked_by_task_id IN (${ph})`).run(...allIds, ...allIds);
    db.prepare(`DELETE FROM notes       WHERE task_id IN (${ph})`).run(...allIds);
    db.prepare(`DELETE FROM agent_jobs  WHERE task_id IN (${ph})`).run(...allIds);
    db.prepare(`DELETE FROM attachments WHERE task_id IN (${ph})`).run(...allIds);
    db.prepare(`DELETE FROM sync_log    WHERE task_id IN (${ph})`).run(...allIds);
    db.prepare('DELETE FROM tasks WHERE id = ? OR parent_id = ?').run(args.task_id, args.task_id);
    return { deleted: args.task_id, title: task.title };
  },

  list_contexts() {
    const db = openDb();
    const rows = db.prepare(`
      SELECT
        c.slug, c.label, c.color,
        COALESCE(t.active,  0) as active,
        COALESCE(t.snoozed, 0) as snoozed,
        COALESCE(t.backlog, 0) as backlog,
        COALESCE(t.done,    0) as done
      FROM contexts c
      LEFT JOIN (
        SELECT context,
          SUM(CASE WHEN status = 'active'  THEN 1 ELSE 0 END) as active,
          SUM(CASE WHEN status = 'snoozed' THEN 1 ELSE 0 END) as snoozed,
          SUM(CASE WHEN status = 'backlog' THEN 1 ELSE 0 END) as backlog,
          SUM(CASE WHEN status = 'done'    THEN 1 ELSE 0 END) as done
        FROM tasks WHERE task_type != 'event'
        GROUP BY context
      ) t ON t.context = c.slug
      ORDER BY c.sort_order ASC NULLS LAST, c.label ASC
    `).all();
    return rows;
  },

  create_context(args) {
    const db = openDb();
    const slug = args.slug.trim().toLowerCase();
    const existing = db.prepare('SELECT slug FROM contexts WHERE slug = ?').get(slug);
    if (existing) throw new Error(`Context '${slug}' already exists.`);
    const maxOrder = db.prepare('SELECT MAX(sort_order) as m FROM contexts').get().m ?? 0;
    const label = args.label.trim();
    db.prepare('INSERT INTO contexts (slug, display_name, label, color, sort_order) VALUES (?, ?, ?, ?, ?)')
      .run(slug, label, label, args.color ?? '#888888', maxOrder + 1);
    return { slug, label, color: args.color ?? '#888888' };
  },

  list_projects(args) {
    const db = openDb();
    const includeArchived = args?.include_archived ?? false;
    const rows = includeArchived
      ? db.prepare('SELECT * FROM projects ORDER BY archived ASC, name ASC').all()
      : db.prepare('SELECT * FROM projects WHERE archived = 0 ORDER BY name ASC').all();
    const counts = db.prepare(`
      SELECT project, COUNT(*) as total,
        SUM(CASE WHEN status = 'active'  THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN status = 'backlog' THEN 1 ELSE 0 END) as backlog
      FROM tasks WHERE project IS NOT NULL GROUP BY project
    `).all();
    const countMap = {};
    for (const r of counts) countMap[r.project] = r;
    return rows.map(p => ({
      name: p.name,
      archived: p.archived === 1,
      active: countMap[p.name]?.active ?? 0,
      backlog: countMap[p.name]?.backlog ?? 0,
      total: countMap[p.name]?.total ?? 0,
    }));
  },

  rename_project(args) {
    const db = openDb();
    const { from, to } = args;
    if (!from || !to) throw new Error('Both "from" and "to" are required');
    if (from === to) throw new Error('"from" and "to" are the same');
    const existing = db.prepare('SELECT name FROM projects WHERE name = ?').get(to);
    db.transaction(() => {
      db.prepare('UPDATE tasks SET project = ? WHERE project = ?').run(to, from);
      if (existing) {
        db.prepare('DELETE FROM projects WHERE name = ?').run(from);
      } else {
        db.prepare('UPDATE projects SET name = ? WHERE name = ?').run(to, from);
      }
    })();
    return { ok: true, from, to, merged: !!existing };
  },

  delete_context(args) {
    const db = openDb();
    const slug = args.slug.trim();
    const existing = db.prepare('SELECT slug, label FROM contexts WHERE slug = ?').get(slug);
    if (!existing) throw new Error(`Context '${slug}' not found.`);
    const { changes } = db.prepare('UPDATE tasks SET context = NULL WHERE context = ?').run(slug);
    // Clear from agents table so rescan doesn't leave orphaned references that Claude would recreate
    db.prepare('UPDATE agents SET context = NULL WHERE context = ?').run(slug);
    db.prepare('DELETE FROM contexts WHERE slug = ?').run(slug);
    return { ok: true, deleted: slug, label: existing.label, tasks_cleared: changes };
  },

  delete_project(args) {
    const db = openDb();
    const name = args.name.trim();
    const existing = db.prepare('SELECT name FROM projects WHERE name = ?').get(name);
    if (!existing) throw new Error(`Project '${name}' not found.`);
    const { changes } = db.prepare('UPDATE tasks SET project = NULL WHERE project = ?').run(name);
    db.prepare('DELETE FROM projects WHERE name = ?').run(name);
    return { ok: true, deleted: name, tasks_cleared: changes };
  },

  archive_task(args) {
    const db = openDb();
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(args.task_id);
    if (!task) throw new Error(`Task not found: ${args.task_id}`);

    const reason = args.reason ?? 'Archived.';
    const resurfaceNote = args.surface_after ? ` Will resurface ${args.surface_after}.` : '';
    const ai_context = appendAiContext(task.ai_context, `Archived: ${reason}${resurfaceNote}`);

    const now = nowIso();
    db.prepare(`
      UPDATE tasks SET status = 'archived', surface_after = @surface_after,
      ai_context = @ai_context, last_touched_human = @now, last_reviewed_at = @now WHERE id = @id
    `).run({ surface_after: args.surface_after ?? null, ai_context, now, id: args.task_id });

    return { task_id: args.task_id, archived_until: args.surface_after ?? null };
  },
};
