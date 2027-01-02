# Qalatra - Developer AGENTS.md

Shared source of truth for Codex and Claude agents working in this repository.

Qalatra is a task management system with a local SQLite database owned by Qalatra Server, an MCP server for agent integration, and desktop and mobile clients.

## Portable code and examples

- Take owner, agent, delegate, context and instance identities from configuration or stored records. Never give a particular name, folder or email special behavior. Use roles such as “the owner” and “the asking agent” in comments and product copy.
- Use fictional people, agents and projects in tests, tool descriptions, UI examples and documentation. Use reserved example domains and synthetic data. Keep personal contact details, workstation paths and live fleet inventories out of the repository.
- Resolve locations from the checkout, the current home directory or an environment setting. Keep credentials outside the checkout.
- When a developer decision needs attribution, use the verified GitHub handle and link the relevant commit, issue or pull request when available. Preserve authorship, licenses, copyright, public repository URLs and shipped application identifiers.

---

## Architecture

```
~/IdeaProjects/qalatra/
├── electron-main.js        ← Electron main process; starts Qalatra Server, terminal pty, updater, app menu
├── server/                 ← Authenticated headless HTTP API; owns /api/v1, DB access, MCP child, workers, backups, tokens, service management
│   └── http.js             ← Shared HTTP response, CORS, body parsing, and file streaming helpers
│   └── threads.js          ← Agent-to-agent threads: schema + logic shared by db-worker and MCP; reply turns, peers, mirrors (docs/agent-to-agent-threads.md)
│   └── thread-peers.js     ← Cross-box thread sync: polls peers, applies mirrors, delivers the outbox (pull only)
│   └── questions.js        ← Questions inbox: schema + logic shared by db-worker and MCP (ask_question / get_answers); any agent, structured answers; `message_approval` questions carry a drafted email/Slack reply plus the thread it answers (MessageApprovalCard), the agent sends only the approved `message_text`, and a redraft reopens the same question (`replaces`); answering a blocking question an agent job asked about its task, after that run ended, queues a follow-up job that resumes the agent's session with the answer (`taskToWake`; not for orchestrated, finished or busy tasks); another agent can relay the human's answer with MCP `answer_question` (`relayAnswer`: the human's words verbatim as `relayed_from`, `answered_by = relay:<agent>`, same deliver/wake path via `finishAnsweredQuestion` over the MCP child's IPC), never for message approvals, `requires_human` questions, or its own; when the owner's answer goes against the agent (an approval edited, sent back or declined, or a choice other than the recommendation) the owner can add a one-tap reason afterwards (`override_reason`: `wrong_fact`, `wrong_call`, `wording`, `preference`; own column plus per-draft `question_override_reasons`), set only by `POST /questions/:id/reason` (`setOverrideReason`), which never re-delivers the answer or reopens the card, and never by an MCP tool; "Talk about this" opens a chat about an open card (`POST /questions/:id/discuss`, `discussion_conversation_id`, never the asker's `conversation_id`): the card stays open, that chat can neither collect nor relay the answer, and delivery still goes only to whoever asked; an answer names the `revision` its card showed and a stale one is refused (409); answers go back only to the folder that asked, and the one read across folders is MCP `get_question` (`readQuestionById`): an answered message approval by its exact full id, read only (it never sets `delivered_at`, so the asker still collects with `get_answers`), for the agent that sends a message another agent got approved; reading is never permission to send; a card can be addressed to another agent (`addressed_to`, a delegate named in `QALATRA_DELEGATES`; never a message approval or `requires_human` card): it stays out of every list and count the person sees (`forPersonSql` is the one test, `audience` on `listQuestions`), that delegate answers it as itself over its verified connection (`delegateAnswer`, reason optional), and it comes back to the person after four hours (`returnOverdueQuestions`) or when handed over (MCP `hand_question_to_person`)
│   └── incidents.js        ← Failed-job alerts: schema + logic shared by db-worker and MCP (docs/job-alerts.md); one incident per task, heartbeat, login or folder; the card Qalatra raises says in plain words what happened and offers only buttons that act (`run_again`, `pause`, `dismiss`, applied by `applyIncidentAnswer`, once per answer); `closeFinishedIncidents` closes a failure whose task or heartbeat was closed and withdraws its card; a reminder goes only to an open card that is with the person; `jobAlerts.agentFirst` addresses the card to a configured delegate first (`alertAddressee`), never a login's; webhook and push delivery in `incident-monitor.js`
│   └── agent-profiles.js   ← Agents tab directory: categories (one primary), per-agent profile (name, blurb, category, favourite, hidden, colour, avatar) + live state
│   └── add-agent.js        ← "Add agent": writes agent.config in a folder inside the scan root, then the route rescans
│   └── conversations.js    ← Conversations: long-running chats with one agent, separate from tasks (schema, turns as task-less agent_jobs, close/wrap-up marker)
│   └── conversation-service.js ← Server side of conversations: send (Turns job or typed into a Live tmux session), pause, close, idle sweep, answer delivery
│   └── live-session.js     ← Which Claude session runs in a Live terminal (pane process tree → <config>/sessions/<pid>.json)
│   └── meeting-record.js   ← Meetings as run sheets: how an event's subtasks map to timed blocks and items, and the Markdown record (Finish meeting, MCP get_meeting)
│   └── desktop.js          ← The box's desktop in the app: one-time ticket + WebSocket ↔ VNC bridge (loopback :5900) that answers the VNC password itself (vnc-des.js); Desktop view is ui/src/components/DesktopView.tsx
│   └── remote-access.js    ← Remote-access log: every terminal and desktop session (token label, IP, duration) in <dataDir>/remote-access.log; GET /api/remote-access/log
│   └── folders.js          ← Folder existence check the app uses to pair a remote server's agents with their local copies
│   └── transcripts.js      ← Reads Claude session transcripts (~/.claude*/projects/…/<session>.jsonl) into chat items; cached incremental parse
│   └── integrations/       ← Opt-in external orchestrators; flightdesk/ polls FlightDesk dispatches into jobs (see docs/flightdesk-integration.md)
├── db-worker.js            ← SQLite worker used by Qalatra Server; handles DB calls off the server event loop
├── s3.js                   ← S3/R2 attachment helpers
├── docs/
│   ├── agent-to-agent-threads.md ← Threads design note + build status (steps 1–3 built: single-box threads, reply turns, cross-box peers)
│   ├── question-delegates.md ← Verified MCP delegate decisions, keys, audit and human corrections; cards addressed to an agent
│   ├── capabilities.md     ← Capability registry guide: agent.config metadata, permissions, delegation, MCP/API usage
│   ├── flightdesk-integration.md ← FlightDesk as orchestrator: per-folder .flightdeskrc, dispatch poller, lifecycle reporting, core/integration boundary
│   ├── executive-agent-rollout.md ← Handoff guide for enriching real agents and using Qalatra as an executive-assistant layer
│   ├── linux-remote-install.md ← Verified Linux headless install, Cloudflare tunnel, smoke tests, and MCP setup
│   └── mac-remote-access.md ← Reaching a desktop Mac's Qalatra from a phone: login service, device token, `tailscale serve` into loopback
├── scripts/
│   ├── install-linux-server.sh ← Installs Qalatra Server as a Linux user systemd service
│   └── install-cloudflare-tunnel.sh ← Installs a Qalatra-only cloudflared user service for the API
├── mcp/
│   ├── http-server.js      ← MCP HTTP server, port 3457 (primary, used by Claude Code)
│   ├── http-server-entry.cjs ← CJS shim so `node` can load ESM http-server.js
│   ├── server.js           ← Legacy stdio MCP server (kept as fallback)
│   ├── db.js               ← SQLite helpers, schema migrations, recurrence logic
│   └── tools/              ← MCP tool definitions (tasks, triage, briefing, notes, etc.)
├── ui/                     ← Vite + React + TypeScript frontend, port 5173
│   └── src/
│       ├── components/     ← TaskList, TaskRow, TaskSection, DetailPanel, Settings, etc.
│       │   └── agents/     ← Agents screen (chat links: chatLinks.ts + openChatPath.ts): ChatsView (default: open chats and plain terminals left, selected one right; New chat is agent-first with a Chat/Terminal toggle and an "another folder" link) → All agents directory; AllChatsView (header "All chats" tab: every server's chats, full window), AllQuestionsView (header "All questions": every server's questions), One agent, Questions + shared data hook
│       ├── lib/            ← constants, utilities
│       ├── mdpdf/          ← Markdown editor/PDF export overlay
│       └── api.ts          ← frontend API client; talks to Qalatra Server by token-authenticated HTTP
├── plan/                   ← Planning docs
│   ├── AGENT_OPERATING_LAYER_ROADMAP.md ← Strategic plan for personal vs agent-node roles, external intake, handoffs, and Qalatra-to-Qalatra messaging
│   ├── EVOLUTION.md        ← Running log of shipped features and known gaps
│   ├── AGENT_WORKSPACE_DESIGN_BRIEF.md ← Claude Design brief: Agents tab, conversations (Live/Turns, pause/lazy resume), Questions inbox, nav rework
│   ├── ARCHITECTURE.md     ← v2 vision (Automerge, Tauri, sync relay)
│   ├── EXPO_MOBILE_ROADMAP.md ← Plan to add Expo iOS/iPad/Android apps via a shared @qalatra/shared core (remote-only client; desktop unchanged)
│   ├── WEB_AND_AUTH_ARCHITECTURE.md ← Deferred plan: hosted web app (ui/ at app.qalatra.com), accounts/billing via qalatra.com (NestledJS), paid tier + Apple IAP notes
│   └── FUTURE_IDEAS.md     ← Deferred ideas
├── electron-builder.yml    ← Packaging config (DMG, signing, publish). The `files:` list is **explicit** — any new root-level JS file imported by Electron entry points must be added here or the app will crash on launch. `scripts/check-imports.mjs` enforces this in CI and via `npm run check-imports`.
├── entitlements.mac.plist  ← macOS hardened runtime entitlements
├── scripts/notarize.mjs    ← Apple notarization hook (runs after electron-builder signs)
└── assets/                 ← App icon source files
```

---

## Running Locally

```bash
cd ~/IdeaProjects/qalatra
npm run electron-dev        # kills stale processes, rebuilds native modules, starts Vite + Electron
```

- Frontend: Vite dev server on port 5173 (Electron wraps it)
- API server: port 3456, started by Electron using `process.execPath + ELECTRON_RUN_AS_NODE=1`
- MCP server: port 3457, started by Qalatra Server as a child process
- UI data calls go through authenticated `/api/v1` HTTP endpoints, not Electron data IPC
- Settings → Instances can leave the local server/MCP running after Electron quits or install an OS start-at-login service:
  - macOS: `~/Library/LaunchAgents/com.qalatra.server.plist`
  - Linux: `~/.config/systemd/user/qalatra-server.service`
  - Windows: per-user logon Scheduled Task named `Qalatra Server`
- In `electron-dev`, service management is disabled by default so dev runs the current checkout's server. Use `QALATRA_DEV_USE_SERVICE=1` only for explicit service testing.

**Native module builds:**

`electron-dev` runs `rebuild:electron` automatically. That's all that's needed for local desktop dev because Qalatra Server, `db-worker.js`, and MCP all use the Electron binary's Node runtime.

Linux server installs use `npm ci --ignore-scripts` and then `npm run rebuild:node` so `better-sqlite3` and `node-pty` are compiled for system Node instead of Electron.

**If the API or MCP server hangs**, kill it and let Electron respawn:

```bash
lsof -ti :3456 | xargs kill -9
lsof -ti :3457 | xargs kill -9
```

**Linux server install:**

```bash
curl -fsSL https://raw.githubusercontent.com/pirateandfox/qalatra/develop/scripts/bootstrap-linux-server.sh | bash
```

Set `QALATRA_TUNNEL_HOSTNAME=qalatra.example.com` on that command to install the Qalatra Cloudflare tunnel during bootstrap. The tunnel script creates a separate `qalatra-cloudflared.service` user service so it does not overwrite an existing server-admin tunnel. It exposes only the Qalatra API origin (`127.0.0.1:3456` by default); never publish MCP port `3457`.

Qalatra servers use two separate Cloudflare trust channels:

- Operator access hostnames for SSH/noVNC belong behind Cloudflare Access, SSH keys, and any VPN/email policies needed for the owner or an operator.
- The Qalatra API hostname must not be added to that Access application. It should be reachable through Cloudflare Tunnel without an Access login wall, because Qalatra's bearer tokens are the product auth layer used by Electron, web, and mobile clients.

It is fine for `~/.cloudflared/cert.pem` to already exist from the operator setup. `install-cloudflare-tunnel.sh` reuses that account login, creates or reuses the separate `qalatra-api` tunnel, and writes separate Qalatra-only service/config files.

---

## Database

SQLite at `~/IdeaProjects/qalatra/db/tasks.db` in dev. Schema is managed via inline migrations in `db-worker.js` for Qalatra Server and `mcp/db.js` for MCP tools. Migrations use `ALTER TABLE ... ADD COLUMN` wrapped in try/catch so they're idempotent.

**Key fields:** `id`, `title`, `status`, `context`, `due_date`, `surface_after`, `sort_order`, `my_priority`, `energy_required`, `recurrence`, `parent_id`, `task_type`, `source_url`, `links`, `notes`, `project`, `created_at`, `last_touched_human`

**Statuses:** `active`, `done`, `snoozed`, `archived`
**Task types:** `task`, `event`, `reminder`
**Contexts:** stored in the `contexts` table. Use `list_contexts` to see all registered contexts. Use `create_context` to register a new one. New databases start with `personal`. Discover any additional contexts from the instance.

---

## MCP Server

Runs as an HTTP server on port **3457** (StreamableHTTP transport). Registered in `~/.claude.json` as:
```json
{ "type": "http", "url": "http://localhost:3457/mcp" }
```

The port and `~/.claude.json` entry can be changed in the app's Settings panel (MCP Server section) — it saves the port and rewrites the entry automatically. Restart Claude Code after changing.

The MCP tools are the primary interface for Claude to interact with Qalatra during PM sessions. All task management goes through these tools.

---

## Git & Release Workflow

**Repo:** `github.com/pirateandfox/qalatra`

**Branch strategy:** single `develop` branch — commit directly, tag to release when ready.

**Cutting a release:**
```bash
# 1. Bump version in package.json to match the tag you're about to create
#    (version in package.json = what shows in the app and on the release)
# 2. Commit and push
git add package.json && git commit -m "Bump version to 1.0.x"
git push origin develop
# 3. Tag and push — this triggers the CI build
git tag v1.0.x
python3 ../qalatra-fleet/scripts/release_pin.py --push v1.0.x
```

The tag must match `package.json` version or the release will show the wrong version number.

Tagging triggers the GitHub Actions workflow (`.github/workflows/release.yml`) which:
- Builds the macOS DMG + ZIP (arm64 + x64)
- Code-signs with Developer ID certificate
- Notarizes via Apple notarytool
- Publishes to GitHub Releases

The in-app auto-updater (`electron-updater`) checks GitHub Releases on launch and prompts to install when a new version is available.

**Every release also moves the cloud fleet's pin.** Run the command above on the operator
laptop with the sibling qalatra-fleet checkout and authenticated GitHub and Railway CLIs. It
pushes the tag, waits for the full GitHub release and an idle worker, then sets and verifies
`QALATRA_REF` and `QALATRA_VERSION` together. A raw tag push alone skips the pin update.
For an existing tag, rerun the same command without `--push`. Record the verified pins in
qalatra.com's `docs/operations/fleet-v1-runbook.md`. See the publish-qalatra skill for details.

---

## Development Autonomy

**You have full autonomy to evolve this system** — add fields, add MCP tools, restructure queries, fix edge cases, improve the UI. You do not need to ask permission before making changes. If you spot something that would make the system work better, just do it and tell the user what you changed and why.

The only exception: **destructive schema changes** (dropping columns, renaming existing fields that have live data) — flag those briefly before running.

**Keep `plan/EVOLUTION.md` updated** as you make changes — it's the running record of what was built, why, and what's next.

---

## Recurrence

Stored as RRULE strings (e.g. `FREQ=MONTHLY;BYMONTHDAY=1`). Legacy shorthands (`daily`, `weekdays`, `weekly`, `monthly`) still work. On complete/skip, next occurrence auto-spawns with `due_date = nextDate`, advanced to today or later so completing a long-overdue occurrence never spawns one that is already overdue. `nextRecurrenceDate` and `rruleToText` live in `mcp/db.js`.

**A missed occurrence stays until someone completes or skips it.** `missed_occurrence` decides what
happens when an occurrence passes its date undone: NULL/`'keep'` (the default) leaves it active, so
unfinished work is never marked done unseen; `'skip'` lets `autoRolloverRecurring` (db-worker and
the MCP briefing, run when today's view loads) mark it skipped and spawn the next one. The rollover
sets `updated_at`, never `last_touched_human`. `ai_context` is not copied between occurrences.

**Each occurrence is a new task.** `series_id` is the first occurrence's id, carried by every later
one (the first has NULL; it *is* the series). `getTask` / MCP `get_task` on a finished occurrence
return `current_occurrence_id`, and `search_tasks` takes `series_id`, so an agent holding an old id
can find the current one.

**A new occurrence never starts in the Inbox.** All three spawn paths (db-worker
`spawnRecurrence`, MCP `complete_task`/`skip_task`, the MCP briefing rollover) insert the row built
by `nextOccurrenceRow` with `NEXT_OCCURRENCE_SQL`, both in `server/task-logic.js`. Notes, links,
time estimate and agent fields carry over; `inbox` does not, because it flags one occurrence for a
human decision, not the series. Change what carries over there, never in one path.

**Never set `surface_after` on recurring tasks** — use only `due_date`. Setting `surface_after` on a recurring task causes it to appear in "Waking Up" incorrectly.

---

## Building the App Icon

```bash
# Export from Icon Composer → assets/Icon-iOS-Dark-1024x1024@1x.png
node assets/build-icon.mjs
```

---

## Agent Runtimes

Claude profile selection is local to the server running the work. `server/claude-profiles.js`
discovers and validates profile folder names. `GET /conversations/runtimes` returns them on
the Claude entry. `claude_profile` on tasks and conversations is copied to each queued job.
NULL preserves automatic selection. Match both agent folder and profile when resuming tasks,
and restrict explicit chats' transcript and session lookups to that profile. An unavailable
selection must fail without switching accounts. See [Claude profiles](docs/capabilities.md#claude-profiles).

Agent jobs run in one of two modes, decided by whether `agent.config`'s `command` contains a
placeholder (`{spec_file}`, `{description}`, `{title}`):

- **Template mode** — the command is run verbatim. Qalatra injects nothing and treats stdout as the
  result. Use this for wrapper scripts and dispatch commands (`flightdesk register ...`).
- **Prompt mode** — Qalatra owns the argv: it appends the prompt, the structured-output flag, and
  `--resume` on follow-ups, then parses the agent's output for the result text and a session id.

`command` is a shell string (login shell; `$(…)`, `cd`, `&&` work; quoting is the author's problem)
or an argv array (spawned with no shell; placeholder values become argv entries verbatim, so there is
no quoting to get wrong). Both forms also get `QALATRA_TITLE`, `QALATRA_DESCRIPTION`,
`QALATRA_TASK_ID`, `QALATRA_JOB_ID` and (when referenced) `QALATRA_SPEC_FILE` in the environment, so
a shell string can write `--prompt "$QALATRA_DESCRIPTION"` and never splice the value into command
text. Prefer the array form or the env vars for new configs; see `docs/capabilities.md`
("Command forms").

Prompt mode is CLI-specific, so it goes through an adapter in `server/agent-runtimes.js`. Pick one
with `"runtime"` in `agent.config`:

| runtime | spawns | resume | notes |
|---|---|---|---|
| `claude` | `claude <flags> -p <prompt> --output-format stream-json --verbose` | `--resume <session_id>` | Every event carries `session_id`. |
| `codex` | `codex exec <flags> --json <prompt>` | `codex exec resume <id> <prompt>` | `--json` is JSONL; session id arrives in the first `thread.started` event. |
| `opencode` | `opencode run <flags> --format json -- <prompt>` | `--session <id>` | JSONL; every event carries `sessionID`. |
| `raw` | the command untouched | none | Explicit opt-in to template-mode semantics in a non-placeholder command. |

An explicit `runtime` always wins. Omitting it **infers the runtime from the command's binary** —
the first argv element, or the first word of a shell string after any leading `NAME=value`
assignments, as a basename (`inferRuntime` in `server/agent-runtimes.js`): `codex` → `codex`,
`opencode` → `opencode`, `claude` → `claude`, anything else → `claude` (the previous behaviour) plus a `console.warn` naming
the command and pointing at `"runtime": "raw"`/`"codex"`. Unknown binaries stay on claude because
prompt mode spawns the binary directly with Claude's flags, and a wrapper script (or `node
wrapper.js`) that forwards to claude depends on them; raw would silently drop the prompt and
resume. This applies to `settings.defaultAgentCommand` too, so `codex --yolo` there no longer gets
Claude's `-p … --output-format stream-json` appended. An unknown explicit value logs a warning and
falls back to `claude`. The missing-config/missing-command fallback to `defaultAgentCommand ||
'claude --dangerously-skip-permissions'` is intentional and unchanged.

An agent.config that exists but cannot be read or parsed (invalid JSON, EACCES) is logged with its
path by both the job launcher and the agent scan; the job still runs on the default command with
every agent.config setting ignored, and the scan skips that folder. A missing agent.config stays
silent — it is the supported "no config" case.

### Streaming and why it matters

Output is consumed **incrementally**, not buffered and parsed at exit. That is what makes a killed
job recoverable: `--output-format json` emits only at exit, so a SIGKILLed agent took its session id
to the grave and the work could not be continued. Under stream-json the session id lands within
moments of launch, so a timed-out job stays resumable. Verified end-to-end — a job SIGKILLed 9s in
resumed cleanly and the agent still knew its original task.

Set `"stream": false` in agent.config to fall back to the single-blob form without a code change.
Claude also supports `--include-partial-messages` for token-level events; not enabled, since whole
assistant messages are enough to recover partial work and cost far fewer events.

Streaming also bounds memory. Consumers keep only a session id, the final result, and a 64 KB tail
instead of accumulating every byte of a 60-minute run; stderr is capped at 256 KB, and whole-output
buffering (`raw`, `stream: false`) at 5 MB.

### Timeouts

- `timeout_minutes` — wall-clock, default **60**. A hung job holds one of only
  `maxConcurrentJobs` (default 3) slots for the full window, so raise it deliberately.
- `idle_timeout_minutes` — **opt-in**, off by default. Kills the job after N minutes with no output
  at all. A wall clock can't tell a productive 50-minute run from one wedged after 90 seconds, but
  streamed output can. Off by default because one long tool call (a full test suite, a big build)
  legitimately emits nothing for a while.

**Timeout clocks do not run on Qalatra Server's event loop.** Each live agent gets a small watchdog
worker (`server/agent-watchdog.js`) whose independent event loop owns the wall-clock and idle timers
and kills the agent's named systemd scope on Linux, or its process tree on other platforms. A shared
atomic flag records which limit fired before the kill, so even if the server loop was blocked past
the deadline its eventual close handler records `timed_out` accurately. If the watchdog cannot be
armed, Qalatra stops the agent instead of allowing it to run without its configured safety boundary.

**Agents run detached, in their own process group.** SIGKILL to the tracked pid is not enough: the
login shell `exec`s through to the agent CLI, so that pid *is* the agent — but the agent's own
children (a test run, a build, an MCP server it started) get reparented and keep running. Measured
directly: killing the pid alone left the tool subprocess alive. A negative-pid signal reaches the
detached group on non-systemd POSIX hosts (`taskkill /T` on Windows), but it cannot reach a tool that
starts a new group with `setsid` or double-forks. Linux therefore kills the whole named scope instead.
Detaching also means a run outlives Qalatra Server, and that is now deliberate (see "Restarts don't kill runs").

**Agents run in their own cgroup slice (Linux).** Qalatra Server, its MCP child, tmux sessions and
every agent otherwise share one cgroup, and `memory.high` throttles reclaim across the whole group
without distinguishing the hog — so one runaway agent starves `:3457` while the box looks healthy.
Agents are therefore spawned through `systemd-run --user --scope --slice=qalatra-agents.slice` with
a deterministic `qalatra-agent-<job-id>.scope` unit name. Only the spawner can do this: cgroup
membership follows process ancestry, so Ansible cannot move an agent into a slice.

The launcher is *probed*, not platform-detected (following `ensureTmuxServer()` in
`terminal-sessions.js`) — `systemd-run` needs a live user manager and `XDG_RUNTIME_DIR`, not merely
Linux. macOS, non-systemd Linux and no-user-manager all fall back to the previous spawn unchanged.
The watchdog passes that known scope name to `systemctl --user kill --kill-whom=all`, which reaches
tools even after they leave the agent's process group or the tracked pid disappears. The negative-pid
kill remains the fallback when no usable systemd user manager exists. Each transient scope also has
`MemoryHigh`, `MemoryMax` (default `1G`/`2G`), and `OOMPolicy=kill`: reclaim pressure is charged and
throttled at the individual run first, while the hard ceiling takes down the complete scope rather
than leaving siblings behind. A folder that needs more (a pnpm install plus an Nx/vite build) sets
`memory_high`/`memory_max` in `agent.config`; a box sets `agentMemoryHigh`/`agentMemoryMax` in
Qalatra settings once for every folder. Values must be systemd sizes (`^\d+(\.\d+)?[KMGT]?$`, max ≥
high) — anything else is logged and the next layer down is used, so no unvalidated string reaches
`systemd-run`. Launch diagnostics print the effective pair. **The fleet's slice sizing follows these
numbers:** slice `MemoryHigh` ≥ configured concurrency × the largest per-scope high, or three parallel runs throttle at
the slice before any one reaches its own limit.

**An OOM kill is its own reason.** Scope `oom_kill` counters or a correlated kernel record
confirm a victim; they do not by themselves establish which limit constrained the run. The worker
captures scope/slice limits and local counter deltas before collection. An unprivileged, bounded
kernel-journal query can match this run's `task_memcg` to `oom_memcg` for scope/shared-slice
attribution; missing or conflicting evidence leaves the constraint unknown.
Without proof, a SIGKILL is a *likely* OOM when the scope reached its MemoryMax
(`memory.events` `max`, or `memory.peak` at the limit) or the slice's `oom_kill` rose during the run;
it is never reported as confirmed. Confirmed and likely OOMs are `failed`, `terminated_by = 'oom'`,
`failureKind: 'oom'`, with evidence and partial output retained; the session remains resumable. The
headline says "OOM-killed" or "likely OOM-killed" (FlightDesk matches that text to retry once with a
memory hint), and a plain SIGKILL with no memory evidence avoids OOM wording.
See `docs/agent-memory-scheduling.md`.

**The slice needs limits from the fleet, and the code refuses to run without them.** An unknown
`--slice=` is auto-created with *no* limits, so using the launcher before the fleet has installed the
slice would move agents out of the server's capped cgroup into an uncapped one — protecting the MCP
endpoint but leaving a runaway completely unbounded, which is a worse blast radius than not doing
this at all. `agentLauncher()` therefore checks that the slice has a finite `MemoryMax` and falls
back to the previous spawn when it does not: placement without limits is strictly worse than staying
put. That check is deliberately not cached, so installing the slice takes effect on the next job
without waiting for a server restart, and removing it reverts the same way. The ordering between the
fleet role and the code is therefore a tidiness preference, not a safety requirement. `qalatra-agents.slice` is installed
with per-host `MemoryHigh`/`MemoryMax`/`MemorySwapMax` by `roles/mcp_hygiene` in `qalatra-fleet`.
Verify placement with `cat /proc/<agent-pid>/cgroup` — it should name `qalatra-agents.slice`, not
`qalatra-server.service`. Launch diagnostics report the active launcher, or "none".

Either limit ends the job as status **`timed_out`** with `terminated_by = 'timeout'` — its own
terminal status alongside `orphaned`, so Qalatra's own resource limits don't inflate agent failure
counts. Because the session id survives, `timed_out` jobs are included in the resume lookup
(`db-worker.js` `getQueuedJobs`), so the next message on the task continues where it left off.

### Restarts don't kill runs

A server restart (updater, deploy, secret rotation, crash) used to kill every live run and orphan it,
so FlightDesk saw FAILED turns while their cloud sessions carried on. Now runs survive and the next
instance re-adopts them (`server/agent-runs.js`, `recoverRunningJobs` in `server/workers.js`):

- **Output goes to files, not pipes.** Each run gets `<dataDir>/agent-runs/<job-id>/` with
  `stdout.log`, `stderr.log`, `run.json` (pid + start time, scope, deadline, runtime, output rules)
  and `exit`. A `/bin/sh` wrapper inside the scope runs the command and writes its exit status to
  `exit` atomically. The wrapper is the tracked pid and the process-group leader. The server tails
  the files; the dir is removed once the terminal state is persisted.
- **Shutdown leaves adoptable runs running** (`leaveAgentRunsForRestart`). Windows runs are not
  adoptable and are still killed. Setting `killAgentsOnShutdown: true` restores kill-on-shutdown.
- **Boot reconciles before anything is reported.** For each `running` job: an `exit` file means it
  ended unwatched, so it is finished normally (done/failed). If its pid is alive *and* its `ps lstart`
  start time matches `run.json`, it is re-adopted: it holds an admission slot, its watchdog is
  re-armed against the **original** deadline (so a run past its limit is timed out at once), and the
  idle clock starts from the files' last mtime. Otherwise it is orphaned through
  `resetStuckJobs(boundary, { ids, details })` with the session id and partial output salvaged from
  its files, and anything left in its scope is killed by unit name, never by a possibly reused pid.
  Only then does `orphanedAtBoot` resolve, so FlightDesk hears FAILED/`orphaned` only for work that
  is really gone, and with `resumable: true` when a session survived. Orphans with a session are part
  of the resume lookup.
- **While no server is up, nothing enforces timeouts**, and a deliberate
  `systemctl --user stop qalatra-server` leaves runs going until they finish or the next start
  re-arms their deadline. Jobs launched by a version from before this change have no run dir and are
  orphaned as before. Covered by `npm run test:agent-restart`.

### External orchestration

An outside system can drive a task by queueing jobs through the generic surface — `queueExternalJob`
(prompt stored verbatim, idempotent on `external_ref`, `resume_session` per job, env under
`external_meta.env`), `tasks.orchestrator`/`orchestrator_ref`, and the `onJobStarted` /
`onJobFinished` / `orphanedAtBoot` hooks in `server/workers.js`. FlightDesk is the first consumer
(`server/integrations/flightdesk/`, opt-in per agent folder via `.flightdeskrc`; see
`docs/flightdesk-integration.md`). The core never knows which orchestrator is attached, and
standalone Qalatra runs with none. A job's terminal DB write also records that its orchestrator is
owed a report (`external_reports`). The integration stores the exact payload there and retries it
every tick until it is delivered, so a network blip or a restart never leaves a finished turn
RUNNING on the other side ("Report outbox" in that doc).

### Concurrency

The persisted `maxConcurrentJobs` setting (default 3) is the box-wide ceiling for task jobs
(conversation turns are exempt; see Conversations under Key Behaviors). It accepts
nonnegative safe integers; 0 pauses new admissions while current runs drain. Invalid persisted
values log and fall back to 3. A serialized admission loop reserves slots before asynchronous
claims/worktree setup and rereads settings each pass (30 seconds) and between admissions.
`GET /api/v1/settings/worker` exposes the limit, admitted count (including preparation), and
paused state. `PATCH /api/v1/settings` merges properties; PUT/import still replace the document.
Lowering the limit never kills existing runs. See `docs/agent-memory-scheduling.md`. Within it, **at most one job runs per
concurrency key** — `agent.config` `concurrency_key`, defaulting to the agent folder. Every job
in a folder shares that folder's working tree, so two at once fight over one checkout; a repo
that splits `plan/`, `execute/`, `pipeline/` over one checkout gives them the same key.
`getQueuedJobs` in `db-worker.js` enforces it: nothing is offered for a key with a running job,
and only the oldest queued job per key appears in a batch. A backlog landing after a restart
therefore drains one per key at a time. Covered by `npm run test:job-concurrency`.

**Per-task worktrees (opt-in, `agent.config` `"worktrees": true`).** One key per folder serializes
a repo's whole FlightDesk workload behind itself (on one server, four dispatches queued together started
90–303 minutes later). With the opt-in, a job carrying a task identity (`external_meta.task_ref`)
runs in its own checkout at `<repo-root>/.qalatra-worktrees/<task_ref>/<same subfolder>` and is keyed
`<folder key>#<task_ref>`: different tasks run in parallel up to the configured `maxConcurrentJobs`, one task's
jobs still serialize. `server/worktrees.js` owns it:

- Created on the task's first job with `git fetch origin <base>` + `git worktree add --detach …
  origin/<base>` (detached: the main tree has the base checked out). Base = dispatch
  `external_meta.base_branch` → `agent.config` `worktree_base` → `agents/pipeline-config.md`
  `base_branch` → `origin/HEAD`; never hardcoded. Lock collisions on the shared `.git` retry briefly.
  `/.qalatra-worktrees/` goes into `.git/info/exclude`. `worktree_copy: [".env", …]` copies declared
  untracked files (repo-relative) on creation.
- Reused as is afterwards — the path is stable per task because Claude keys sessions by cwd.
- Only the spawn cwd moves. `agent_path` stays the bound folder; `agent.config` and `.flightdeskrc`
  (untracked, never in a worktree) are read from there, so identity never falls back to
  `~/.flightdeskrc`. `agent_jobs.run_cwd` records where each job ran; `QALATRA_WORKTREE` is set.
- Any failure to prepare it fails the job as `launch_failed`. It never falls back to the shared
  folder — two jobs in one tree is what this prevents.
- Exceptions that keep the folder key and folder cwd: jobs without a task ref (heartbeats, manual
  runs), and a task that already has a session from a run in the folder (`run_cwd` NULL or the
  folder) — it could not resume from a new cwd, so it finishes where it started.
- Removed (`git worktree remove --force` + `prune`) when the FlightDesk integration closes the task,
  and by an hourly sweep: at once when every task that ran in it is closed (done, archived, deleted
  or gone; `worktreeTasksFinished`), which catches tasks closed by hand and failed removals, and
  otherwise after `worktreeIdleDays` (setting, default 7) with no job. A folder git no longer tracks
  ("is not a working tree", its record pruned) is deleted directly, only when it is a direct child
  of `<repo>/.qalatra-worktrees`. Never while a job for that task is queued or running; creation
  and removal share a per-worktree lock.
- Docker: before removal, a Compose project that is the worktree's **own** (every compose file
  inside it, no container bind-mounting anything outside it) is brought down with `down -v`. A
  project also run from elsewhere is left running: a shared project can have
  fixed container names and data in the main checkout, so stopping it would take down the shared dev
  database. Files a container left root-owned (rm fails EACCES/EPERM/ENOTEMPTY) are deleted through
  `docker run --rm -v <worktree>:/w alpine:3`, only for a real folder (not a symlink) directly under
  `.qalatra-worktrees`; without Docker the result is `rm_failed` saying so. Removal logs the space
  reclaimed.
- The agent scan skips `.qalatra-worktrees`. `folderHasRunningJob`, the session-op gate, looks at
  the base key but only counts a running job for the op's own task (`task_ref` = the request's
  `taskId`), a job with no task identity (heartbeat, manual run), or a job on the op's session. A
  long job for task A therefore never holds task B's rebase/ci_failed relays, worktrees on or off.
  Job admission (`getQueuedJobs`) is unchanged. Folders of one repo that opt in must share a
  `concurrency_key`, as they already must when they share the checkout — worktrees are per repo +
  task, not per folder.
- Each worktree needs its own `node_modules` (first install per task costs minutes and memory), and
  N parallel runs need N × the per-run memory inside `qalatra-agents.slice`.
  Covered by `npm run test:worktrees` and `npm run test:job-concurrency`.

**Adding a runtime:** implement `buildArgs({ baseArgs, prompt, resumeMessage, resumeId, stream,
onWarn })` and `createConsumer({ stream }) -> { push(chunk), finish() -> { result, sessionId } }`,
then register it in `RUNTIMES`. Use the shared `createNdjsonConsumer` helper for a JSONL CLI — it
handles cross-chunk line assembly and non-JSON noise. Everything else
in the job pipeline — env, spawn, timeout, output rules, lifecycle — is provider-neutral.

**Gotcha:** `codex exec resume` accepts only a subset of `codex exec`'s flags (no `--sandbox`,
`-C/--cd`, `--profile`) and hard-errors on the rest, so the adapter drops unsupported ones on
resumed turns and logs what it dropped. Dropping degrades toward Codex's *default* sandbox, never
toward more access.

---

## Key Behaviors & Gotchas

- `ai_context` is **append-only and day-stamped, newest last** — `appendAiContext` in
  `server/task-logic.js` is the single funnel every surface writes through. It caps the tail at the
  newest 50 entries / 8k characters and leaves a visible `[…] N earlier entries trimmed` marker;
  entry boundaries are day stamps at line start, so a multi-line note stays one entry. Never write
  the column directly — a bypass loses both the ordering and the cap.
- MCP read tools (`get_task`, `search_tasks`, `get_tasks_by_agent`, `list_agent_jobs`,
  `get_agent_job`) return compact records by default and take a `fields` projection. `get_task`
  drops `description`, `ai_context` and `notes` and reports their sizes under `omitted`;
  `get_agent_job` drops `prompt` and returns only the last 2,000 characters of `result`
  (`result_chars` adjusts it, `result_length` carries the full size); `list_agent_jobs` pages 10
  at a time and takes a `status` filter. Pass `fields: "*"` only when the complete record is
  needed. Past the MCP output cap a response *fails* rather than truncating, so routine reads
  should not drag a task's plan or a job's log through. MCP logs emit privacy-safe `tool_call`
  metrics with duration and byte counts, never argument or result contents. Completed agent jobs
  expose provider token totals as `usage` and an observed `mcp_tool_calls` count when the runtime's
  event stream reports them.
- A fresh job's prompt (`createAgentJob`) is composed by `composeAgentPrompt` in
  `server/agent-prompt.js` and bounded to 120 KB: the newest task notes are kept and older ones are
  replaced by a marker, because the prompt is one argv entry and Linux caps that at 128 KiB. Never
  build that string by hand again. The launcher fails an over-limit argv entry as `launch_failed`
  and states its size.
- **Agent-to-agent threads** (single box) live in `server/threads.js`. Thread MCP tools identify an
  agent by `job_id` (its `QALATRA_JOB_ID`, must be a running job; a reply turn's prompt also states
it, because a shell-less reply profile cannot read the env var), never by a name it passes; no
  `job_id` means the human. Only text that crosses boxes is sanitized (`threadCrossesBoxes`: a mirror, or
  a thread with a peer participant); local threads and the Questions inbox store what the agent wrote,
  because redacting text the agent already has only hides it from the person. Reply turns need the folder in
  `threads.autoReplyAgents` **and** an `agent.config` `thread_reply` profile; they never use the
  folder's `command` or the default command, and bypass-permission flags are refused at launch.
  **Cross-box:** the box that opens a thread hosts it and numbers every message; other boxes hold
  mirrors, bound to their `threads.primaryAgent`, and sync by polling (`server/thread-peers.js`).
  Peer keys are `auth_tokens` scoped `thread_peer:<name>`. Those keys open only
  `/api/v1/threads/peer/*`, and that path accepts nothing else, not even `full_access`. Pair boxes
  with `scripts/pair-thread-peers.mjs`, and never print a peer key. The sync cursor is the
  trigger-maintained `threads.sync_version`, not a timestamp.
- **Conversations** (`server/conversations.js`, `server/conversation-service.js`) are free-flowing
  chats with one agent and are never tasks: each turn is an `agent_jobs` row with `task_id` NULL
  and `conversation_id` set, keyed `conversation:<id>` so it runs beside the folder's task jobs.
  The Claude session id is reserved at creation and passed as `--session-id` on the first turn, so
  the chat (read from the transcript, `server/transcripts.js`) is visible while that turn runs.
  Turns and Live share one session; while a Live tmux session is running, messages are typed into
  it, never started as a second process. A Live terminal started with a bypass-permissions command gets
  `--settings '{"skipDangerousModePermissionPrompt":true}'` (unless the command brings its own
  `--settings`), because the TUI's one-time confirmation is invisible to the chat. The chat follows
  the session actually running in the Live terminal (`server/live-session.js`: the pane's process
  tree matched against Claude's `<config>/sessions/<pid>.json`), so a Claude restarted by hand is
  picked up. A message typed into a Live terminal shows as "Sent to the terminal" until the
  transcript records it, and when the terminal can't be accounted for (no Claude, no transcript, or
  a message unrecorded while Claude is idle) the transcript response carries `live_screen`, the
  terminal's text, which the chat shows with Open terminal. A Live Claude sitting at a prompt (its
  session record says `waiting`) is `needs_you`, not working; an AskUserQuestion comes back as
  `live_question` and is answered from the chat by keystroke (`answer-prompt`), anything else shows
  the screen. Conversation turns are **not capped**: they have their own
  admission pass (`processConversations` in `server/job-scheduler.js`) that starts them at once,
  never takes a `maxConcurrentJobs` slot and ignores a 0 pause; one turn per conversation still
  holds. `wakeAgentJobs` runs it as soon as a turn is queued. Every Claude turn (and the Live TUI)
  gets `--append-system-prompt` naming the conversation, and MCP `create_task` takes
  `conversation_id` (`tasks.conversation_id`), so tasks an agent creates while chatting are listed
  under that conversation (`GET /conversations/:id/tasks`); an unknown id is dropped, not an error.
  A conversation on a folder that no longer exists is refused up front. Files attached in the
  composer are uploaded to the conversation's server (`POST /conversations/:id/files`, raw body,
  50 MB) and saved in `<agent folder>/.qalatra/attachments/<conversation>/`, added to
  `.git/info/exclude`; the message names their paths after an `Attached files:` marker. `agent.config`
  `conversation_command` overrides the command (it must be a prompt-mode Claude command);
  Live sessions are never paused automatically unless `conversationIdleMinutes` is set (> 0), which pauses a quiet one. Close sends the agent's
  close routine and closes when the reply contains `[[ready-to-close]]` (Turns: when the turn
  finishes; Live: a per-chat 3 s watcher that each message sent while closing arms and the agent's
  next reply disarms, with the minute sweep as backstop). When Claude exits to the shell in a still-running Live terminal, the transcript response carries
  `live_resume` (the folder's recent sessions, any account) and `resume-live` runs the picked one
  under its account; a message is refused rather than typed into the shell. A Live terminal that goes away without a
  pause or close leaves the chat open in state `ended` ("Terminal ended", `live_ended_at`), never
  shown as paused; Resume, a message, Pause or Close clear it, and the session is always kept. Live terminals carry
  `QALATRA_CONVERSATION_ID`/`QALATRA_SESSION_ID`, and `ask_question` takes `conversation_id`, so
  an answer is typed back into the conversation that asked. The MCP entry forwards
  `QALATRA_CONVERSATION_ID`/`QALATRA_JOB_ID` as `X-Qalatra-Conversation-Id`/`X-Qalatra-Job-Id`
  headers (`mcp/caller.js`, read at initialize); the questions tools and `create_task` use them ahead
  of the ids the agent passes, a header job id only when the job is on this server, and a known
  conversation id alone identifies the asker, and its folder wins over a passed `agent`. The chat pins its open questions under its header and looks for them on
  every connected server, since an agent's MCP may point at a different server than the one running the chat. A desktop app can run a remote server's agent in this computer's copy of its folder
  (Settings → Instances → Local copies, `QalatraInstance.localFolder`, matched by the agent's
  `relative_path`): the chat is created on the local server and listed with the remote one, and the
  client routes its calls with `setConversationHome`. Each instance can also name a local command
  (`QalatraInstance.localCommand`, e.g. a `CLAUDE_CONFIG_DIR=~/.claude-<profile> claude …` line) so
  that server's agents run under their own Claude account here; it is stored on the conversation
  (`local_copy`, `local_command`), and an `agent.config` `local.command` beats it. Command choice for
  every chat is `conversationCommand` in `server/conversations.js`; never pick it inline. A chat runs Claude or Codex
  (`conversations.runtime`, chosen at creation): Codex chats read Codex's session files
  (`server/codex-transcripts.js`, both record formats), start with a placeholder session id that is
  replaced by the id Codex reports (a Turns job's `thread.started`; in Live,
  `codexSessionForConversation` in `server/codex-transcripts.js`), resume with
  `codex resume <id>`. A Live Codex chat's session is the top-level rollout in its folder carrying
  its `<qalatra-note>`; once held it is pinned. Subagent rollouts (`source.subagent`, `session_id` ≠
  `id`, same folder, inherited note) and rollouts carrying another chat's note are never taken, so
  `/new` in the TUI is not followed (use the picker). Before a terminal starts, `ensureCodexSession`
  repairs a stored id that is not resumable (the note-carrying session, else a subagent's parent) or
  refuses with 409 rather than start blank; an ended chat's transcript carries `live_resume` with
  this chat's session marked `this_chat`. Old ids are kept in `conversations.previous_session_ids`,
  the launch time in `live_launched_at`. Covered by `scripts/test-codex-session-pin.mjs`. Codex chats get the conversation note on their first message in `<qalatra-note>`
  tags (Codex has no `--append-system-prompt`). AskUserQuestion answering and account profiles are
  Claude-only. OpenCode is a third chat runtime, Turns only (`conversations.model` holds its
  provider/model; turns run `opencode run --format json`, the chat is read with `opencode export`,
  `server/opencode-transcripts.js`). Which agents a server offers (installed, signed in, OpenCode's
  models, plus the settings that override detection and add terminal-only commands) is decided only
  in `server/cli-runtimes.js` and served at `GET /conversations/runtimes`; the app never assumes
  Claude or Codex is there. Tasks/questions may land on either server
  (wherever the agent's MCP points), so `create_task` keeps a well-formed unknown conversation id,
  the conversation tasks/questions routes answer for unknown ids, and the app forwards answers
  (`deliver-answer`, then `questions/:id/delivered`). A chat opened with "Talk about this" on a
  question card is an ordinary Turns chat linked from `questions.discussion_conversation_id`; its
  first message is `discussionOpeningMessage` (rules and the card as quoted JSON, inside a
  `<qalatra-note>`), it lists and counts that card while it is open, and it is never sent the
  answer. Never use `conversation_id` for that link: it is who asked, and decides delivery.
  Covered by `npm run test:conversations` and `npm run test:questions`.
- **tmux folders** (`server/terminal-sessions.js`): every tmux spawn runs from `stableCwd()` (the
  home folder), never from Qalatra Server's own folder, because a tmux server keeps the folder it
  was started in and an app update deletes the bundle. `createSession` also gives `new-session` a
  pane command (`paneCommand`) that changes to the requested folder before starting the login
  shell: a tmux 3.8 server whose own folder was deleted ignores `-c`. Do not drop either as
  redundant. Covered by `npm run test:terminal-cwd`, which only ever uses its own tmux socket.
- **Agent scan root:** `resolveAgentsRoot` in `server/agents.js` is the only place it is decided
  (`agentsRoot` → `workspaceRoot` → `terminalCwd`, `~` expanded). No root means no scan; never add
  a home-folder fallback back. The walk's skips and limits are listed in `docs/capabilities.md`.
- `sort_order` controls priority view ordering — `ORDER BY sort_order ASC NULLS LAST` is the primary sort for active tasks
- Events (`task_type = 'event'`) are permanent dated records — never go overdue, never get status transitions
- `surface_after` is strictly for snoozing existing tasks — never set it when creating a new task
