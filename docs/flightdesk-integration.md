# FlightDesk integration

FlightDesk is an *integration*, not a dependency: standalone Qalatra runs identically with no
FlightDesk code active. Design record and decisions (D1–D28):
`flightdesk/docs/2026-09-17-orchestration-plan-shared.md`.

## What it does

FlightDesk decides **when** an agent should run and records that as a dispatch request addressed
to one agent user. Qalatra Server polls for those requests on its 30 s tick, turns each into an
agent job, and reports the job's lifecycle back. Nothing calls into the box; the only network
traffic is outbound HTTPS to FlightDesk. An empty poll costs no model tokens.

```
FlightDesk dispatch  ──poll──▶  Qalatra job  ──run──▶  agent  ──flightdesk CLI──▶  FlightDesk
      (REQUESTED)      (ACKNOWLEDGED → RUNNING → DONE | FAILED)
```

## Binding a folder

FlightDesk binds one AGENT user per agent folder, so the credential *is* the folder's identity.
Put a `.flightdeskrc` in the folder:

```json
{ "apiKey": "<that agent user's FlightDesk API key>", "apiUrl": "https://api.flightdesk.dev" }
```

`apiUrl` is optional (`FLIGHTDESK_API_URL` in the server environment overrides the default).
Folders without the file are not polled. There is deliberately no fallback to `~/.flightdeskrc`:
that would make every folder poll as the same user and hand one folder's dispatches to whichever
polled first. Add `.flightdeskrc` to the folder's `.gitignore`.

## What the agent sees

- The prompt is FlightDesk's, verbatim, plus — for a `RESUME` — an `## Answers` block Qalatra
  renders from the consumed answers, headed by a treat-as-data line.
- Environment: `FLIGHTDESK_TASK_ID`, `FLIGHTDESK_DISPATCH_ID`, `FLIGHTDESK_DISPATCH_KIND`, and
  when FlightDesk supplies them `FLIGHTDESK_TASK_URL`, `FLIGHTDESK_PREAMBLE_VERSION` — next to the
  usual `QALATRA_*` names.
- `FLIGHTDESK_API_KEY`, `FLIGHTDESK_API_URL` and (when the rc has `organizationId`)
  `FLIGHTDESK_ORGANIZATION_ID` from the folder's `.flightdeskrc`, on every job that runs in a
  bound folder (heartbeats and manual runs included, not only dispatches). The CLI honours these
  over any `.flightdeskrc` it would otherwise find by walking up from its cwd, so an agent that
  works from its repo root is still its own folder's agent user. They are set before
  `agent.config.env` / `settings.agentEnv` expand — so an entry can reference them, e.g.
  `"CLAUDE_MCP_FLIGHTDESK_AUTHORIZATION": "Bearer ${FLIGHTDESK_API_KEY}"` — and re-applied after,
  so those layers cannot replace them. A dispatch's `external_meta.env` may not set them either.
- One Qalatra task per FlightDesk task, created on first dispatch and bound through
  `tasks.orchestrator = 'flightdesk'` / `orchestrator_ref = <FlightDesk task id>`. `source` and
  `source_url` keep saying where the task was born.
- `resumeSession: false` on a dispatch starts the turn on a fresh session; otherwise the task's
  latest session *from the same folder* resumes. Two folders can work one FlightDesk task (a
  builder and a QA agent), and each keeps its own conversation.

## A QA agent folder

FlightDesk sends preview QA (trigger `QA_PREVIEW_TRIGGER`, phase `CODE_REVIEW`) as an ordinary
`CUSTOM` dispatch to the task's QA assignee. When that assignee is an agent user bound to a folder
on a box, Qalatra runs it like any other dispatch. Nothing QA-specific is built in. The folder needs:

- **Its own `.flightdeskrc`** holding the QA agent user's key ("Nova QA"), never the builder's.
  Each folder with an rc is polled with its own credential, so a QA folder and the builder's folder
  on one box poll separately. The folder must sit inside the box's scan root and hold an
  `agent.config`, or the scan never finds it and it is never polled. Nesting under another agent's
  folder is fine.
- **The MCP authorization override.** The box's FlightDesk MCP entry sends
  `${CLAUDE_MCP_FLIGHTDESK_AUTHORIZATION}`, which is the *box's* identity. The tools QA depends on
  (`record_qa_result`, `get_preview_pass`, `request_human_qa`) check that the caller is the task's
  assigned agent, so the folder must override it with its own key:
  `"env": { "CLAUDE_MCP_FLIGHTDESK_AUTHORIZATION": "Bearer ${FLIGHTDESK_API_KEY}" }`.
  `FLIGHTDESK_API_KEY` is filled from the folder's rc before `env` expands. The fleet's `.zshrc`
  skips re-sourcing the box's MCP env inside a job (`QALATRA_JOB_ID` set), so the override survives
  the login shell. The `flightdesk` CLI (screenshot upload with `task attachments add`,
  `preview pass`) reads `FLIGHTDESK_API_KEY` from the environment and needs nothing extra.
- **No worktree.** Leave `worktrees` unset. The job runs in the folder itself, and nothing in the
  dispatch path assumes a git checkout or a branch. At most one QA run happens at a time per folder
  (the folder is its own `concurrency_key`). It runs beside the builder's jobs, not behind them.
- **Memory for a browser.** Playwright's Chromium started by the agent (for example through a
  Playwright MCP server) runs inside the job's cgroup scope and counts against `memory_high` /
  `memory_max`, which default to 1G / 2G. 1G throttles a browser on a heavy app, so give a QA folder
  `"memory_high": "2G", "memory_max": "3G"`. Size the box's `qalatra-agents.slice` for it: QA and a
  build can run at once, so the slice needs room for both (3G + 2G here), or the slice limit kills
  one of them first. An OOM kill ends the dispatch as `FAILED`, with the OOM headline leading
  `diagnostics.text` (kind `error` until FlightDesk accepts `oom`) and `resumable: true`.
- **A fresh session each time.** FlightDesk sends QA with `resumeSession: false`. A builder's later
  fix turn resumes the builder's own session, not QA's.

Example `agent.config`:

```json
{
  "name": "Nova QA",
  "description": "Browser QA of store-core changes on FlightDesk previews: checks spec, behaviour, visuals and staging data, then records a verdict in FlightDesk or hands off to human QA",
  "context": "northwind",
  "command": "claude --dangerously-skip-permissions",
  "env": { "CLAUDE_MCP_FLIGHTDESK_AUTHORIZATION": "Bearer ${FLIGHTDESK_API_KEY}" },
  "memory_high": "2G",
  "memory_max": "3G"
}
```

## Lifecycle reporting

| Qalatra | FlightDesk |
|---|---|
| job queued | `ACKNOWLEDGED` + `qalatraJobId` |
| process up | `RUNNING` |
| `done` | `DONE` + `resultTail` (8 KB), `resultLength`, `resumable` |
| `failed` / `timed_out` / `orphaned` | `FAILED` + `diagnostics { kind, text }`, `resumable` |

`diagnostics.kind` ∈ `error | timed_out | orphaned | launch_failed | dependency_down`. Only `error`
is the agent's own failure. FlightDesk's ladder cannot step backwards, so reporting always walks
it to the target and treats "already past that" as success — a lost ack or a restart between
steps is harmless, and the next poll reconciles anything FlightDesk still holds open. A server
restart does not end a running job: the next instance re-adopts it and the dispatch stays RUNNING
until the job really finishes. A job that ended while the server was down is reported DONE/FAILED
from its recorded exit. Only a job whose process is gone is reported `FAILED / orphaned`, with
`resumable: true` when its session id survived, and only after boot reconciliation has run.

Rules the poller follows: dedupe by dispatch id (`agent_jobs.external_ref`, unique); skip requests
whose task is blocked; consume answers server-side before queuing a `RESUME`; within one batch a
`RESUME`/`ANSWER` runs before older kinds on the same task. At most one job runs per agent folder
at a time (`concurrency_key`) — unless the folder sets `"worktrees": true`, in which case each
FlightDesk task gets its own git worktree and its own key, so different tasks run in parallel and
one task's dispatches still serialize. The worktree is removed when the bound task closes. Stage
prompts must be worktree-safe there: `git checkout <base>` fails in a worktree because the main
tree has the base checked out, so use `git fetch origin <base> && git switch --detach
origin/<base>` (or create the task branch from `origin/<base>`).

`diagnostics.kind` `oom` (a run killed by its memory limit) is reported to FlightDesk as `error`,
with the OOM headline leading the text, until FlightDesk's enum accepts it.

## The bound Qalatra task

One Qalatra task per FlightDesk task (`orchestrator='flightdesk'`, `orchestrator_ref=<task id>`),
reused by every dispatch for it (plan, build, closeout). It is always `task_type='coding'`, pinned
by `bindTaskOrchestrator` on every bind and backfilled at boot, and every owner-facing list (today/
priority, inbox, briefings, EOD triage, stale reviews, overdue, `get_todays_tasks`) additionally
excludes `orchestrator IS NOT NULL`, so it shows only in the Coding view.

It closes itself when FlightDesk is finished with it: the FlightDesk task's `phase` is `DONE`,
it is `archived`, or `userTask` says it no longer exists — **and** no job for the Qalatra task is
queued or running. Checked when a bound job ends and by a sweep every 15 minutes (the first,
a minute after boot, doubles as the backfill). Closing appends
`Closed: FlightDesk task <id> is DONE; no pending jobs.` and writes nothing back — no dispatch
update, no `sync_log` entry (MCP `complete_task` also skips its sync entry for orchestrated tasks).
A new dispatch for a closed task reopens the same task inside `queueExternalJob`.

## Session operations (`SESSION_OP`, D28)

Some of what a pipeline agent does to a cloud session needs no judgement — relay "CI failed on
PR #12", nudge a rebase, click Create PR, archive after merge, read whether the session is idle.
FlightDesk asks for these as `SESSION_OP` dispatches and **Qalatra Server executes them inline on
the tick through claude-bridge** (`server/session-ops.js`, MCP over HTTP on `localhost:7878`;
`CLAUDE_BRIDGE_URL` overrides). No agent job, no tokens. Only this box can do it: the bridge is a
Chrome window logged into this box's account, so it is never reachable from FlightDesk.

Spec: `{ op: inject | state | archive | create_pr, sessionId, templateId?, prompt?, params? }` —
as fields on the request, under `sessionOp`, or as JSON in `prompt` until FlightDesk has columns.

- `inject` requires a `templateId`: Qalatra never composes an injected prompt and refuses one that
  is not from a FlightDesk-owned template. It does not inspect the text. `DONE` only when the
  bridge verified the prompt landed as a new turn in *that* session; otherwise `FAILED` with
  `inject unverified` and no retry (a retry of an inject that did land double-posts).
- `state` returns `{ state, workerStatus, needsHuman, approval, prUrl, branch, lastTurnAt,
  lastTurnRole, lastTurnEndsWithQuestion }` so "ended asking a human" is visible without an agent.
  With Claude Bridge 0.1.18 it also forwards `resolvedApprovals`, `resolvedApprovalsCursor` and
  `resolvedApprovalsTruncated` verbatim (omitted when the bridge doesn't send them). No
  `resolved_since` is passed — FlightDesk dedupes on `(approvalId, questionIndex, seq)` — and
  `resolvedApprovalsError` is never reported.
- Lifecycle is `REQUESTED → DONE | FAILED` directly; on a FlightDesk without that exception the
  reporter falls back to walking the ladder.
- Every executed op is recorded in `external_ops`; a re-delivered request is answered from the
  ledger, never executed twice.
- Deferred, unacked, while any job holds the folder — that agent may be mid-inject itself.
- Bridge unreachable, or the daemon reporting "Chrome not connected", is `FAILED /
  dependency_down`, which FlightDesk's per-box circuit breaker is meant to act on.
- Claude Bridge 0.1.19 errors are routed by their `[CODE]`, never by prose or Details:
  `SESSION_NOT_FOUND` / `INVALID_SESSION_ID` are an unknown session (text keeps the words
  "unknown session", which FlightDesk matches for archive); `NOT_AUTHENTICATED` and a
  `PAGE_UNREADABLE` about the tab (`no_tab`, `tab_crashed`, `content_unreachable`, `error_screen`,
  `sidebar_empty`, `dialog_open`, or any with `details.recovery`) are `dependency_down`;
  `TIMEOUT`, `SESSION_ARCHIVED`, other `PAGE_UNREADABLE` and uncoded UI failures ("Create PR button
  not found") are plain `error`. Archiving an already-archived session is `DONE`. Diagnostics text
  leads with the code; only `lookup.status/apiStatus`, the page reason and `recovery` travel from
  Details (also as an additive `bridgeError`). Page text — `bodyText`, dialog labels/text, quoted
  runs in the bridge's message — never leaves the box.
- `state` also returns `pageIssue` (`{ reason, errorScreen, dialogs: <count>, sidebarRows,
  composer }`) and `recovered`; with a `pageIssue`, a null `prUrl`/`branch` means "not read", not
  "none". `inject`/`archive` return `recovered`. These are additive; FlightDesk strips them today.

## Report outbox

A job's final report (DONE / FAILED, and a session op's result) goes through the
`external_reports` table instead of straight to the network. The poll's reconcile used to be the
only retry, and it works only while FlightDesk still lists the dispatch. FlightDesk stops listing a
RUNNING dispatch, so one failed request could leave a dead turn RUNNING there forever.

- The job's terminal write (`finishAgentJob`, `resetStuckJobs`) records that a report is owed, in
  the same transaction. A crash before the integration builds the report therefore loses nothing;
  the report is rebuilt from the job row.
- The hook (`onJobFinished`, `reportOrphaned`, a session op) stores the exact payload, then sends
  it. Delivered → the row is deleted. A transport error, a 5xx, a rejected or missing credential
  → retried on the 30 s tick with backoff (30 s doubling to 15 min), across restarts.
- "Dispatch not found" is dropped at once. Any other GraphQL rejection is dropped after 10
  attempts, and anything still owed after a week is dropped. Every drop is logged.
- The poll's reconcile sends a stored report right away, ignoring the backoff, because FlightDesk
  just showed it is reachable. The first payload stored wins.
- `GET /api/v1/integrations` shows `reports.pending`. Covered by section 14 of
  `npm run test:flightdesk-dispatch`, which tests a network cut, a restart, a crash before the hook
  runs, an orphan, a missing credential and an unknown dispatch.

## CLI outbox replay

When the FlightDesk CLI cannot reach FlightDesk from inside a job (`questions ask`, `turn end`,
`task comment`), it writes the GraphQL it failed to send as
`<folder>/.flightdesk-outbox/<ulid>.json` — `{ "query", "variables", "attemptedAt" }`. Each poll
replays that folder's files in name order: sent → deleted; rejected by FlightDesk (deterministic)
→ moved to `failed/` with a reason file; transport failure → left for next time. Counts show in
the status endpoint and the Integrations settings panel.

## Operating

- `GET /api/v1/integrations` — per-folder status: last poll, last success, last error, whether
  the credential was rejected, open request count.
- `POST /api/v1/integrations/flightdesk/poll` — poll now. Bypasses the rejected-credential backoff, so
  a fixed key can be confirmed immediately.
- A rejected credential (401) is retried every 5 minutes on the automatic tick so the attempt stays
  visible; verified on a canary server on 2026-09-18 (rejected within one tick, recovered at the 5-minute retry).
- `settings.flightdeskEnabled = false` turns the integration off without removing any file.
- Settings → Integrations shows each bound folder's last poll, errors, and counts.
- Tests: `npm run test:flightdesk-dispatch`, `npm run test:job-concurrency`.

## Layers (the boundary rule)

Generic core, in `db-worker.js` / `server/workers.js` / `server/session-ops.js`: `queueExternalJob`,
`external_ref` / `external_meta` / `resume_session` on jobs, `orchestrator` / `orchestrator_ref` on
tasks, the `external_ops` ledger, `onJobStarted` / `onJobFinished` / `orphanedAtBoot` hooks,
`externalEnv`, `diagnosticsKindFor`, and the claude-bridge session-ops client.
FlightDesk-specific, in `server/integrations/flightdesk/`: the rc loader, the GraphQL client, the
dispatcher, and the tick. A second orchestrator would use the same core surface.
