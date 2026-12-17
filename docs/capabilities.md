# Qalatra Capabilities

Capabilities are Qalatra's structured registry of what the workspace can do.

They answer questions a top-level assistant needs before it acts:

- Which agent, skill, workflow, or knowledge source is relevant to this request?
- What is it for?
- What context or project does it belong to?
- Can it be delegated to directly?
- What files should be loaded with it?
- What actions are allowed, require confirmation, or are never allowed?

Phase 1 keeps the model deliberately simple: Qalatra still scans the filesystem for `agent.config` files, and every scanned agent is also registered as one capability.

## Mental Model

`agents` are runtime records.

They are for launching work:

- folder path
- command
- context/project assignment
- coding flag
- UI task assignment and job dispatch

`capabilities` are discovery and routing records.

They are for another AI deciding what exists and what fits:

- name and description
- kind
- aliases and trigger phrases
- permission profile
- delegation mode and target
- owned files and loadable context

In Phase 1, agents and capabilities are usually 1:1. That does not mean they are the same concept. Later, capabilities may also represent non-runnable things: workflows, skills, knowledge packs, MCP tools, external APIs, or manual processes.

## Source Of Truth

For now, `agent.config` remains the source of truth.

Qalatra scans the configured agents root, finds every folder containing `agent.config`, writes the existing `agents` table, then derives and writes the `capabilities` and `capability_files` tables.

The root is the first of the `agentsRoot`, `workspaceRoot` and `terminalCwd` settings that is set (`~` is expanded), resolved in one place (`resolveAgentsRoot` in `server/agents.js`). With none set, nothing is scanned; there is no home-folder fallback. The scan never enters dot-folders, `node_modules`, `dist`, `.qalatra-worktrees`, `Library` directly under a home folder, `CloudStorage`, `Mobile Documents`, mount points such as `/Volumes`, or macOS packages (`*.app`, `*.logicx`, `*.photoslibrary`, and so on), and it does not follow symlinked folders. It stops 10 levels down, after 50,000 folders or 60 seconds, or when one folder does not answer within 10 seconds; a scan that stops early adds and updates agents but prunes nothing. A complete scan of the configured root also removes registry rows outside that root, which an older, wider root left behind.

Existing configs still work:

```json
{
  "name": "Research Agent",
  "description": "Researches a topic and produces a markdown report",
  "context": "internal",
  "command": "claude --dangerously-skip-permissions"
}
```

Agents can also define process environment overrides for Qalatra-launched jobs:

```json
{
  "name": "Remote Coder",
  "description": "Starts a Claude remote session and registers it externally.",
  "command": "flightdesk register --title '{title}' --prompt '{description}'",
  "env": {
    "ANTHROPIC_CONFIG_DIR": "$HOME/.claude"
  }
}
```

Values support `~`, `$VAR`, and `${VAR}` expansion against the worker process environment. Set a value to `null` to unset it. The server settings file may also contain a top-level `agentEnv` object for defaults shared by every agent; `agent.config.env` wins for a specific agent. One exception: a folder bound to FlightDesk (holding a `.flightdeskrc`) gets `FLIGHTDESK_API_KEY` / `FLIGHTDESK_API_URL` / `FLIGHTDESK_ORGANIZATION_ID` from that file, overriding `env` entries of the same name — the rc is the folder's identity. Those names are available for expansion in your own entries (`"Bearer ${FLIGHTDESK_API_KEY}"`).

### Command forms

`command` is either a **shell string** or an **argv array**.

A shell string runs through the user's login shell, so `$(…)`, `cd`, `&&` and pipes all work — and so does every shell-quoting mistake. Placeholders (`{title}`, `{description}`, `{spec_file}`) are shell-quoted for you, but only when the placeholder is bare or wrapped in exactly one pair of quotes; text appended inside the same quotes (`'{description} extra'`) nests quoting and can truncate the value. Qalatra warns at launch when it sees that shape.

An argv array is spawned directly with no shell. Each element is one argument, placeholder values are spliced in verbatim (newlines and all), and there is no quoting to get wrong:

```json
{
  "name": "Remote Coder",
  "command": ["flightdesk", "register", "--title", "{title}", "--prompt", "{description}"]
}
```

A placeholder may also sit inside a larger element (`"--prompt=Task: {description}"`). Do not carry quotes over from a shell string — `"'{description}'"` delivers the quotes literally, and Qalatra warns if it sees that. The array's first element is resolved on the login shell's `PATH`, the same as a shell-string command. On Windows the array is spawned without `cmd.exe`, so a `.cmd` shim must be named explicitly (`["cmd", "/c", "flightdesk", …]`).

Every agent run — both forms, and prompt-mode agents too — also receives the task values in its environment, so a shell string that needs shell features can keep them without the value ever entering the command text:

| variable | value |
|---|---|
| `QALATRA_TITLE` | task title |
| `QALATRA_DESCRIPTION` | task description, or the job's user message when the task has none |
| `QALATRA_TASK_ID` | task id (unset when the job has no task) |
| `QALATRA_JOB_ID` | agent job id |
| `QALATRA_SPEC_FILE` | path to the per-job spec file, written only when the command mentions `{spec_file}` or `QALATRA_SPEC_FILE` |

```json
{
  "command": "cd \"$(ls -d ~/repos/* | head -1)\" && flightdesk register --title \"$QALATRA_TITLE\" --prompt \"$QALATRA_DESCRIPTION\""
}
```

Title and description are capped at 64 KiB in the environment. These names are reserved; an `env` entry with the same name is overridden.

### Runtime selection

A command without placeholders runs in prompt mode, where Qalatra appends the prompt and output flags for a specific CLI. Set `"runtime": "claude" | "codex" | "raw"` to choose the adapter explicitly; that always wins. Without it, Qalatra infers the runtime from the command's binary (first argv element, or the first word of a shell string after any `NAME=value` assignments, compared by basename): `codex` gets the Codex adapter, and `claude` or any other binary gets the Claude adapter. An unrecognised binary also logs a warning, because Claude's prompt flags are appended to it — correct for a wrapper script that forwards to claude, wrong for another CLI. For a non-Claude CLI set `"runtime": "raw"` (run untouched, stdout as the result, no resume) or `"codex"`. The same inference applies to the server's `defaultAgentCommand` when a folder has no `agent.config` or no `command`.

### Chat commands and laptop copies

A chat (conversation) needs a plain prompt-mode Claude command, because it resumes one session turn
by turn. It uses `conversation_command` when set, else `command` when that has no placeholders, else
the box's default. A folder whose `command` is a wrapper or dispatch template sets
`conversation_command`.

Each chat runs Claude, Codex or OpenCode, chosen in New chat and fixed for the chat's life. A Claude chat never
uses a command that runs Codex (it falls back to the box's default Claude command). A Codex chat uses
`codex_command` when set, else `conversation_command` or `command` when they already run Codex, else
the box's `defaultCodexCommand` setting, else `codex --dangerously-bypass-approvals-and-sandbox`.
Live Codex chats run the TUI (`exec` and `--json` are dropped) with
`-c check_for_update_on_startup=false`, because the chat cannot answer Codex's update screen.
An OpenCode chat (Turns mode only) uses `opencode_command` when set, else the box's
`defaultOpencodeCommand` setting, else `opencode run --auto`, and adds the chat's model as
`--model provider/model` unless the command names one. Which agents New chat and new terminals offer
comes from the server: installed and signed in, OpenCode with the models `opencode models` lists.
Server settings override that: `hiddenAgents`, `alwaysOfferAgents`, `opencodeModels`, and
`terminalCommands` (`Name = command` per line) for any other CLI, which is terminal-only.

A terminal opened from New chat with "Start with: Claude/Codex" runs the same command a Live chat
in that folder would.

When a desktop app runs the folder as its local copy of a remote server's agent (Settings →
Instances → Local copies), the folder's commands belong to the server it came from. Such a chat runs,
in order: `local.command` from this file, the command set for that server under Local copies, then
the usual chain. `local` is ignored everywhere else, so one file serves both places:

```json
{
  "command": "claude --dangerously-skip-permissions",
  "local": { "command": "CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions" }
}
```

Most folders need no `local` block: the per-server command covers every agent from that server.

### Claude profiles

The server running Claude looks for existing `~/.claude` and `~/.claude-<name>` directories
with a `projects` folder, `.claude.json` or `settings.json`. For example, `~/.claude-work`
appears as **work**. A laptop copy offers the laptop's profiles. Discovery checks for
these files and folders without reading credentials or checking each account's sign-in state.
Sign in with Claude Code under the desired profile before using it.

The picker appears when a named profile is available. **Use agent default** keeps the
existing command and environment. **Default (.claude)** explicitly chooses `~/.claude`.
Choosing a profile sets `CLAUDE_CONFIG_DIR` for that launch, overriding the agent's
configured directory. It leaves global settings and other sessions alone.

- In **Tasks → Details**, assign a Claude agent and choose **Claude profile**. The choice
  applies to new manual and scheduled runs and carries into the next recurrence. Reassigning
  the agent clears it. A queued job keeps its original choice, including for later answers
  to questions it asked.
- Conversational tasks resume the latest session for the same task, agent folder and
  profile choice. Switching back can resume that profile's earlier session. All profiles
  working on a task still share the task description, notes, attachments and working files.
- In **Agents → New chat**, choose Claude and a profile before starting Live or Turns.
  The chat keeps its profile. To switch accounts, start another chat. An explicit choice
  also filters the list of terminal sessions you can continue.
- Choose a profile when opening Claude from **New chat → Terminal** or **Terminals → New Claude**.
  If a selected directory disappears, restore it or choose another available profile.

### Thread reply profile

`thread_reply` is the command used **only** for agent-to-agent thread reply turns
(`docs/agent-to-agent-threads.md`, §5b). It is either a command (string or argv array, same forms as
`command`) or `{ "command": …, "runtime": … }`. A folder gets reply turns only when it is listed in
the server's `threads.autoReplyAgents` setting **and** declares this profile; there is no fallback
to `command` or `defaultAgentCommand`. Launch refuses a profile containing
`--dangerously-skip-permissions`, `--yolo` or `--dangerously-bypass-approvals-and-sandbox` — keep it to
a permission mode with an allowlist that can read local context and call the Qalatra MCP tools
`read_thread` and `post_thread_message`:

```json
{
  "command": "claude --dangerously-skip-permissions",
  "thread_reply": ["claude", "--permission-mode", "default", "--allowedTools", "Read,Grep,Glob,mcp__qalatra__read_thread,mcp__qalatra__post_thread_message,mcp__qalatra__get_thread"]
}
```

The reply prompt states the turn's own `job_id`, so this profile needs no shell: the agent copies
it into `post_thread_message` and `read_thread`. A post without a `job_id` counts as the human's,
which a thread hosted on another box refuses. The allowlist above is therefore enough on its own;
add `Bash` only if the agent needs it for something else.

Reply turns resume the session of the previous turn for the same thread and participant, so an
agent keeps the conversation's context across turns (the first turn starts fresh). Each turn has a
new job id, and the prompt says to use the one it states rather than one from an earlier turn.

#### The box's primary agent (cross-box threads)

Another Qalatra box addresses this box by name, not by folder, so one folder answers for the box:
`threads.primaryAgent` in the server settings. It is bound to every thread another box invites this
box into, takes reply turns there exactly like an `autoReplyAgents` folder (it still needs a
`thread_reply` profile), and is named after the box (`threads.instanceName`, else `instanceName`) in
threads it opens. Other folders on the box cannot speak in another box's thread.

```json
{ "instanceName": "Ivy", "threads": { "primaryAgent": "/home/ivy/agents/ivy" } }
```

Boxes are paired once per pair with `scripts/pair-thread-peers.mjs` (see
`docs/agent-to-agent-threads.md`, "Pairing"); agents see who they can reach with the MCP tool
`list_thread_peers` and invite a box with `{ "kind": "instance", "name": "Delta" }`.

If `agent.config` exists but cannot be read or is not valid JSON, the server logs the path and error; the agent scan skips the folder, and a queued job runs with the default command and none of the file's settings.

Qalatra infers a default capability from that:

- `kind = "agent"`
- `delegation_mode = "qalatra_agent"`
- `delegation_target = the agent folder`
- search triggers from `name`, `description`, `context`, `project`, and folder path
- known files are registered when present: `AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `context.md`, `project-details.md`, `contacts.md`, and `knowledge/*.md`

## When To Add Capability Metadata

Add a `capability` block when the default name and description are not enough for an AI to reliably pick the right thing.

Good reasons to enrich a capability:

- The agent has a specific job that users describe in several different ways.
- The agent can take risky actions, such as file movement, deletion, sending email, publishing, purchases, or updating external systems.
- The agent owns important instruction or knowledge files.
- The top-level assistant should prefer it only inside a context or project.
- The agent should be discoverable by intent, not just by its folder name.

Example:

```json
{
  "name": "Filer",
  "description": "Audits Desktop and local folders, recommends where files should go, then files them after confirmation.",
  "context": "internal",
  "command": "claude --dangerously-skip-permissions",
  "capability": {
    "kind": "agent",
    "aliases": ["filing", "file organization", "desktop cleanup"],
    "triggers": [
      "file this invoice",
      "where should this go",
      "clean up my Desktop",
      "organize these files"
    ],
    "provider_support": ["claude", "codex"],
    "delegation": {
      "mode": "qalatra_agent",
      "target": "."
    },
    "permissions": {
      "read_files": "allowed",
      "move_files": "confirm",
      "delete_files": "double_confirm",
      "upload_to_drive": "confirm",
      "send_email": "never"
    },
    "files": [
      {
        "path": "AGENTS.md",
        "role": "instructions",
        "readable": true,
        "writable": false,
        "include_in_bundle": true
      },
      {
        "path": "knowledge/routing-rules.md",
        "role": "routing_rules",
        "readable": true,
        "writable": true,
        "include_in_bundle": true
      }
    ]
  }
}
```

## Field Guide

`kind`

What type of capability this is. Current rows usually use `agent`. Valid useful values include:

- `agent`: a runnable local agent folder
- `skill`: a reusable procedure or instruction set
- `workflow`: a multi-step process
- `knowledge`: a reference source that may not run anything
- `external_tool`: an external service or API-backed capability

`context` and `project`

Scope. Both are optional, and leaving them unset is meaningful: **a capability with
no `context` (and no `project`) is global.** Since 1.9.30, `list_capabilities` and
`search_capabilities` filter with `(context IS NULL OR context = <context>)`, so a
context-scoped search returns that context's capabilities **plus** every global one.
A shared agent therefore surfaces wherever the assistant is working, without being
registered per context.

- Set `context` (and optionally `project`) when the capability only makes sense in
  that scope, or when it carries detailed client/project facts.
- Omit both to make it global. There is no separate "global" flag — the registry
  stores unset as `null`.
- `list_capabilities({ "context": null })` lists just the globals.

Server-side behavior: remote boxes pick a change up on deploy, local on MCP/API restart.

`aliases`

Short alternate names people or agents might use. Use nouns and labels:

```json
["filing", "desktop cleanup", "invoice filing"]
```

`triggers`

Intent phrases the top-level assistant might see in a user request. Use verb phrases and realistic requests:

```json
[
  "file this invoice",
  "organize these files",
  "triage this request",
  "turn this into tasks"
]
```

In Phase 1, search is metadata search. Put discoverability language in `description`, `aliases`, or `triggers`. Do not assume `AGENTS.md` text is searchable yet.

`provider_support`

Which model/runtime families can reasonably use or run this capability. This is informational in Phase 1:

```json
["claude", "codex"]
```

`delegation`

How work should be handed off:

```json
{
  "mode": "qalatra_agent",
  "target": "."
}
```

Useful modes:

- `qalatra_agent`: delegate by queueing a Qalatra agent job
- `mcp_tool`: call an MCP tool directly
- `manual`: suggest a human action
- `none`: discoverable but not directly delegable

`permissions`

The capability's action policy. This is the registry's most important guardrail. Use simple values:

- `allowed`: can do directly
- `confirm`: ask before doing
- `double_confirm`: ask with extra care before doing
- `never`: do not do this action

Examples:

```json
{
  "read_files": "allowed",
  "move_files": "confirm",
  "delete_files": "double_confirm",
  "send_email": "never",
  "purchase": "never",
  "publish": "confirm"
}
```

Permissions should be conservative. A memory file or agent instruction should never override a stricter permission in the capability registry.

`files`

Files the capability owns, reads, writes, or should include in future context bundles.

Useful roles:

- `instructions`: standing agent instructions, usually `AGENTS.md` or `CLAUDE.md`
- `adapter_skill`: `SKILL.md` or runtime-specific adapter instructions
- `project_context`: project-level context
- `contacts`: authoritative contact/reference information
- `project_details`: durable project metadata
- `knowledge`: general capability knowledge
- `routing_rules`: rules for classification, routing, or filing
- `naming_conventions`: naming and formatting rules
- `examples`: examples the agent can imitate
- `output`: generated output folder
- `writeback_target`: where durable memory should be written

Use relative paths for files inside the agent folder. Qalatra resolves them to absolute paths during scan.

```json
{
  "path": "knowledge/routing-rules.md",
  "role": "routing_rules",
  "readable": true,
  "writable": true,
  "index_for_search": true,
  "include_in_bundle": true
}
```

Phase 1 registers these files. It does not yet index their contents.

## What Belongs In Capabilities

Put routing metadata here:

- what this thing does
- how a user might ask for it
- alternate names
- context/project scope
- delegation target
- action permissions
- files that define or support the capability

Put execution details in the normal agent fields:

- `command`
- `coding`
- `concurrency_key` — jobs sharing a key never run at the same time; defaults to the agent
  folder. Set the same key in every folder that works on one checkout (`plan/`, `execute/`,
  `pipeline/` under a repo).
- `worktrees` — `true` runs each task-bound job (`external_meta.task_ref`, e.g. a FlightDesk
  dispatch) in its own git worktree under `<repo>/.qalatra-worktrees/<task>`, so different tasks
  in one folder run in parallel. `worktree_base` overrides the base branch (default: the repo's
  `agents/pipeline-config.md` `base_branch`, then `origin/HEAD`); `worktree_copy` lists untracked
  repo-relative files (`.env`) to copy into a new worktree. See AGENTS.md "Per-task worktrees".
- `memory_high` / `memory_max` — per-run cgroup limits on Linux/systemd hosts, in systemd size
  syntax (`"2G"`, `"3072M"`). Default `1G`/`2G`, or the box's `agentMemoryHigh`/`agentMemoryMax`
  settings. Invalid values or `memory_max` below `memory_high` are logged and ignored.
- runtime-specific behavior
- output rules

Put long-form instructions in files:

- `AGENTS.md`
- `CLAUDE.md`
- `SKILL.md`
- `knowledge/*.md`

Put task state in Qalatra tasks and notes:

- current priorities
- status
- task-specific context
- decisions from active work

Put durable memory in the future memory index sources:

- daily notes
- project docs
- task notes
- agent outputs
- structured records

## What Not To Put In Capabilities

Do not put secrets or credentials in capability metadata.

Credentials files are never registered as an agent's files, whether found by the scan or listed in
`capability.files`: `.env` and its variants (`.env.local`, `.env.production`), `.envrc`, keys and
certificates (`.pem`, `.key`, `.p8`, `.p12`, `.pfx`), SSH private keys (`id_rsa` and the like), and
any file named for a password, secret, credential or token. Registered files are indexed for search
and can be bundled into what an agent is given, so a listed one is skipped with a warning in the
server log. The rule looks at the file name only, so a folder named `token-service` is fine.

Do not put long prompts directly in the `capability` block. Use `AGENTS.md`, `CLAUDE.md`, or `SKILL.md`.

Do not put live task state in capabilities. Use tasks, notes, and agent jobs.

Do not put detailed client/project facts in a global capability unless the capability is scoped with `context` or `project`.

Do not use capability search as permission to act. Search only finds candidates. Permissions decide what can happen.

## How A Top-Level Assistant Should Use Capabilities

For a request like:

> File this invoice and send Sarah a note.

The assistant should:

1. Call `search_capabilities` with the request text.
2. Inspect likely matches, such as Filer and email/communications capabilities.
3. Call `get_capability` for any candidate that may be used.
4. Check `context`, `project`, permissions, delegation mode, and files.
5. Ask for clarification if multiple scopes could match.
6. Confirm before risky actions based on the permission profile.
7. Delegate only when the capability's `delegation_mode` supports it.

The assistant should not:

- pick an agent only because its folder name vaguely matches
- use fuzzy memory as authority for permissions
- send email, move files, delete files, spend money, or publish without checking the capability's permission profile
- cross contexts/projects without an explicit reason

## MCP Tools

Capabilities are exposed through MCP:

- `list_capabilities`: list registered capabilities, optionally filtered by `context`, `project`, `kind`, or `active`
- `get_capability`: fetch one capability by id or path, including files and permission profile
- `search_capabilities`: keyword search over name, description, aliases, triggers, context, project, and path
- `rescan_capabilities`: rerun the filesystem scan and refresh registry rows

### Scans, removed folders and `active`

Qalatra Server's scan (startup, `POST /api/v1/agents/rescan`, `GET /api/v1/agents`) and
`rescan_capabilities` share one write path (`syncScannedAgents` in
`server/capability-registry.js`): the `agents` row (including `concurrency_key` and `worktrees`),
the `capabilities` row and its `capability_files` are written in one transaction, so a failure
part-way leaves both tables as they were.

A scan also prunes. A row is pruned when its folder is under the scanned root, the scan did not
find it, and its `agent.config` is no longer on disk. Its `agents` row is deleted and its
capability is kept with `active = false`. A folder whose `agent.config` failed to parse, or that
was newly excluded, keeps its rows. `rescan_capabilities` accepts any `root`. A narrow rescan
prunes only under that root, and a root that does not exist prunes nothing. When the folder
comes back, the next scan recreates the agents row and sets `active` from its `agent.config`
again, so a config that declares `"capability": { "active": false }` stays inactive.

`active` controls visibility: `search_capabilities` returns active capabilities only, and
`list_capabilities` can filter on it. It does not block queueing or launching a job. A job for
a folder that is gone fails at launch anyway.

Example flow:

```text
search_capabilities({ "query": "file this invoice" })
get_capability({ "id": "cap_..." })
```

## HTTP API

The authenticated HTTP API mirrors the MCP surface:

- `GET /api/v1/capabilities`
- `GET /api/v1/capabilities?query=file%20this%20invoice`
- `GET /api/v1/capabilities/:id`
- `POST /api/v1/capabilities/search`
- `POST /api/v1/capabilities/rescan`

## Authoring Checklist

For every important agent, ask:

- Is the `name` human-readable?
- Does the `description` say what the agent actually does?
- Would a top-level assistant find it from normal user wording?
- Are `aliases` and `triggers` present for common phrasing?
- Is `context` or `project` set if this should not be global? (Unset means global —
  it will surface in every context-scoped search.)
- Are risky actions represented in `permissions`?
- Are important instruction and knowledge files listed or inferable?
- Is the delegation mode correct?

## Current Limits

Phase 1 does not include embeddings.

Phase 1 does not index arbitrary markdown or daily notes.

Phase 1 does not build context bundles.

Phase 1 does not make `AGENTS.md` searchable. The scanner registers known files so later phases can index and bundle them.

The first win is reliable capability discovery: Qalatra knows what exists, what it is for, where it lives, and what guardrails apply.
