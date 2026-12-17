# Qalatra agent workspace — design brief (for Claude Design)

_This [2026-12-02 brief](https://github.com/pirateandfox/qalatra/commit/e016a0f8cde4b6740ccabf803166c0e03b5265bc) incorporates follow-ups from @justinhandley that day.
The screens can rely on the fields below as the backend takes shape._

## Goal

Support a user who runs 8–10 long-lived Claude agents in Warp terminals and wants to move
that work into Qalatra. Today the user starts `claude` in each project folder.
Questions those agents ask get buried in long streams; sessions are terminals, not conversations.

This round makes **agents and conversations with them** a first-class part of Qalatra, next to tasks,
and gives Qalatra a stronger, more personable visual identity. Many AI products make their agents
stand out with avatars and personality; Qalatra's agents are currently hidden in Settings.

## Scope of this design round

Design deeply: navigation, visual language, and the seven screens below. Out of scope this round
(they inherit the new visual language later): Settings, Habits, Daily Note, Reading, Backlog,
Heartbeats, Files, Threads.

Platforms: desktop Electron app first (≥1280px wide, sidebar + main + optional detail panel), but every
screen must also work on a phone (Qalatra has an iOS/Android app that renders the same UI).
Dark theme is primary; light theme must also work.

Current theme tokens, for reference (free to change): bg `#0f1117`, surface `#1a1d27`, border
`#2e3250`, text `#e2e8f0`, muted `#64748b`, accent `#4f9cf9`.

## 1. Navigation

Current left sidebar: Priority, Code, Terminals, Files, Reading, Projects, Backlog, Habits,
Heartbeats, Threads, plus Daily Note / Settings / Theme buttons. Items can be hidden per backend.

New order and naming:

1. **Tasks** — replaces Priority. Tabs at the top of the screen: **Priority** (today's list, the
   current Priority view) and **Background** (what the "Code" item shows today: tasks being worked
   by agent jobs, grouped Running / Queued / Idle). "Code" leaves the sidebar.
2. **Agents** — new top-level item, second. Badge: number of things waiting on the user (open
   questions + permission requests + stopped loops).
3. **Questions** — or a badge/entry inside Agents; designer's call. It must be reachable in one click
   from anywhere, with a count.
4. Projects, Terminals, then the rest as today.

## 2. Agents (list)

An **agent** is a folder under the projects directory (e.g. `studio/flightdesk-pm`) that has
been registered with Qalatra. Fields: `name`, `path`, `project` (context such as `studio`,
`northwind`, `wholesale`, `personal`), `avatar` (uploaded image, or a generated icon/emoji + colour when
none), `description` (one line), `runs_on` default (`laptop` 💻 or `cloud` ☁), `favorite` (bool),
`hidden` (bool).

Per agent, derived: count of live conversations, count waiting on the user, last activity time, and
whether anything is currently working.

Needs:
- Grid of cards (avatar-forward, personality) with a compact list alternative.
- **Favorites pinned at the top**, always.
- Sort (last activity, name, waiting-on-me) and filter by project; show/hide hidden agents.
- Clear visual state per agent: idle, working (animated), waiting on you (strong, attention colour).
- Add agent (pick a folder), edit agent (name, avatar upload, project, default location).

## 3. One agent

Header: avatar, name, project, path, default location, Favorite toggle.

Body: **its conversations**. An agent can have several at once (for example, two independent
tasks with the same agent). Each row: title (auto from first message, editable), state, location badge, last
activity, open-question count, optional linked task. Actions: **New conversation**, open,
play/pause, close, archive. Archived/closed conversations collapsed under "Closed" with a
**Clear** action.

## 4. A conversation (the main new screen)

A conversation is one Claude Code session with an agent. It renders as a chat, not a terminal,
read from Claude's own session transcript, so the **entire** history is kept and scrollable — loops
that run for days, hundreds of turns. Must scroll fast on a phone.

Fields: `title`, `agent`, `session_id`, `location` (`laptop` / `cloud`), `mode`, `state`,
`created_at`, `last_activity_at`, `linked_task` (optional).

**Modes** (chosen at creation, changeable):
- **Live** (default): a long-running Claude process. The user's messages and answers are pushed into
  it immediately, even while it is mid-loop.
- **Turns**: for slow conversations checked rarely. Each message resumes the session, runs one turn,
  and the process exits. Nothing held open on the server.

**States** — each needs a distinct, glanceable treatment in the list, the agent card and the header:
- **Working** — the agent is mid-turn or mid-loop.
- **Waiting on you** — an open question or permission request, or the loop has stopped and wants
  input. The most important state to make visible.
- **Paused** — no process running. Auto-pauses after a period with nothing running; also a manual
  Pause button. Opening a paused conversation does **not** start it; it resumes only when the user
  sends a message ("click through ten agents, nothing starts").
- **Closed** — finished and archived.

Transcript elements to design:
- The user's messages and the agent's replies (markdown, code blocks).
- **Tool activity** — collapsed by default into compact one-liners ("Edited 3 files", "Ran tests ✓",
  "Called FlightDesk: list_tasks"), expandable. Long loops produce thousands of these; they must not
  bury the conversation.
- **Question cards** (see 6) inline where they were asked, answerable in place.
- **Permission cards**: "Agent wants to run `op read op://…`" — Allow once / Always allow / Deny.
- **Compaction marker**: Claude periodically compacts long sessions; show where.
- A "jump to latest" and "jump to next unanswered" control.

Composer: text input, attach files, send. While Live and working, sending still works (message is
delivered into the running loop).

Header actions: Pause/Play, **Close** (runs the user’s wrap-up routine — a configurable per-agent
prompt, default: "Is anything left hanging we haven't discussed? If not, commit all your work and
make sure everything is synced." The reply is shown; the conversation archives only if nothing is
left open), **Open terminal** (the raw Claude TUI on the same session, as an escape hatch), link to
task, location badge 💻/☁.

## 5. Tasks (Priority | Background tabs)

Keep the existing Priority list behaviour (sections, task rows, detail panel on the right); this is
mostly a visual refresh plus the tab switcher. Background tab = today's Code view: tasks with agent
jobs, Running / Queued / Idle, each row showing the agent's avatar.

## 6. Questions inbox

One page with every open question from every agent and every box (laptop, cloud).

Question fields: `agent`, `conversation`, optional `task`, `asked_at`, `title`, `context` (what is
being decided — self-contained, so it can be answered without reading the transcript), `options`,
`recommendation`, `default_if_unanswered`, `answer_type` (`single_choice`, `multi_choice`,
`free_text`), `blocking` (bool), `status` (`open`, `answered`, `withdrawn`, `expired`).

Needs:
- Grouped by agent (avatar), then conversation/task; **oldest blocking first**.
- Answer in place: radio, checkboxes, free text; the recommendation pre-highlighted.
- After answering: "Delivered to agent" confirmation (Live conversations get it immediately).
- Age indicator; nudge styling past N hours blocked.
- Later (design a placeholder only): "Share this question set" link for someone outside Qalatra.

## 7. Project overview

A project should be the combination of its **agents** and its **tasks**: agent cards (with state)
across the top, the project's tasks below (grouped by status), open questions for the project, and
recent activity. Replaces the current project dashboard.

## Terminals (no redesign, one addition)

Terminals stay as they are, but each terminal tab shows where it runs: 💻 laptop or ☁ cloud. Local
and cloud terminals sit side by side.

## Deliverables wanted

Clickable HTML screens using realistic data (agents like "FlightDesk PM", "Northwind Ops", "Qalatra
Dev", "Ivy"; a conversation mid-loop clearing FlightDesk tasks with two open questions and one
permission request). Desktop and phone layouts for Agents, one agent, a conversation, and the
Questions inbox. A small set of visual tokens (colour, type, spacing, state colours) the
implementation can adopt.
