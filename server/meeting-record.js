// A meeting is an event task laid out as a run sheet:
//   event task            → the meeting. description = the goal, notes = "anything else",
//                           transcript / recording_url, outcome = the finished record.
//   subtask               → a timed block. time_estimate = its minutes (start times count down
//                           from the event's time), description = what to do, notes = block notes.
//   subtask of a block    → an item to cover. done = covered, description = the prepared answer,
//                           notes = the reaction / finding, tags = its label (Bug, Missing, …).
//   task tagged meeting:<id> → a follow-up created in the meeting.
//
// meetingRecord() turns that into one Markdown record: what the app copies as a prompt, what
// "Finish meeting" saves on the meeting, and what MCP get_meeting returns to an agent. Shared by the
// DB worker and the MCP server; both hand it a better-sqlite3 handle.

export const MEETING_TAG_PREFIX = 'meeting:'

export function meetingTag(id) {
  return `${MEETING_TAG_PREFIX}${id}`
}

/** The meeting, its blocks with their items, and its follow-ups. Null if there is no such task. */
export function loadMeeting(db, id) {
  const meeting = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
  if (!meeting) return null
  const children = parentId => db.prepare(
    "SELECT * FROM tasks WHERE parent_id = ? AND status != 'archived' ORDER BY sort_order ASC NULLS LAST, created_at ASC",
  ).all(parentId)
  const blocks = children(id).map(b => ({ ...b, items: children(b.id) }))
  const tag = meetingTag(id)
  const followups = db.prepare(
    "SELECT id, title, status, due_date, agent_path, tags FROM tasks WHERE tags IS NOT NULL AND (',' || replace(tags, ' ', '') || ',') LIKE ? ORDER BY created_at ASC",
  ).all(`%,${tag},%`)
  return { meeting, blocks: withStartTimes(meeting, blocks), followups }
}

/** Each block's start, counted from the event's time by the blocks' minutes. */
function withStartTimes(meeting, blocks) {
  const m = /^(\d{1,2}):(\d{2})/.exec(meeting.event_time ?? '')
  let at = m ? Number(m[1]) * 60 + Number(m[2]) : null
  return blocks.map(b => {
    const start = at == null ? null : `${Math.floor(at / 60) % 24}:${String(at % 60).padStart(2, '0')}`
    if (at != null) at += Number(b.time_estimate) || 0
    return { ...b, start }
  })
}

function tagsOf(task) {
  return String(task.tags ?? '').split(',').map(t => t.trim()).filter(t => t && !t.startsWith(MEETING_TAG_PREFIX))
}

function section(title, body) {
  const text = String(body ?? '').trim()
  return text ? `## ${title}\n\n${text}\n` : ''
}

/** The whole meeting as Markdown. */
export function meetingRecord({ meeting, blocks, followups }) {
  const when = [meeting.due_date, meeting.event_time && (meeting.end_time ? `${meeting.event_time}–${meeting.end_time}` : meeting.event_time)].filter(Boolean).join(' ')
  const head = [
    `# Meeting: ${meeting.title}`,
    '',
    `- Meeting id: ${meeting.id}`,
    when && `- When: ${when}`,
    meeting.context && `- Context: ${meeting.context}`,
    meeting.project && `- Project: ${meeting.project}`,
    meeting.recording_url && `- Recording: ${meeting.recording_url}`,
    '',
  ].filter(v => v !== null && v !== undefined && v !== false).join('\n')

  const sheet = blocks.map(b => {
    const mins = Number(b.time_estimate) || 0
    const lines = [`### ${b.start ? `${b.start} · ` : ''}${b.title}${mins ? ` (${mins} min)` : ''}${b.status === 'done' ? ' — done' : ''}`]
    if (b.description?.trim()) lines.push('', `Plan: ${b.description.trim()}`)
    for (const it of b.items) {
      const tags = tagsOf(it)
      lines.push('', `- [${it.status === 'done' ? 'x' : ' '}] ${it.title}${tags.length ? ` (${tags.join(', ')})` : ''}`)
      if (it.description?.trim()) lines.push(`  - Prepared answer: ${it.description.trim().replace(/\n+/g, ' ')}`)
      if (it.notes?.trim()) lines.push(`  - In the meeting: ${it.notes.trim().replace(/\n+/g, ' ')}`)
    }
    if (b.notes?.trim()) lines.push('', `Notes: ${b.notes.trim()}`)
    return lines.join('\n')
  }).join('\n\n')

  const notCovered = blocks.flatMap(b => b.items.filter(i => i.status !== 'done').map(i => `- ${i.title} (${b.title})`))
  const follow = followups.map(f => `- [${f.status === 'done' ? 'x' : ' '}] ${f.title}${f.due_date ? ` (due ${f.due_date})` : ''}${f.agent_path ? ` · agent ${f.agent_path.split('/').filter(Boolean).pop()}` : ''} · task ${f.id}`)

  return [
    head,
    section('Goal', meeting.description),
    sheet ? `## Run sheet\n\n${sheet}\n` : '',
    section('Not covered', notCovered.join('\n')),
    section('Follow-ups', follow.join('\n')),
    section('Other notes', meeting.notes),
    section('Transcript', meeting.transcript),
  ].filter(Boolean).join('\n')
}

/** The record with an instruction in front of it, for pasting into an AI chat. */
export function meetingPrompt(record) {
  return [
    'This meeting happened. Below is its record from Qalatra: the plan, what was covered, the notes taken during it, the follow-ups, and the transcript if there is one.',
    'Write a summary of the meeting: what was decided, what each person said that matters, what is still open, and the follow-ups with owners and dates. Point out anything in the transcript that the notes missed.',
    '',
    record,
  ].join('\n')
}
