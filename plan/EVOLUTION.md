# Qalatra — Evolution Notes

Deployment examples use fictional names for people, agents, hosts and projects.
Use the current inventory to identify live systems.

## Desktop view: ⌘V pastes what was copied here, not what was selected on the box (2027-01-02)

Pasting from the Mac into the Desktop view could put the wrong text on the box. Reproduced on a
throwaway TigerVNC 1.13.1 display with made-up text (`npm run test:desktop-e2e`):

- **Cause.** A VNC server can send text that was only *selected* (TigerVNC `SendPrimary=1`, its
  default; x11vnc does too). Clicking into an address bar or double-clicking a word was enough.
  The view wrote every text the box sent straight to the Mac clipboard, so the text copied on the
  Mac was gone before ⌘V read it. Same with and without the extended clipboard.
- **Second cause, found by the end-to-end test.** A selection's text arriving between our
  announcement and the box asking for the text made noVNC forget the announced text: the paste
  came out empty. Only on a slow link, with a selection made just before the paste.
- **Not a cause.** Ctrl+V being sent before the box has the text: no failure up to a 1 s round
  trip, with or without the old 60 ms wait, which is removed.
- **Rules** (`ui/src/lib/desktopClipboard.ts`, no React or DOM, so a Node test runs it). Text
  from the box goes to the Mac clipboard at once only after a copy or cut key (⌘C, ⌘X, Ctrl+C,
  Ctrl+X, Ctrl+Insert, with or without Shift; the window is 3 s and ends at the next paste).
  Other text is held and written when the pointer or focus leaves the desktop, which is how a
  Copy button or a menu's Copy still reaches the Mac. ⌘V announces the Mac's text only when it is
  new; otherwise it only presses Ctrl+V, so a copy made on the box with a button still pastes on
  the box. The announced text is put back into noVNC after the box sends its own.
- **Limit.** The client cannot tell a selection from a copy made with the mouse: both arrive as
  the same message. Copy on the Mac, select on the box, leave the desktop, come back, ⌘V: the
  selected text pastes, because it reached the Mac on leaving. A server that should never send
  selections sets TigerVNC `SendPrimary=0` (x11vnc `-noprimary`).
- **Tests.** `npm run test:desktop` now also runs the rules against a fake client (it fails on
  the old behaviour) and is part of `ci:server`; the bridge test in it expected a greeting that
  status stopped reading on Linux and had been failing there unnoticed. `npm run
  test:desktop-e2e` runs 78 checks against a real Xtigervnc through noVNC, with and without
  150 ms of delay each way and with and without the extended clipboard; it skips where
  Xtigervnc, xdotool or Playwright is missing. x11vnc itself was not available; its plain
  cut-text path is what the "plain" scenarios exercise.

Next: the restore in `onServerText` writes noVNC's private `_clipboardText`; if a noVNC release
keeps the announced text itself, it can go.

## Failed-job cards clear with the work and say what to do (2027-01-02)

A failed job's card read like a log, its "I'll fix it" button did nothing, and the failure
stayed open (with a second card six hours later) after its task was completed or archived.

- **Kept per task.** A task job's failure is keyed `task:<id>`, not the agent folder, so two
  tasks in one folder are two incidents. `closeFinishedIncidents` (`server/incidents.js`) closes
  a failure whose task is completed, archived or deleted, whose heartbeat is deleted, or whose
  folder is gone, and withdraws its card: no reminder, no "Recovered" card. It runs in the
  30-second sweep, so it covers every way a task is closed, and at once for closes made in the
  app. Incidents already open are judged by the tasks in their own failure history.
- **Plain cards.** Which job, why in everyday words, whether it runs again by itself, the one
  thing to do, and that Qalatra raised it. The log-like detail is in `questions.details`, which
  the apps keep collapsed with the job log.
- **Buttons that act.** Run it again (a heartbeat that is on, or an active task no orchestrator
  runs, with nothing queued; one press queues at most one run), Open the task, Pause this
  heartbeat (owner only), Dismiss (quiet until a job fails again). Any answered or dismissed
  card silences the reminder.
- **An agent first, optionally.** `jobAlerts.agentFirst` names a configured delegate; the card
  is addressed to it and comes back after four hours. Off by default. Logins, an unknown name
  and the delegate's own failure go to the person. A push waits while the agent has the card.
- Redaction no longer removes one-character environment values (a flag set to `1` blanked
  every "1" in a title).

Next: a Settings screen for `jobAlerts`; a re-run or "open chat" button for a failed chat turn.
See docs/job-alerts.md. Covered by `npm run test:incidents` and `npm run test:questions`.

## A card can be addressed to another agent (2027-01-01)

Agents on other boxes raised cards meant for the owner's assistant agent by typing "For Ivy:"
into the title. A card had no recipient, so every one landed in the owner's inbox, badge and
counts, and the owner had to work out that it was not for them.

- **`questions.addressed_to`** (NULL = the person, so every existing card is unchanged), with
  `returned_at`, `return_reason` and `return_note`. `ask_question` takes `addressed_to`: the name
  of a delegate configured in `QALATRA_DELEGATES` (`delegateNames` in `mcp/delegates.js`). An
  unknown name falls back to the person and the tool result says so.
- **One test for "is this the person's card"**: `forPersonSql` / `isForPerson` in
  `server/questions.js`. `listQuestions` (default `audience: 'person'`), `countOpenQuestions`, the
  agent directory's counts and "needs you" state, a chat's `open_questions` and its pinned
  questions all use it. Message approvals and `requires_human` cards pass it whatever the row
  says, and `ask_question` refuses to address either.
- **The addressee answers as itself** through the existing verified delegate path
  (`delegateAnswer`): same key check, same audit row, `answered_by: delegate:<name>`; only the
  reason becomes optional on a card addressed to that delegate. An unverified caller is refused.
- **Nothing gets lost.** `returnOverdueQuestions` (a one-minute worker pass) brings back a card
  still open after four hours, once, with one `question:changed` event. MCP
  `hand_question_to_person` does it at once, for the addressee or the asker. Overruling an
  addressed answer makes the card human-only, so it is the person's from then on.
- **Apps.** `GET /questions?audience=agents` feeds a closed "With <agent>" section on the desktop
  Questions and All questions screens and the mobile Questions screen. The response echoes
  `audience`, so a newer app against an older server shows no section instead of a second copy of
  the inbox, and an older app against a newer server just does not receive these cards.
- **Known gaps.** The four hours are a constant (`ADDRESSED_RETURN_HOURS`), not a setting. The
  clock runs from when the card was asked. Addressing works only on the box whose MCP the asker
  uses: the name must be a delegate configured there. See `docs/question-delegates.md`.

## An agent can read an approved message another agent raised, by card id (2026-12-31)

One agent often raises a message approval and a different agent sends the message. The sending
agent could see that the card was answered but not read the approved words: `get_answers` returns
only the calling folder's cards, and `list_questions` is folder-scoped, capped at 200 and has no
lookup by id. The honest result was a refused send and a late message.

- **New MCP tool `get_question`** (`readQuestionById` in `server/questions.js`): one question by
  its full id. A partial or unknown id is refused; there is no search and no listing.
- **Your own folder's questions** come back in any state.
- **Another folder's question** is readable only when it is a message approval. Answered, it
  returns the stored answer, `approved`, the exact `message_text`, `answered_by` and `answered_at`
  as stored, the revision, the title, who asked, and the recipients, subject and channel. Open
  (including a draft that was replaced) or withdrawn, it returns the status and nothing of the
  card. "Ask for changes" and "Don't send" are answered with `approved: false` and no text. Any
  other kind of question from another folder is refused with the reason.
- **Read only.** One `SELECT`. It never sets `delivered_at` or `updated_at`, so the agent that
  asked still collects its answer from `get_answers`. The thread and the draft body are not
  returned across folders: the only text to send is `message_text`.
- **`get_answers` is scoped as before.** When `question_ids` names another folder's card the
  result now also carries `other_folder` and a `note` pointing to `get_question`, where it used to
  be a silent empty list. Without such an id its output is unchanged.
- **Limits.** Reading a card never authorizes sending it; whatever gate authorizes a send still
  decides. Identity for a caller that is not a Qalatra job is self-reported, as everywhere in the
  questions tools. Same server only. Both the asker and the reader can now hold the approved
  text; `delivered_at` in the result says whether the asker has collected it.
- Covered by `npm run test:questions`.

## New chats and terminals open in the right folder after an app update (2026-12-31)

After the desktop app updated itself, every new chat or terminal printed "getcwd: cannot access
parent directories" and Claude refused to start ("The current directory no longer exists").
Chats opened before the update kept working.

- **Cause.** The tmux server was started with no folder of its own, so it inherited Qalatra
  Server's folder: the app bundle. It outlives the app on purpose. The updater deleted the old
  bundle and left the tmux server in a folder that no longer existed. tmux 3.8 changes folder in
  the server before it forks a pane and skips that when the server's own folder is gone (`getcwd`
  fails), so `new-session -c <folder>` was ignored and every pane opened in the deleted folder.
  tmux 3.4 changes folder in the child and never had the problem; it is the tmux version, not
  the operating system.
- **New servers.** Every tmux spawn in `server/terminal-sessions.js` now runs from the home folder
  (`stableCwd()`), including `start-server` and its `systemd-run` form, so a tmux server never
  sits in a folder an update can delete.
- **Servers already stuck.** They cannot be moved, and killing one would end every open chat. So
  `new-session` now gets a pane command (`paneCommand`) that changes to the requested folder and
  then becomes the user's login shell. It is passed as separate arguments, which tmux runs
  without a shell, so the folder needs no quoting. It is used on every server, stuck or not.
- **Also fixed.** Attaching to a terminal whose folder had been deleted since it was opened
  closed at once, because the attach client was started in that folder. It now starts from the
  home folder when the session's folder is gone.
- **Limits.** On a stuck server one "getcwd" line can appear above the first prompt, until that
  tmux server exits. Windows or splits opened by hand inside a terminal on a stuck server still
  start in the deleted folder. A tmux `default-command` set in the user's own `tmux.conf` no
  longer starts Qalatra's panes. A chat that already failed has to be opened again.
- **Test.** `npm run test:terminal-cwd` (in `ci:server`), on its own tmux socket. It prints
  whether the installed tmux is affected; the stuck-server case can only fail on an affected one
  (checked against tmux 3.8 built from source), the home-folder case fails on any.
- Needs a desktop release to reach the Mac.

## One-tap reason on edited, declined or overridden cards (2026-12-30)

An edit or a "no" on a card did not say why, so a wrong fact and a preferred word looked the
same to anything scoring agents on the owner's answers. When the owner's answer goes against
the asking agent (a message approval edited, sent back or declined, or a choice other than
exactly the recommended option), the apps now offer four optional buttons: Wrong fact, Wrong
call, Wording, My preference.

- **Stored** in `questions.override_reason` (`wrong_fact`, `wrong_call`, `wording`,
  `preference` or NULL): the reason for the card's current answer. A message approval sent
  back with "Ask for changes" loses its answer when the agent posts a new draft, so
  `question_override_reasons (question_id, revision, choice, reason, set_at)` also keeps one
  row per answered draft that has a reason. Both are additive. `updated_at` is not bumped.
- **Set** only by `POST /api/v1/questions/:id/reason` (`setOverrideReason` in
  `server/questions.js`), after the answer. It writes the reason and nothing else, so it never
  delivers the answer again, wakes a task or reopens the card. No MCP tool takes it. A new
  answer or a reopened card clears the column.
- **Eligibility** is decided on the server (`overrideReasonAllowed`) and returned as
  `override_reason_allowed`; apps show buttons only when it is true, so a card on an older
  server shows none. Not eligible: sent as written, recommendation taken, no recommendation,
  free text, delegate decisions, and cards Qalatra asks itself. A relayed answer is the
  owner's and is eligible.
- **Read** in the REST question payload, MCP `get_answers` and `list_questions`.
- **UI** (desktop/web and mobile): the buttons sit on eligible answered cards, and a "just
  answered" strip offers them once at app level right after such an answer, because lists drop
  a card the moment it is answered. The strip never holds up the next card and leaves by
  itself.
- Mobile change is JavaScript only: an over-the-air update, no store build.
- Also fixed: the mobile Withdraw button could be tapped twice and then showed a raw error.

## Talk about this: discuss a card without answering it (2026-12-30)

Every open question card has **Talk about this** (web, desktop, phone; Questions, All
questions, the project overview). It opens a Turns chat with the agent's folder, titled
`About: <card title>`, whose first message gives the agent the card. The card stays open,
shows **In discussion**, and is pinned inside that chat, where it can be answered. Pressing
again opens the same chat (reopened if closed, replaced if cleared).

- `POST /api/v1/questions/:id/discuss` → `{ question, conversation, created }`
  (`discussQuestion` in `server/v1.js`, `discussQuestionDb` in `db-worker.js`). A
  per-question lock makes a double press one chat and one opening message.
- `questions.discussion_conversation_id` is the link. It is separate from
  `conversation_id` (the asker), so `conversationForQuestionDb`, the task wake and the
  app's `forwardAnswer` deliver exactly as before. The discussion chat is never told the
  answer: `getAnswers` hides the card from that chat (also by id), and `answer_question`
  is refused there. Only the person's tap records `answered_by = 'human'`.
- The opening message (`discussionOpeningMessage`) shows the person one line; the rules
  and the card ride in a `<qalatra-note>`. The card is JSON between `<question_card>`
  tags with every `<` escaped, declared quoted data, and is shortened (thread and context,
  never the draft) to stay inside one prompt.
- Stale answers: `POST …/answer` takes `revision`, the one the card was showing; a
  mismatch is a 409 and nothing is recorded. `changed_open_at` marks a draft replaced
  while the card was open; a client that sends no revision (an older app) cannot `send`
  or `send_edited` such a card. Cards show "This text changed since you last saw it" and
  hide the new draft until **Show me the new text** (`seenRevision` in the shared client).
- Fixed on the way: the message approval card kept the previous draft in its edit box
  after a redraft. It now remounts per revision.
- Schema: four nullable columns on `questions` and one index, all additive. Mobile is a
  JavaScript-only change (no new runtime identifier).

Known gaps: a card stored on a server where the agent's folder does not exist (the
agent's MCP points elsewhere) answers 400 instead of starting the chat on another server.
The phone remembers which revision was seen only for the session. Covered by
`npm run test:questions` (`scripts/test-question-discussion.mjs`).

## Update banner shows in the all-servers views (2026-12-21)

All chats and All questions fill the window through their own early return in `App.tsx`,
which left out `UpdateBanner`. With either open (the choice is remembered across launches),
Check for Updates found a release and showed nothing. Both layouts now render the banner.

## Mobile All servers for Chats and Questions (2026-12-21)

The phone's Chats and Questions tabs have an **All servers / This server** switch. It
is shown when more than one server is stored, remembered per tab, and defaults to All.
All fetches each server in parallel (`mobile/src/lib/servers.ts`), labels every chat
and question with its server, and names servers that could not be reached. A chat
opened from All carries `serverId` in its route, so its calls go to that server
(`setConversationHome`) and it shows that server's agent names. Questions are answered
on the server that listed them. The Questions badge totals every server while that tab
is on All. Known gap: a question whose chat runs on a different server than the
question does opens the chat on the question's server.

## Quitting the desktop app kills only its server (2026-12-21)

`clearPort` in `electron-main.js` force-killed every pid `lsof -ti :3456` returned. That
list includes every client connected to the port: the app's own network helper, a dev
app and any script. It now uses `tcp:<port> -sTCP:LISTEN`, so only the listening server
is killed, both on quit and when clearing a stale server at startup.

## Mobile Tools tab setting survives a relaunch (2026-12-21)

The phone stores navigation settings per server. At startup `App.tsx` loaded those
settings at the same time as the server list, so they could be read before the
active server was known. They then fell back to the local-server entry, and the
Tools tab came back off after every launch. The server list now loads first.

## Removing the selected server no longer strands the phone (2026-12-21)

On mobile and web there is no local server to fall back to. Removing the selected
server cleared both the active and default ids, so the app showed the first-run
connect screen while other servers were still stored. `removeInstance` now makes
the next stored server the default, and `getActiveInstanceId` falls back to the
first stored server when nothing valid is selected. That second change also
recovers a phone stranded by an older build. The desktop still falls back to Local
Server. Covered by `npm run test:instance-selection`.

## Server PATH from the login shell (2026-12-21)

A server started from Finder, the Dock or launchd had the bare macOS PATH, so the
installed app reported "tmux is not installed" while Homebrew's tmux was there.
`server/login-path.js`, imported first by `server/index.js`, appends the login
shell's PATH and well-known install folders before anything spawns. Entries that
were already there keep their order. `QALATRA_SKIP_LOGIN_PATH=1` turns it off.

## Login checks under user services (2026-12-17)

Services can lack the shell path for a native Claude install. When the default
command is missing, check the user's local installation. Preserve explicit paths
and log inconclusive probes without exposing any command output.

## First-failure alerts and product privacy checks (2026-12-17)

Failures create a local incident, one Questions card, one escalation and a recovery.
Heartbeat state, Settings → Instances and MCP show the same records. The six-hour
Claude login check uses no prompt. See docs/job-alerts.md for channels and limits.
CI checks client and server sources, mobile exports and synthetic desktop and web traffic.

## Cloud worker pins follow the release command (2026-12-17)

The operator release command now pushes the tag, waits for the complete GitHub release,
then advances and verifies the cloud app version. The provisioning worker acknowledges
a pause between jobs so new work waits safely through the restart. Tested fleet playbooks
have a separate release path using the same command.

The server CI suite now also runs the FlightDesk dispatch tests under system Node after
the native rebuild. This covers refusal and replay of old session operations on every push.

## FlightDesk session operations move to the relay (2026-12-16)

Qalatra no longer calls Claude Bridge. A stray `SESSION_OP` gets a recorded failure
directing the caller to the FlightDesk relay. If the ledger already has an outcome,
Qalatra replays it even when FlightDesk reports the request as acknowledged or running.
The dispatch tests cover both states and the regular agent job recovery path.

## Release dependency checks (2026-12-16)

The first v1.9.94 audit caught new advisories for semver and Vite. Before publication,
updated the UI to Vite 8.3.7 and the affected semver copies to 6.3.2 and 7.8.6.
The root override targets only 7.x because electron-updater and app-builder-lib
request the 7.7 patch line. Existing packaging exceptions are unchanged.

## Choose a Claude profile per task, chat or terminal (2026-12-16)

The server lists its existing Claude profiles. Desktop task details, New chat and terminal
launchers offer them alongside the agent default. The choice travels with a queued job,
including a delayed answer to a question, and recurring tasks inherit it. Each task can
resume a different session per profile. Live and Turns chats keep one profile throughout.

Tested with two profiles in one folder, switching back to an earlier session, a missing
profile, a configured local command, and Live pause and resume. See
[Claude profiles](../docs/capabilities.md#claude-profiles).

## Portable configuration and examples (2026-12-16)

- Removed workstation paths and personal examples from tooling, comments, fixtures and
  guides. `AGENTS.md` records the convention for new work and developer attribution.
- Android submissions use `PLAY_KEY_FILE` or the local home directory. The legacy
  standalone macOS MCP plist is generated on demand from the current checkout.
- The question tests now cover two delegates representing different people on one
  instance. Each key selects its own label, filter and audit identity. Both delegates
  are refused on send approvals and human-only questions.

## Verified delegate decisions and owner corrections (2026-12-16)

A configured delegate can clear routine questions with `answer_question(as_delegate: true, reason: …)`.
The MCP child verifies a dedicated header against `QALATRA_DELEGATES` on every call.
The card shows the verified name and reason. Verbatim relays keep their own label.
Both modes refuse sends, human-only gates, self-answers and closed cards.

- Desktop and mobile can filter today's decisions and overrule a delegate. The history
  and key fingerprint stay in `question_delegate_answers`. An overruled card reopens
  for the owner, whose next answer carries `revised_by: human`.
- Delivery receipts are revision-specific. Overrule cancels a queued local delivery.
  A running task gets the correction behind its current job. Chats and `get_answers`
  carry the attribution as well.
- Tested in `test-questions`, `test-question-relay-e2e` and the fleet's human-only gate test.
  [Configuration and rollout](../docs/question-delegates.md) remain opt-in per box.

## Agents can relay the human's answer to a question (2026-12-14)

A coordinating agent manages the fleet over MCP, and box agents ask the human through `ask_question`. When the human
answered in chat with that agent ("approve 1, yes on 2"), nothing could record it: the MCP had no answering
tool and the tunnels only forward `/mcp`, so the human still opened each box's inbox and tapped.

- New MCP tool `answer_question` (`mcp/tools/questions.js`) over `relayAnswer` in
  `server/questions.js`. It needs the human's words verbatim (`relayed_from`, stored on the answer)
  and records `answered_by = relay:<agent>`. `get_answers` returns `relayed_by`, and the follow-up
  message typed into a chat or a woken task quotes the human.
- The same post-answer path as the owner's tap: `finishAnsweredQuestion` in `server/v1.js` (deliver
  into the asking chat, else wake the task). The MCP child reaches it over its IPC channel
  (`mcp/parent.js` → `qalatra:question-answered` in `server/index.js`), and the tool reports
  `delivered` / `woke_task`.
- Refused, with nothing changed: message approvals, questions asked with `requires_human: true` (new
  column and `ask_question` flag, for any card whose answer is the human's go-ahead for a privileged
  action), questions that are not open, and the relaying agent's own questions.
- For example, the card reads "Answered by Ivy for you" with the human's words quoted under it.
- Not solved: any agent with full MCP access to a box can relay an answer to any of that box's
  other questions. The refusals are the safety line, so a card that gates something must set
  `requires_human`.

Covered by test-questions and the new `scripts/test-question-relay-e2e.mjs` (real server + MCP child).

## Redaction only where text leaves the box (2026-12-14)

Question cards were run through the cross-box thread sanitizer, which also blanks absolute home
paths, so a card's spec path showed as `[redacted]` and couldn't be opened. Redacting on this box
protects nothing: the agent already wrote the text. Now only cross-box threads (a mirror, or a
thread with a peer box among its participants) are sanitized; local threads and questions are
stored as written. Covered by test-questions (a spec path, a UUID and a token-shaped line survive)
and test-threads; test-thread-peers still checks cross-box sanitizing.

## A Live Codex chat keeps its own session after a crash (2026-12-14)

After a Mac crash a long Live Codex chat resumed a small subagent thread instead of the
conversation. Qalatra can't hand Codex a session id, so it took "the newest Codex session in the
folder since launch" as the chat's, and Codex subagents (and other Codex chats) write sessions in
the same folder. Every chat view wrote that guess into `session_id`, so the id drifted to a subagent.

- `codexSessionForConversation` replaces `newestCodexSessionSince`: only top-level sessions count,
  sessions carrying another chat's `<qalatra-note>` never do, and a session carrying this chat's note
  is pinned.
- `ensureCodexSession` checks the stored id before any terminal starts; a subagent's or another
  chat's id is replaced by the chat's note-carrying session (else the subagent's parent), and if
  none is found it refuses instead of silently starting blank.
- The "terminal ended" banner now offers the folder's sessions with this chat's marked; the picker
  leaves subagents out.
- New columns: `previous_session_ids` (history of every switch), `live_launched_at` (survives restarts).
- `scripts/test-conversation-e2e.mjs` no longer passes `$TMUX` on: run from inside a Qalatra
  terminal, its `tmux kill-server` was killing the user's real tmux server.

## Chat drafts are kept (2026-12-12)

Text typed into a chat's message box was lost on leaving the chat. ChatComposer now keeps the
unsent text per conversation in localStorage (`qalatra.chat.draft.<id>`), cleared when the message
is sent, so it survives switching chats, screens and app restarts. Attached files are not kept.

## Each server says which agents it can run; OpenCode chats (2026-12-12)

- **Why:** the Claude/Codex choice showed everywhere, including on servers where Codex is installed
  but not signed in, and there was no way to use any other agent CLI.
- **What a server reports** (`GET /api/v1/conversations/runtimes` → `agents`, `server/cli-runtimes.js`):
  Claude, Codex and OpenCode with `available` and a `reason`. Installed is checked in a login shell;
  Codex must also pass `codex login status`. Claude is never held back by its sign-in check, because
  folders run it under other accounts. OpenCode comes with the models `opencode models` lists and is
  left out entirely where it isn't installed. Cached 60 s; `?fresh=1` rechecks.
- **Settings win over detection** (Settings → General → "Agents offered on this server"):
  `hiddenAgents`, `alwaysOfferAgents`, `opencodeModels` (narrows the model list), and
  `terminalCommands` (`Name = command` per line) for any other CLI. Those are terminal-only: they can
  be started in a new terminal and get no chat view.
- **OpenCode chats:** a third chat runtime (`conversations.runtime = 'opencode'`, `conversations.model`).
  Turns mode only. Each turn is `opencode run --auto --model <m> --format json [--session <id>] -- <message>`
  (adapter in `server/agent-runtimes.js`); the chat is read with `opencode export <id>`
  (`server/opencode-transcripts.js`), re-run only when OpenCode's database changed. Command:
  `agent.config` `opencode_command` → `defaultOpencodeCommand` → the built-in.
- **App:** New chat lists the server's agents, greys out one that can't run with the reason as its
  tooltip, and shows a model picker for OpenCode. The terminal "start with" row uses the same list.
- **Checked:** a real two-turn OpenCode chat on a test server (session resumed, tool call shown);
  `scripts/test-opencode-chat.mjs` in `npm run test:conversations`. Not checked live: the greyed-out
  "not signed in" state (unit-tested only), and OpenCode on Windows.
- **Gap:** no Live (terminal) OpenCode chat, no resume of a session started by hand, and questions
  asked from an OpenCode chat are not tied to it unless the agent passes `conversation_id`.

## Question explanations render Markdown (2026-12-11)

Agents write a question's explanation (`context`) in Markdown, and the Questions screens showed it
raw (`**bold**`, backticks). QuestionCard and MessageApprovalCard now render it with ChatMarkdown,
the chat's sanitized renderer, so bold, lists, code and links show properly and file paths are
clickable (opened on the server the app is on; the reason is shown when that fails). A folded
explanation keeps about four lines and fades out. The mobile app still shows it as plain text. Agents had also been pasting whole emails into `context`: an HTML email
converted to text keeps its layout tables as lines of bare `|` plus tracking links. The renderer now
drops pipe-only lines, and `ask_question`'s `context` description tells agents to summarize and link
instead of pasting a body, and to use `message_approval` for a reply that needs approving.

## Answering a task's question wakes the task (2026-12-11)

An agent working a task could ask for approval (or any blocking question) and end its run before
anyone answered, and the answer sat unread until something else ran the task. Chats already had the
answer typed back in. Now answering a blocking question an agent job asked about its task queues a
follow-up job on that task with the answer as its message, in the words a chat gets
(`answerDeliveryMessage`), and it resumes the asking agent's session. The question is marked
delivered. Left alone: a task with a job queued or running (that run reads it with get_answers),
a task that is not active or has no agent, a FlightDesk-run task (the orchestrator owns its
stages), non-blocking questions, and questions not asked from a job. Rules in
`questions.taskToWake`, covered in `scripts/test-questions.mjs`; checked end to end on a test
server.

## Task attachments open again in the desktop app (2026-12-11)

Clicking an attachment did nothing. The app opened its bytes as a `blob:` URL with `window.open`;
Electron's window-open handler passes every URL to `shell.openExternal`, and macOS can't open a
`blob:` URL. The desktop app now saves the bytes to a fresh temp folder and opens them with the
default app (`shell:open-bytes` in `electron-main.js`, `openBytes` in the preload); runnable types
are revealed in Finder instead, as for `shell:open-path`. A failure now shows a message. Browser
builds still open the blob in a new tab.

A Markdown attachment whose file is still on the server (`local_path`, checked with
`/api/files/exists`) opens in Qalatra's Markdown editor instead, read and saved on the server, so
nothing is copied to this computer. Others, and Markdown that only exists in the bucket, take the
temp-file route.

## Chats can run Codex; terminals can start Claude or Codex (2026-12-10)

New chat has a Claude/Codex choice next to Turns/Live, remembered per device. The choice is stored
on the conversation (`runtime`, default `claude`) and never changes.

- **Reading:** `server/codex-transcripts.js` turns Codex's session files
  (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`) into the same chat items as Claude's
  transcripts. It reads both record formats seen in the wild: `item_completed` items (codex-cli
  0.16x) and the older `user_message`/`agent_message`/`*_end` events. Injected context is not shown.
- **Session ids:** Codex can't be handed a session id, so a Codex chat starts with a placeholder.
  Turns learn the real id from `thread.started`; Live finds the newest Codex session for the folder
  created since the chat launched its terminal. Codex writes the file only when its first turn
  starts and doesn't keep it open, so asking the process (lsof) was unreliable.
- **Live:** the Codex TUI in tmux, resumed with `codex resume <id>`, with the update screen turned
  off. Messages are pasted in as for Claude. Busy/idle comes from the session file.
- **Conversation note:** Codex has no `--append-system-prompt`, so the note rides on the first
  message in `<qalatra-note>` tags, hidden in the chat. Questions and tasks still link to the chat
  through the MCP caller headers.
- **Command choice:** a Claude chat no longer picks up a folder command that runs Codex; it uses the
  default Claude command instead.
- **Not for Codex:** answering prompts from the chat (Codex runs with approvals bypassed) and
  Claude account profiles.
- **Terminals:** opening a terminal from New chat offers Shell / Claude / Codex. The server picks the
  command (`start` on `POST /api/terminal/sessions`, through `liveCommandFor`). The "open a terminal /
  chat in another folder" link moved directly under the search box, so it isn't buried under a long
  agent list. Codex chats are labelled in the chat list and header.

Verified on a test server with real Codex 0.165: a Turns chat (two turns, resumed), a Live chat
(first message, a follow-up with a tool call, pause then a resuming message) and a Codex terminal.
Covered by `scripts/test-codex-chat.mjs` (in `npm run test:conversations`).

## Search on the All agents page (2026-12-10)

The Agents directory (`ui/src/components/agents/AgentsView.tsx`) has a search box in its toolbar.
Every word typed must appear in the agent's name, description, project, context or folder
(`matchesSearch`). While searching, results come from every category, not just the open tab, and are
shown as cards or rows (never the repo grid), with a count of matches. Escape clears it.

## The Desktop status check no longer locks TigerVNC (2026-12-10)

`server/desktop.js` checked for a desktop by connecting to the VNC port and hanging up after the
greeting. TigerVNC counts a connection that closes before logging in as a failed login and, after
five with no successful login in between, blocks 127.0.0.1, which every viewer and the bridge come
from. Its one retry after each block was taken by the next status check, so the block doubled and
never cleared: ivy's Desktop showed "Too many security failures" after a few days. The status now
reads `/proc/net/tcp{,6}` for a listener (`listeningInProc`) and only falls back to the greeting
where /proc is missing. Recovering a box: `systemctl restart xvfb.service` clears the list.

## Mobile app: new look, Chats and Questions (2026-12-09)

The Expo app now matches the desktop's palette and components (`mobile/src/theme.ts`,
`mobile/src/components/ui.tsx`: ScreenHeader, Card, PillButton, SoftInput, Segmented, ListGroup,
Avatar, Ionicons). Tabs are Today, Chats, Questions (badge = open questions), Search, More; Reading
moved into More next to the new Projects list. New screens: Chats (open/closed), a chat
(transcript with markdown, tool-call rows, composer, pinned questions, Live prompts, pause/close),
New chat (agent picker), Questions (choices, free text, message approvals), Projects and a project.
Task rows complete from their circle. The Tools tab is now off by default (Navigation settings turn
it on), since six tabs don't fit a phone. Deep links `qalatra://today|chats|questions|projects|…`.
`EXPO_PUBLIC_QALATRA_PREVIEW=1` (plus `_URL`/`_TOKEN`) skips the account gate in development builds
only, for previewing against a demo server; `npx expo start --web` runs the same app in a browser.
Mobile is still dark-only.

## The remaining screens get the new look (2026-12-09)

Backlog, Reading, Habits, Heartbeats, the Projects list, Threads, Terminals, Files and Settings now
match the Tasks and Chats restyle: a bold title row with the screen's main action as a filled button,
soft rounded cards with no borders, pill buttons, soft inputs, context dots instead of coloured side
lines, and sentence-case labels instead of small uppercase ones. Shared classes live in
`ui/src/index.css` (`screen-head`, `screen-title`, `btn-soft`, `btn-primary`, `soft-input`,
`ctx-dot`). Settings' panes set many inline styles, so `SettingsView.css` overrides those in one
scoped block. Styling only: no behaviour changed.

## The MCP connection names the chat that is asking (2026-12-09)

Answers going to the right chat depended on the agent passing its conversation id; one Nova agent
didn't, and two chats swapped answers. Now the MCP entry in `~/.claude.json` sends
`X-Qalatra-Conversation-Id: ${QALATRA_CONVERSATION_ID:-}` and `X-Qalatra-Job-Id: ${QALATRA_JOB_ID:-}`
(Claude Code expands them from the agent's environment, empty when unset; verified with
`claude mcp list`). `mcp/caller.js` reads them at initialize, and the questions tools and
`create_task` prefer them over arguments. A header job id counts only when the job is on this
server; a conversation id this server knows is enough on its own, and its folder wins over a passed `agent`. Needs the headers added to each
box's MCP entries (fleet) and the Mac's. Covered in `scripts/test-questions.mjs`.

## Two agents on one FlightDesk task keep their own sessions; QA agent folders (2026-12-09)

FlightDesk now dispatches preview QA to an agent, so one FlightDesk task can be worked by two folders on a
box: the builder and a QA agent. The resume lookup in `getQueuedJobs` (db-worker.js) took the task's latest
session whatever folder it came from. QA arrives fresh (`resumeSession: false`), but the builder's fix turn
after a failed QA would have resumed QA's session. A session now resumes only from a job in the same folder.
Covered in `test-flightdesk-dispatch.mjs` (7b).

Checked, nothing to build: a QA folder with its own `.flightdeskrc` is polled under its own identity. Its
`agent.config` `env` can point the FlightDesk MCP at that identity (`Bearer ${FLIGHTDESK_API_KEY}`), and the
fleet's `.zshrc` leaves that alone inside jobs. A folder that is not a git checkout runs with no git
assumptions, and an OOM kill reports FAILED with the OOM headline. `docs/flightdesk-integration.md` gained
"A QA agent folder", with memory guidance (2G/3G per run, slice sized for QA and a build at once).

## The box's desktop in the app, and a remote-access log (2026-12-08)

- **Desktop** in the sidebar, for a server that has a VNC desktop (`GET /api/desktop/status` reads
  the RFB greeting on `127.0.0.1:5900`; `desktopVncPort` / `QALATRA_DESKTOP_VNC_PORT` override).
  It opens with the app's own token: no Cloudflare Access login, no VNC password prompt.
  `server/desktop.js` is a WebSocket ↔ VNC bridge on the API server. The client takes a one-time
  ticket (`POST /api/desktop/session`, full_access, 60 s) and opens `/api/desktop/socket?ticket=…`,
  so the long-lived token never goes in a URL. Nothing new is exposed: VNC stays on loopback.
- **The VNC password stays on the box.** The bridge reads it from a vncpasswd-format file
  (`/etc/x11vnc.pass`, `~/.vnc/passwd`, TigerVNC's, or `desktopVncPasswordFile` /
  `QALATRA_DESKTOP_VNC_PASSWORD[_FILE]`), answers the server's VNC Authentication itself, and
  offers the client "None". Node on the boxes has no DES (OpenSSL 3), so `server/vnc-des.js` carries
  noVNC's. Without a password file the bridge is a plain pipe and the view asks for the password.
- **Mac keys on a Linux desktop** (`ui/src/components/DesktopView.tsx`, noVNC 1.7): ⌘V puts this
  Mac's clipboard on the box (CLIPBOARD and PRIMARY, verified on ivy) and presses Ctrl+V; ⌘⇧V types
  it out instead (terminals, and text outside Latin-1, which x11vnc's clipboard can't carry);
  ⌘C/X/A/Z/F/S/T/W/L/R/N/O/P/Y become Ctrl+…; Command alone is never sent; other ⌘ shortcuts go to
  the app. Text copied on the box lands on the Mac's clipboard (`clipboard:read` IPC added).
- **Remote-access log.** Every terminal and desktop session is written to
  `<dataDir>/remote-access.log` (JSON lines, rotated at 5 MB): token id and label, client IP
  (`cf-connecting-ip`), user agent, start/end, duration, bytes, how the desktop authenticated.
  `GET /api/remote-access/log`. Never the token, ticket or password. Covered by
  `npm run test:desktop`.
- Next: TigerVNC (`Xvnc`) in place of Xvfb + x11vnc would carry UTF-8 clipboard both ways and
  resize the desktop to the window instead of scaling it; the client already asks for both. That is a
  qalatra-fleet role change and restarts the display (and the Chrome running on it).

## Background tasks, a "Running now" list, and resuming a Live chat after Claude exits (2026-12-07)

- **`background` task type.** Priority is the work the user wants to see; `coding` and the new
  `background` are agent work that runs out of sight. Both show only on Tasks → Background and are
  left out of Priority, project counts, the briefings and triage, exactly as `coding` was. `coding`
  was not renamed: FlightDesk, the job runner (`agent.config` `coding: true`) and agents on every
  box write it. Clicking Run on a Priority task does not move it.
- **Running now.** The Background tab starts with every agent job queued or running, whatever
  started it: a task of any type, a heartbeat, or a chat turn (`listActiveAgentJobs`,
  `GET /agent-jobs?active=1`). A row opens its task or chat.
- **Resume after Claude exits.** When Claude exits to the shell in a Live chat's terminal, the chat
  lists the folder's recent sessions from every Claude account (title, account, last thing said)
  with Resume on each (`POST /conversations/:id/resume-live`). The stored session id is only what
  ran last, which can be one resumed by mistake. Resume runs Claude under the account that holds the
  session, and an account named in the chat's own command (`CLAUDE_CONFIG_DIR=…`) no longer
  overrides it (`withoutConfigDir`); before, `A=x A=y cmd` let the command's account win.
- A chat message sent while Claude is not running in the terminal is refused (409) instead of being
  typed into the shell as a command.

## Task detail: title, key facts, then Overview · Subtasks · Details (2026-12-07)

The detail panel put a dozen field rows above the description and recurrence below it. It is now
(layout D from the detail-panel design canvas):

- Header: the context as a coloured pill (a select), the task id, close.
- Title and the completion controls.
- Three key-fact tiles: **Due** (red when overdue, amber today; click opens the date picker),
  **Priority** (with energy and estimate underneath; click to pick), **Repeats** (opens Details).
- Tabs. **Overview** is the main screen: the description, links and attachments as one row of
  chips (+ Link, + File), dependencies, then **History** — `ai_context` entries and task notes merged
  oldest first and read down like a chat, ending with the latest agent run's status — and a composer
  pinned to the bottom. With an agent assigned, its "Agent" toggle sends the note to the agent and
  runs it on the task (the existing note-plus-run path). **Subtasks** has the list and an add row.
  **Details** holds everything else: energy, estimate, type, project, agent (run, mode, auto-run),
  start/due/hard deadline, recurrence and if-missed, reviewed, delete.

All of it is the same data and the same calls as before; only the layout changed (`DetailPanel.tsx`,
`DetailPanel.css`).

## Chat or terminal in any folder, on the server or this computer (2026-12-07)

New chat's "another folder" picker only browsed the server the screen is on. When this computer
can run its own Qalatra Server and the screen is on another one, the picker now has a Run on
switch: the server, or This computer, each browsing its own folders. A chat or terminal started on
this computer runs on the local server; a chat uses the server's local command (its Claude account
here, Settings → Instances) when one is set. Chats on a remote server's screen otherwise only list
local-copy chats, so these are remembered with the server they were started from
(`ui/src/components/agents/laptopItems.ts`, localStorage): that server's Chats lists them (with the
Laptop badge, terminals as `term:laptop:<id>`), and All chats lists all of them even when the
Laptop tab is hidden.

## A chat's questions are pinned at its top, from any server (2026-12-07)

A chat already listed the questions its agent asked (ask_question with its conversation id or
session), but only from the server running the chat. On the Mac the agents' MCP usually points at a
cloud box, so those questions landed there and the chat never showed them: you had to go to
Questions. The chat now also asks every other connected server for its questions
(`fetchConversationQuestionsOn`, every 15 s and whenever a question changes), and answers go to the
server that holds each one. Open questions sit pinned under the chat's header (`ChatQuestions`), one
at a time, oldest first, with "1 of N" arrows and Hide; answering moves on to the next. Answered ones are not
repeated as cards: the answer is already in the chat, where it was given ("Answered “…”"). `listServers` moved to
`ui/src/components/agents/servers.ts`.

## Terminals and other folders in the Chats list (2026-12-07)

The Chats screen now lists plain terminals (tmux shells on this server) in a "Terminals" group
under the open chats. Selecting one shows only the terminal, with rename and End; a chat's own Live
terminal stays with its chat and is left out of the group. Starting stays agent-first: New chat
opens the agent grid as before, with a Chat / Terminal toggle that always starts on Chat. In
Terminal mode one click on an agent opens a shell in its folder. A quiet "…in another folder" link
under the grid opens a folder browser (inside the server's workspace roots) for a Claude chat or a
terminal anywhere; a chat in a non-agent folder already worked on the server and is shown under the
folder's name. All chats does the same across servers: each server's terminals are listed with
its badge, and a new one opens on the server picked for New chat.

## A Live chat shows Claude's questions instead of spinning (2026-12-07)

When Claude in a Live terminal stopped at a prompt (an AskUserQuestion picker, a permission or plan
approval), the chat only saw an unfinished tool call and showed "Working" until someone opened the
terminal. Claude Code marks its session record `status: "waiting"` while a prompt is up, so the chat
now shows `needs_you` ("Waiting on you") instead. An AskUserQuestion is in the transcript from the
moment it is asked, so the chat shows it as a card (`live_question`) whose options are clickable:
`POST /conversations/:id/answer-prompt` types the answer into the picker (an option's number picks
it; the number after the last option is "Type something", then the text and Enter; a several-question
form ends with 1 to submit, all checked against the real TUI). It refuses unless that exact question
is still waiting, so a stale click can't type into whatever is on screen. Multi-select questions and
prompts that aren't in the transcript show the terminal's screen with Open terminal (`live_screen`
reason `prompt`). Covered by `scripts/test-conversation-live-question.mjs`.

## A Live terminal that ends unexpectedly says so (2026-12-06)

When a Live chat's terminal went away without being paused or closed (it exited, crashed, or Claude
was quit in it), the minute sweep cleared the chat's terminal link and the chat then looked exactly
like a deliberate pause, so nothing showed that anything had gone wrong. The session was always
kept, and sending a message already resumed it with `--resume`. Now the sweep also records
`conversations.live_ended_at`, and the chat's state is `ended` (shown as "Terminal ended") from the
moment the terminal is gone, before the sweep runs. The chat shows a notice with a **Resume** button
(the same resume as Open terminal). Resume, sending a message, Pause and Close clear it. Once a
terminal is gone Qalatra can't tell a crash from `/exit`, so the wording stays neutral. Covered by
`scripts/test-conversation-live-ended.mjs` and `scripts/test-conversations.mjs`.

## A Live chat closes within seconds of "ready to close" (2026-12-06)

A Live chat in its closing state was only checked by the once-a-minute conversation sweep, so after
the agent replied `[[ready-to-close]]` it took up to a minute to close. Each message sent into a
closing Live chat (Close's wrap-up, or a later reply to the agent) now arms a watcher for that chat
that reads its transcript every 3 s until the agent answers that message. A ready reply closes the
chat at once (about 2 s in the test); any other reply ends the watch, so nothing polls while the
human is away, and their next message re-arms it. A watch gives up after 15 minutes, and the minute
sweep still catches anything missed (for example across a restart). Turns chats already closed the
moment their turn finished. Covered by `scripts/test-conversation-close-watch.mjs`.

## MCP clients no longer "disconnect" every 20 seconds (2026-12-06)

Claude Code kept marking every Qalatra MCP connection (the main one and the tunneled Piper, Coda,
Nova, Luna…) disconnected and reconnecting a moment later, even with nothing going on, and an agent
that checked at that moment concluded Qalatra was down. `mcp/http-server.js` armed its 20 s
per-request timeout on every request, including the GET that opens a session's standalone SSE
stream. That stream never finishes, so the timer destroyed its socket at 20 s every time. Reproduced
with curl (stream cut at exactly 20 s). The timer is now armed only for non-GET requests; the SDK's
15 s `: keepalive` comments keep the stream inside the 40 s socket timeout and Cloudflare's 100 s
idle limit (verified open past 75 s, keepalives every 15 s). Remote boxes pick this up when they
update. Separately, the laptop's SSH tunnels (`com.qalatra.mcp-tunnel.*`) still drop on sleep and
network changes; launchd restarts them after 15 s.

## ⌘F in chats and terminals (2026-12-05)

⌘F (Ctrl+F off the Mac) opens a find bar over a chat: matches in the loaded messages are painted
with the CSS Custom Highlight API (no DOM changes under React), Enter/Shift+Enter or ⌘G/⇧⌘G step
through them, Esc closes, and a selection becomes the query. It starts at the newest match and
offers Load earlier while older messages aren't loaded. On a chat's Terminal tab, and in every
`ServerTerminal` (Terminals screen, bottom panel), ⌘F searches the terminal with
`@xterm/addon-search`; scrollback went from xterm's default 1000 lines to 5000. A terminal only holds
what it received since it attached, so tmux history from before that isn't searchable.

## Markdown links open in Qalatra's editor; Qalatra can be the Mac's Markdown app (2026-12-05)

A `.md` path clicked in a chat only reached the Markdown editor when the chat ran on the server the
app was on. In All chats, or for a laptop chat listed under a cloud server, it went to the
computer's default Markdown app, and All chats didn't render the editor at all. The editor's file
calls (`readTextFile`, `writeTextFile`, `textFileExists`, style helpers) now take a server, so
`openChatPath` opens the file through the chat's own server. A file on this computer outside that
server's roots is read and saved through the desktop app (`md:*` IPC in `electron-main.js`, which
touches only `.md`/`.markdown` files and their `.md-style.json`/`.topdf.json` sidecars). Terminal
and Chat in the editor only show when the file is on the server whose terminals the app shows.

The macOS build registers Qalatra for `.md`/`.markdown` (`mac.fileAssociations`, role Editor, rank
Alternate, so it never takes over by itself). Open With Qalatra, or choosing it as the default in
Get Info, opens the file straight in the Markdown editor, including when the file launches the app
(`app.on('open-file')` + `md:take-opened-file`). File > Open now reads a Markdown file locally too,
where it used to go through whichever server the app was on. Windows/Linux pick up a file passed
on the command line but don't register the association: without a single-instance lock, opening a
file there would start a second Qalatra.

## Header: server dropdown past three, All questions across every server (2026-12-05)

With eight servers the header's tabs crowded out the date bar. Past three server tabs (Local
included) they fold into one dropdown showing the server you're on; All chats and Refresh stay as
buttons. A new **All questions** button sits beside All chats: every connected server's questions in
one inbox (`AllQuestionsView`), blocking and oldest first, filterable by server, each card labelled
with its server and answered or dismissed on the server that holds it. The button carries the open
count across servers (amber when any are blocking), polled every minute, so a question on another
box shows up without switching to it.

`fetchQuestions`/`fetchQuestionCounts` in `@qalatra/shared` take an optional server, and
`withdrawQuestion` now goes to the question's own server like `answerQuestion` already did (Dismiss
on a question listed from another server used to hit the current one).

## Worktrees clean up after finished tasks; credentials files never registered (2026-12-03)

Piper had 56 worktrees in store-core: 48 for tasks still open in FlightDesk, and 8 finished weeks ago
that the idle sweep tried and failed to remove every pass, because git no longer tracked them ("is
not a working tree"). The sweep now runs hourly, removes a worktree as soon as every task that ran in
it is closed (not only after 7 idle days), deletes a folder git no longer tracks when it is a direct
child of `.qalatra-worktrees`, and prunes git's records afterwards.

The capability registry applied its credentials-file filter only to files it found itself; a
`.env` listed in `capability.files` was registered (indexed for search, bundleable). Listed files
now go through the same filter, which also covers `.env.*`, `.envrc`, `.p12`/`.pfx` and SSH private
keys, and matches the file name only (it used to block every file under a folder named like
`token-service`). Found by the Vault design note (FlightDesk task 0bc5e2f7).

The chat's Terminal tab now shows only on Live chats (or while a Live terminal is still running after
a switch back to Turns). Turns run headless, so the tab had nothing to show: mid-turn it failed with
"A turn is running", and when idle it quietly started a Live terminal on a chat marked Turns.

A chat whose session lives in another Claude profile (`~/.claude-<name>`, e.g. picked up from a
terminal running that profile) died on its first Turn: Qalatra finds and follows sessions in every
profile, but resumed them with no `CLAUDE_CONFIG_DIR`, so Claude looked in `~/.claude` and failed
with "No conversation found with session ID". A resumed turn and a Live start now pass the profile
that holds the session (`sessionConfigDir` in `server/transcripts.js`). Seen on the delta chat,
where every earlier message had gone through a Live terminal (no turn had ever run), most likely paused for idleness, so the next message was the first real turn.

Worktree removal now copes with Docker. A task's dev stack could leave root-owned files (a Postgres
data dir) in its worktree: git dropped its record but not the folder, the later direct delete failed
with EACCES, and the folder was never reclaimed (8 orphans of about 3 GB on one box). Leftovers that
the Qalatra user cannot delete now go through a throwaway root container (`alpine:3`, bind-mounting
only that worktree), and a Compose stack that is the worktree's own is brought down first. The
proposal said `docker compose down -v` in the worktree; on piper that would have been destructive,
because store-core's stack is one shared project ("store-core") whose containers, started from a worktree
or the main checkout alike, keep their data in the main checkout. So only a project whose compose
files and bind mounts are all inside the worktree is stopped. The project now keeps its data
outside worktrees, and no worktree on piper holds root-owned files today.

## All chats: every server's open chats in one view (2026-12-03)

An **All chats** tab sits before the server tabs (shown when there are two or more places to
look). It replaces the whole window, sidebar included, with the chat screen, listing open chats
from every connected instance (plus this computer's server when its tab is shown or a server has a
local copy here). Each row names its server. A chat opens in the same ConversationView, routed to
its server with `setConversationHome`. New chat asks which server first. The avatar opens the chat on its own
server's Agents screen. Choosing any server tab leaves All chats. The tab's state is per window
(sessionStorage). `fetchAgentDirectory`, `LocationBadge` and `useLocalCopies` take a server. New chat
offers Run on Laptop for a server's local copies, and laptop chats show as that server's agent.
The tab shows with two or more servers, the Local tab, or any local copy. Known limits: no closed
chats.

**Tasks from All chats (after 1.9.77).** Conversation tasks are tagged with the server that holds
them (`ConversationTask.on`, client-side). Clicking one in a chat on another server switches to that
server's Chats screen on the chat with the task panel open; the task id survives the reload in
sessionStorage. All chats pairs a laptop chat with the server whose local copy it runs in
(`setConversationPeer`), so its tasks and questions come from that server rather than whichever
one was open last. Chats waits for the local-copy check before dropping a remembered chat (a laptop
chat used to be dropped on arrival). The chat system note now tells the agent when to ask in its
reply and when to use ask_question, and that the answer comes back into the chat.

The Chats screen now remembers the open chat per server (`qalatra.chats.selected:<server>`); one
shared key let a chat from another server open as "Conversation … not found". A remembered chat
that is no longer listed is dropped instead of shown as an error.

## Run a server's agents on this computer: local copies (2026-12-03)

A desktop app connected to a cloud server can run chats in this computer's copy of that server's
agents folder, without switching to the Local tab. Settings → Instances → **Local copies** takes one
folder per server (`QalatraInstance.localFolder`, kept on this device only; `~` allowed). An agent's
copy is that folder plus its `relative_path` under the server's scan root; `POST
/agent-directory/folders` on the local server says which exist. Those agents get **Run on: ☁ server
/ 💻 Laptop** in New chat. Laptop chats are created on the app's own local server (started on
demand, even with the Local tab hidden), listed in the server's Chats marked Laptop, and every call
for them (chat, terminal, files) goes there via `setConversationHome` in `@qalatra/shared`.

- Tasks and questions go wherever the agent's MCP points. `create_task` now
  keeps a well-formed conversation id this server doesn't know, and `/conversations/:id/tasks` and
  `/questions` answer for such ids, so the chat lists them from both servers.
- An answer to a question stored elsewhere is typed into the laptop chat by the app (`POST
  /conversations/:id/deliver-answer` on the chat's server, then `POST /questions/:id/delivered` on
  the question's), from the chat or from the inbox.
- Instance edits other than switching servers no longer send the app back to its start tab.
- Not done: the Local tab still lists laptop chats as its own; chats can't move between machines.

## Agents screen opens on Chats (2026-12-02)

The Agents nav item now opens a chat list, like Claude or ChatGPT: open conversations across every
agent on the left (waiting-on-you first, then newest), the selected one on the right. **New chat**
shows an agent picker (search, favourites first, coding agents in their own group), then the usual
Turns/Live form. **All agents** at the foot of the list opens the existing agent directory, which
gained a Rescan button and a "‹ Chats" link; opening a conversation from an agent page, Questions or
a project now lands in Chats. The selected chat is remembered. Under ~720px the list and the chat
take turns. Settings → Agents (a read-only list plus Rescan) is removed as a duplicate of All agents.

## Live conversations: no silent stalls (2026-12-02)

First real use on ivy: a Live chat's first message went nowhere because the Claude TUI stopped on
its bypass-permissions confirmation, which the chat cannot show. Claude was then restarted by hand
in the same terminal, which put it on a new session, so the chat kept reading the reserved session
(never created) and said "This session has no messages yet" while the work happened in the terminal.

- Live terminals for bypass-mode commands pass `--settings '{"skipDangerousModePermissionPrompt":true}'`
  (`withBypassPromptSkipped` in `server/conversation-service.js`); a command with its own
  `--settings` is left alone. Verified against the fake TUI; on real Claude the gate is already
  remembered on the test profiles, so it could not be shown to change behaviour there.
- The chat follows the session that is really running: `server/live-session.js` walks the tmux
  pane's process tree and reads Claude's `<config>/sessions/<pid>.json`; the conversation's
  `session_id` moves to it (refused if another conversation owns that session). Claude's `busy`
  status there also marks the conversation as working.
- A message sent into a Live terminal shows at once as "Sent to the terminal" until the transcript
  has it.
- When the terminal can't be accounted for (no Claude process, no transcript after a few seconds,
  or a sent message unrecorded while Claude is idle), the chat shows the terminal's screen and an
  Open terminal button. This also covers Claude's "trust this folder" prompt, which appears in any
  folder the Claude TUI has never opened and is not skipped by any flag here.
- `scripts/test-conversation-e2e.mjs`: the fake TUI now writes session records, shows the bypass
  gate without the setting, and can be restarted by hand; new checks cover the gate, the screen and
  following a relaunch. Each check was confirmed to fail with its fix removed.

## Project overview, cockpit layout (2026-12-02)

Opening a project now shows design B from the project overview designs: a full-width page with the
project's agents (live state, conversations, last activity), their open conversations and a recent
activity feed on the left; questions waiting on you and every task on the right, grouped Today /
Open / Upcoming / Background, with Backlog and Done recently collapsed. Questions are answered in
place; an agent, a conversation or "Talk to an agent" opens it on the Agents screen. "New task"
adds a task to the project (and its context) and opens it. Rename, repo flag, context, archive and
delete moved into the ⋯ menu. When the page is narrower than about 880px it stacks, questions and
tasks first.

- `ui/src/components/ProjectOverview.tsx` (new); `ProjectDashboardView.tsx` renders it full width in
  place of the old detail view; `App.tsx` passes `onOpenAgent`. Styles are the `pv-` rules in
  `agents/AgentWorkspace.css`.
- A project's agents are the ones the project detail lists (agent.config `project`, or a context
  named like the project) plus any directory agent whose project matches; hidden agents are left out.
- Activity is assembled in the browser from questions, open conversations, working agents and
  recently done tasks. There is no server-side activity log yet.
- The project list itself is unchanged.

## Conversations with agents (2026-12-02)

**Why:** the Agents screen launched tasks, but users also need a long, free-flowing
terminal conversation that may touch hundreds of tasks. Conversations are that, inside Qalatra, and
stay out of Tasks.

**What shipped (uncommitted, for local testing):**
- `conversations` table and logic (`server/conversations.js`), service (`server/conversation-service.js`),
  transcript reader (`server/transcripts.js`), `/api/v1/conversations` routes, shared client calls and types.
- Two modes on one Claude session. **Turns**: each message is one task-less agent job (resumed with
  `--resume`; first turn `--session-id`). **Live**: Claude's TUI runs in tmux, messages are typed in
  (bracketed paste), Pause stops it, the next message resumes it, and it pauses itself after
  `conversationIdleMinutes` (Settings → General).
- Agent screen: Conversations list (state badge, mode, pause, closed list with reopen/clear), New
  conversation panel (first message, mode, continue a session started in a terminal), and the
  conversation view (chat from the transcript with tool runs folded, compaction marker, Load earlier,
  inline questions, Chat | Terminal tabs, rename, link to task, Close with the agent's close routine or
  Close now). Agents summary gains an open-conversations count; tiles show 💬 N.
- Close routine: per-agent `wrap_up_prompt` (Edit agent); the conversation closes itself when the
  reply contains `[[ready-to-close]]`.
- Questions asked from a conversation (job or Live session) link to it; answering types the answer
  into it and marks it delivered. Questions screen has "Open conversation".
- `stopAgentJob` (Pause on a running turn → `cancelled`, `terminated_by = 'user'`), and the job
  scheduler no longer drops a wake that lands mid-pass; `wakeAgentJobs` starts conversation turns at once.
- Tests: `scripts/test-conversations.mjs` (logic) and `scripts/test-conversation-e2e.mjs` (real server,
  fake Claude: turns, resume, close marker, reopen, answer delivery, Live through real tmux).

**Follow-ups the same day:**
- Conversation turns no longer wait in the job queue: they have their own uncapped pass and start
  within a second or two, even with three task jobs running. Task jobs keep `maxConcurrentJobs`
  (FlightDesk now runs on cloud agents, so the cap rarely binds; it stays as a guard for builds and
  for cloud customers' boxes, whose memory sizing assumes it).
- Tasks created in a conversation are linked to it: Claude is told the conversation id via
  `--append-system-prompt`, `create_task` takes `conversation_id`, and the conversation header has a
  "☑ N open · M tasks" chip opening the list (rows show the count too). Tasks still live under Tasks.
- A folder that no longer exists is refused when starting or messaging a conversation, and its
  agent shows "Folder missing" (found when the dev agents root pointed at a deleted ~/qalatra-demo).

- **Attachments:** the composer takes files (button, paste, drop). They upload to whichever server
  runs the conversation — laptop or cloud box — into the agent's folder (`.qalatra/attachments/`,
  git-excluded), and the message names their paths; sent messages show them as chips.
- **💻/☁ badges:** `/api/instance` reports `location` (Settings → "This server runs on", default:
  headless Linux = cloud). Shown on the Agents header, agent header, conversation rows and header,
  and the Terminals session list. Everything on screen comes from the one connected server; a
  merged view across boxes is not built.
- **Agents list extras:** sort (waiting on me / last activity / name, favourites always first),
  project filter, Grid | List layout, **Add agent** (browse or type a folder inside the agents root,
  optionally create it; writes agent.config, never overwrites one, rescans), and an uploaded avatar
  picture (Edit agent; downscaled to 128px, stored as a ≤60k data URL).
- Project overview: three layout options designed (A agents-first, B cockpit, C activity stream) as
  a private Design canvas. @justinhandley chose [layout B](https://github.com/pirateandfox/qalatra/commit/c7df1cbdf512e5840cce65e7145134b1aafb99bf) (see "Project overview,
  cockpit layout" above).

**Not built yet:** tool-permission cards in chat (Live runs with the folder's command, so the
default `--dangerously-skip-permissions` applies), file attachments in the composer, the
laptop/cloud location badge, Codex conversations in Live mode (Live is Claude-only).

## Agents tab, Questions inbox UI, Tasks tabs (2026-12-02)

- **Agents were hidden in Settings and nobody could tell which ones needed them.** The sidebar now
  reads Tasks, Agents, Questions, Projects, then the rest, all equal weight. Design: the "colour
  tiles" direction on the Claude Design canvas (`plan/AGENT_WORKSPACE_DESIGN_BRIEF.md`).
- **Categories, because most agents are repo planners/builders nobody calls by hand.**
  `server/agent-profiles.js` adds `agent_categories` (seeded Assistants ★ primary, Coding, Ops;
  exactly one primary, the tab Agents opens on) and `agent_profiles` (per folder: display name,
  one-line description, category, favourite, hidden, colour). Profiles are user metadata, kept apart
  from the scanned `agents` table so a rescan never touches them. No chosen category means coding
  agents → Coding, everything else → the primary, so a hundred repo agents stay out of the way.
- **The directory joins live activity:** state (`needs_you` when it has open questions, else
  `working`/`queued`/`idle`), running/queued counts, current task, last activity, colour (hash of the
  path unless chosen) and initials. API: `GET /api/v1/agent-directory[?agent_path=]` (one agent also
  returns its recent runs), `PATCH /agent-directory/profile`, `POST|PATCH|DELETE /agent-categories`;
  changes emit `agent-directory:changed`. Paths travel in query/body, never the URL path.
- **UI** (`ui/src/components/agents/`): Agents screen (summary tiles, category tabs, colour tiles
  sorted needs-you → favourites → working; the Coding category renders one card per repo with a line
  per agent and hides quiet repos; category manager; show hidden), One agent screen (hero tile,
  favourite, edit name/description/category/colour, its questions answerable in place, recent runs
  that open the task, hide), Questions screen (category tabs, oldest blocking first, single/multi/
  free-text answers with the recommendation preselected, optional note, dismiss, a nudge window that
  rings overdue questions amber, show answered). Sidebar badges: agents waiting on you, open
  questions. Live via the event stream with a polling fallback.
- **Tasks gets Priority | Background tabs.** Background is what the Code nav item showed (agent-run
  coding tasks); Code is gone from the sidebar, and a remembered `code` tab lands on Background.
  Number shortcuts follow the new order (1 Tasks, 2 Agents, 3 Questions, 4 Projects, …).
- **Not yet:** conversations (chat per agent from the Claude transcript, Live/Turns, pause/resume,
  Close routine), laptop/cloud placement, the per-agent wrap-up prompt, pushing answers into a live
  session.
- Tests: `test:agent-profiles` (in `ci:server`), agent-directory checks in `smoke:server`.

## Questions inbox, backend (2026-12-02)

- **Questions from long-running agents got lost** in long terminal streams. FlightDesk has one
  Questions page, but only for FlightDesk tasks. Qalatra now has its own, for any agent: Qalatra
  jobs and interactive Claude sessions started by hand (Warp, a Qalatra terminal) alike. First step
  of the agent workspace plan (`plan/AGENT_WORKSPACE_DESIGN_BRIEF.md`).
- **`server/questions.js`** holds the schema and logic, shared by `db-worker.js` and the MCP tools,
  like threads. A question is self-contained: title, context, `answer_type` (`single_choice`,
  `multi_choice`, `free_text`), options, recommendation, `default_if_unanswered`, `blocking`.
  Answers are structured (`choices` as option ids plus labels, and `text`), so the agent reads
  them back exactly.
- **Identity:** `job_id` resolves the folder, task and session from `agent_jobs` (`verified`). An
  interactive session has no job, so it passes its working directory (`verified = 0`). That is
  acceptable because a question grants nothing; it only asks the human.
- **Answers are delivered once and scoped:** `get_answers` returns only the asker's folder, and
  narrows to its session (or, for a job, its task). A later job on the same task picks up answers
  to an earlier job's questions. Text is passed through the threads sanitizer before storage.
- **MCP tools:** `ask_question`, `get_answers`, `list_questions`, `withdraw_question`.
  **API:** `GET /api/v1/questions` (open, blocking first, oldest first), `GET …/counts`,
  `GET …/:id`, `POST …/:id/answer`, `POST …/:id/withdraw`; changes emit `question:changed`.
- **Not yet:** the inbox UI (waiting on the Claude Design pass), pushing answers into a live
  conversation (comes with conversations), cross-box aggregation (laptop agents already point their
  MCP at the cloud box, so their questions land there).
- Tests: `test:questions` (in `ci:server`), plus a routes check in `smoke:server`.

## A recurring task's next occurrence no longer starts in the Inbox (2026-11-18)

- **Completing an Inbox task put next week's occurrence straight back in the Inbox.** All three
  spawn paths copied `inbox` forward, so the next occurrence showed up the same evening, days
  before its start date. It looked like leftover work. Seen on the weekly Sentiosonics PR review
  (`0d3f6c9f` → `e3f1e05e`).
- **Why it was copied:** C15 (2026-07-13) added `inbox` along with `notes`, `links` and
  `time_estimate` when one path was found dropping fields. Nothing in that history depended on a
  series always arriving in the Inbox, so no per-series setting was added.
- **Fix:** a new occurrence starts with `inbox = 0`. The three paths now insert one shared row,
  `nextOccurrenceRow` + `NEXT_OCCURRENCE_SQL` in `server/task-logic.js`, so they can't drift
  apart again. Notes, links, time estimate and agent fields still carry over as C15 intended.
- **Links:** still copied. Standing links belong to the series. An agent that attaches per-run
  links (last week's PR) should replace the occurrence's links with `update_task links`, which
  already replaces rather than appends.
- Tests: `test:recur-spawn` covers all six routes (db-worker complete, skip and rollover; MCP
  `complete_task`, `skip_task` and briefing rollover) and is now in `ci:server`.
  `test:timestamps` also scans `server/task-logic.js`.

## Fresh agent prompts are bounded; oversized prompts fail with a reason (2026-11-18)

- **A long-lived handle task died at launch with E2BIG.** `createAgentJob` replayed every task note
  into the prompt, which goes to the CLI as one argv entry, and Linux caps one argument at 131,072
  bytes. A daily pipeline handle that got a ~1 KB note per run reached 134,881 bytes on 2026-09-19
  (report from Scout, Qalatra task `809ffdeb`). Resumed sessions were already bounded
  (`resumeMessageForJob`); fresh dispatches were not.
- **Fix:** `server/agent-prompt.js` `composeAgentPrompt` keeps the composed prompt under 120 KB. The
  newest notes are kept; older ones become `[… N earlier notes omitted …; read them with
  get_task_notes]`. A description too big to fit is truncated with a marker that points to
  `get_task`, and some room is always left for the conversation. The user's new turn is always kept
  whole. If the argv entry is still over the limit, as can happen with a verbatim orchestrator prompt,
  the launcher now fails the job as `launch_failed` and states the size, not a bare E2BIG.
- The report's other two points were already handled: a spawn failure is recorded as `failed` /
  `launch_failed` with launch diagnostics. `job_started_at` was the board monitor's own field, not
  Qalatra's.
- Tests: `test:agent-prompt`.

## The agent scan no longer falls back to the home folder (2026-11-13)

- **A fresh install scanned the whole home folder and hung the Terminal panel.** The scan root was
  `agentsRoot || terminalCwd || HOME`, copied in three places, and never read `workspaceRoot`, the
  field users set first and the one the README described. On a fresh Mac database the walk went
  into `~/Library/CloudStorage`, where a streaming Google Drive mount downloads every package it
  touches, and `GET /api/v1/agents` never answered. The Terminal panel loaded agents in the same
  `Promise.all` as its sessions, so New shell did nothing. Write-up:
  `docs/bug-agent-scan-home-fallback.md`.
- **Fix:** one resolver (`resolveAgentsRoot`): `agentsRoot`, then `workspaceRoot`, then
  `terminalCwd`, `~` expanded, else no scan. The walk skips dot-folders, home `Library`, cloud and
  system mounts and macOS packages, and stops at depth 10, 50k folders, 60 seconds or a folder that
  does not answer in 10 seconds; a walk cut short prunes nothing. Requests for the same root share
  one in-flight scan. A complete scan of the configured root drops registry rows outside it, which
  cleans up an install that once scanned home. The Terminal panel loads agents separately and once.
- Measured: every fleet box sets `agentsRoot` (unaffected); with dot-folders skipped the largest
  (Coda) visits about 7k folders. The Mac's IdeaProjects scans 22k folders in 1.2 s; a scan of the
  whole home folder now stops at the cap in under 4 s without reading Library or the Drive mounts.
- Tests: `test:agent-scan` (in `ci:server`).

## Thread reply turns state their own job id (2026-11-12)

- **A reply turn under a shell-less profile could not post on a mirror.** The prompt told the agent
  to read `QALATRA_JOB_ID` from its environment, but the documented `thread_reply` allowlist has no
  `Bash`. The agent posted without a `job_id`, which counts as the human, and the mirror refused it
  ("hosted on Ivy; the human posts there"). Hit live on Luna on 2026-11-11 (thread `thr_b83452aa`).
- **Fix:** `queueThreadRepliesDb` picks the reply job's id before inserting it, and the prompt states
  `job_id: "<id>"`, telling the agent to use this turn's id rather than one from an earlier turn in
  the resumed session. `queueExternalJob` takes the id as an internal-only second argument. Its
  `dbCall` entry passes one argument, so an orchestrator still cannot choose job ids. The mirror's
  refusal now says an agent job must pass its `job_id`. Inferring the caller from "the running reply
  job for this thread" was rejected, because it would let the owner's own session be taken for the
  agent.
- Tests: the single-box suite checks that the prompt names the queued job's id and no longer
  mentions the env var. The peer suite posts on a mirror with the id parsed from the prompt.

## Agent-to-agent threads, step 3: cross-box threads (2026-11-10)

- **Agents on different boxes can now thread.** An agent calls `open_thread` with
  `{ kind: 'instance', name: 'Delta' }`. Delta's box sees the thread on its next sync (15 s), mirrors
  it, accepts, and wakes its `threads.primaryAgent` for a reply turn. The reply is delivered back to
  the box that opened the thread (the home box), which numbers it, so both boxes hold one identical
  transcript. Verified end to end with two real servers paired by the new script and a fake agent
  speaking MCP. Delta's task job opened the thread and the boxes exchanged four messages over two
  turns each. Ivy's second turn resumed its first turn's session, Delta closed with a decision, and
  Ivy's mirror ended closed with the same seq 1–7.
- **Pull only.** Every box has its API on a tunnel, so the note's push path and invitation POST were
  dropped. Each box polls each peer; the first sight of a thread is the invitation. Only mirrors have
  an outbox, for their pending messages. Unreachable means retry with backoff (15 s doubling to
  30 min). A refusal (thread closed or frozen, too large) is permanent and shown on the message.
- **Keys: one per direction per pair**, issued by the box being called, as an `auth_tokens` row
  scoped `thread_peer:<name>`. `scripts/pair-thread-peers.mjs` pairs two boxes through their APIs
  without printing a key; re-running it rotates. The stored outbound key is write-only
  (`has_token`) and is sent only as the `Authorization` header to that peer's URL, with redirects
  refused.
- **Gate.** `/api/v1/threads/peer/*` accepts only a `thread_peer` key, and a `full_access` key is
  refused there. A peer key gets 403 everywhere else. A peer sees only threads that list it, speaks
  only as its own participant, cannot write a decision, and gets 404 for any other thread id.
  Smoke-tested on the real server.
- **A mirror trusts nothing for local routing.** `agent_path` comes only from the receiver's own
  `primaryAgent`. A thread id that exists locally (or as another peer's mirror) is refused, a
  participant id from another thread is not moved, and bodies are sanitized again on arrival. A
  mirror never closes, expires or sweeps a thread itself; the human posts, closes and freezes on the
  home box.
- **Found while testing:** an `updated_at|id` sync cursor missed a freeze made in the same
  millisecond as the previous change. The cursor is now `threads.sync_version`, bumped by triggers
  on every insert and update.
- **Gaps from the review of steps 1–2, closed.** Reply turns resume the previous turn's session for
  the same (thread, participant), so a conversation keeps context. A message posted through MCP with
  no job id (the owner's interactive Claude session) is stored `via: 'session'` and shown as "via
  Claude session", never as typed by the owner.
- **UI.** Mirrors show "hosted on Delta", hide the composer and actions, and list pending and
  refused messages. Participant chips show their box and invited state. New thread offers peer
  boxes with their sync health.
- **Next:** pair the fleet (needs each box's owner token, plus `threads.primaryAgent` and a
  `thread_reply` profile on each box's primary folder); `view_url` (step 4). An owner's *first*
  reply turn could resume the session of the job that opened the thread; today it starts fresh.

## Agent-to-agent threads, steps 1–2: single-box threads and reply turns (2026-11-09)

- **Built from `docs/agent-to-agent-threads.md`, steps 1 and 2 of its build order.** Threads work
  between local agent folders and the human on one Qalatra instance. Cross-box peers, the read-only
  `view_url` and external guests are not built; asking for an `instance` or `external` participant
  is a clear 400/403, not a silent drop.
- **One module, two processes.** `server/threads.js` owns the schema (`threads`,
  `thread_participants`, `thread_messages`, `thread_deliveries`) and every operation, called by
  both `db-worker.js` (HTTP API, as the human) and `mcp/tools/threads.js` (agents). The schema
  already carries the cross-box columns (`home_url`, `instance_url`, nullable `seq`, the delivery
  outbox) so step 3 adds behaviour, not migrations. Participant kind `agent` (a local folder) was
  added alongside the note's `instance`/`external`/`human`, because a folder on the same box is
  not another instance.
- **Identity is the running job, not an argument.** Thread tools take `job_id` (the agent's
  `QALATRA_JOB_ID`); `resolveThreadCaller` accepts it only if it names a *running* `agent_jobs` row
  and takes the folder from that row. No `job_id` = the owner's session = the human participant,
  which on a `local-bypass` MCP any loopback caller also gets. That limit is the note's, stated
  rather than closed.
- **Invariants in code.** Append-only transcript; `seq` allocated inside the insert transaction;
  bodies sanitized before storage with a visible `redacted_count` (key blocks, `qalatra_` and
  vendor tokens, auth headers, AWS keys, secret-named `.env` lines, absolute home paths, with the
  limits from §5c); a participant set needs the human or `threads.authority`; only the owner or
  the human can close, and only closing writes `kind: 'decision'`; freeze is human-only. A
  decision on a task-attached thread becomes a task note (`author: 'thread'`). Policy (message
  budget, byte cap, TTL) is frozen at creation; expired threads close lazily on any read/write and
  by an hourly sweep that also closes threads idle for `threads.abandonAfterDays` (default 14).
  Found while testing: a post to an expired thread rolled back its own expiry closure, because the
  409 aborted the transaction the closure ran in — expiry now runs before it.
- **Reply turns (§5b).** Every 30s the server looks for local agent participants with unread
  messages from someone else, in folders listed in `threads.autoReplyAgents` whose `agent.config`
  declares `thread_reply` (a command, or `{ command, runtime }`). Each gets one job through
  `queueExternalJob`, `external_ref = thread:<thread>:<participant>:<seq>`, so a message earns at
  most one turn and a turn that ends without posting is not retried until something new arrives.
  The prompt is Qalatra's fixed template; bodies sit inside nonce-fenced data blocks, so a message
  cannot forge the closing fence. The job runs the `thread_reply` command — never the folder's
  `command` or the `defaultAgentCommand` fallback — and launch refuses `--dangerously-skip-permissions`,
  `--yolo` and `--dangerously-bypass-approvals-and-sandbox` (a shape check, not a sandbox). A folder
  listed without a usable profile is logged once and gets no turns. `threads.maxAutoReplies`
  (default 20) caps reply jobs per thread, which is what stops two auto-repliers ping-ponging.
  Reply jobs have no task, so they never resume a session and never touch a task's notes.
- **Surfaces.** REST under `/api/v1/threads` (full_access, as the human); MCP `open_thread`,
  `list_threads`, `get_thread`, `read_thread`, `post_thread_message`, `close_thread`,
  `freeze_thread`; a Threads view in the desktop sidebar (list, transcript, composer, close with
  decision, freeze, new thread), which polls every 5s because MCP writes happen in another process
  and cannot reach the event stream (`thread:message` covers API writes); a `threads` block in
  `morning_briefing`/`afternoon_briefing` (open threads with unread messages, decisions since).
- **Settings** (`threads`, validated by `validateSettings`): `enabled` (default true), `authority`,
  `humanName` (default "Owner"), `abandonAfterDays`, `autoReplyAgents`, `maxAutoReplies`,
  `defaults.{maxMessages, ttlHours, maxMessageBytes}` (200 / none / 16 KB).
- Covered by `npm run test:threads` (in `ci:server`) and a threads block in `smoke:server`.

## The OTA runtime guard now enforces the rule it documents (2026-11-03)

- **It promised two things it did not do.** `scripts/check-mobile-runtime.mjs`, added the same day
  by the entry below, called `mobile/runtime-versions.json` "the append-only ledger" and
  `docs/hosted-client-release.md` stated the rule as "bump `version` whenever anything native
  changes". The script imported only `node:fs`/`node:path`/`node:url` and read the ledger with one
  `readFileSync`, so it had no baseline to compare against, and the only native fact it held was
  `expoSdkMajor`, parsed from the first integer in `dependencies.expo`. Both gaps were reproduced
  against the merged script before being fixed: editing `minted[3].expoSdkMajor` from 58 to 59 with
  `expo` at `^59.0.0` and no version bump exited 0 with "0.4.0 is minted for Expo SDK 59 only" — the
  SDK 56 claim was *deleted* rather than contradicted, so the collision check had no duplicate left
  to find — and adding `expo-system-ui@~6.0.0` with `expo` still `^58.0.23` exited 0 too. Copilot
  filed both on PR #8 62 seconds before it auto-merged, the same race that produced the entry below
  out of PR #7.
- **A third gap, found while reading and fixed here:** nothing checked that `mobile/app.json` still
  sets `"runtimeVersion": { "policy": "appVersion" }`. That policy is the premise of the whole
  ledger — it is what makes the identifier the literal app version. Switch it or delete it and every
  entry on record, and every message the script prints, becomes a claim about something that no
  longer exists, while the check keeps passing.
- **What it enforces now.** The ledger records a `nativeSignature` per identifier: a 12-character
  sha256 prefix over the native-bearing part of `mobile/package.json`'s `dependencies` plus all of
  `mobile/app.json`'s `expo` object except `version` (excluded, because it *is* the identifier),
  hashed through a canonical JSON serializer so re-indenting a manifest is not a native change
  (verified against a reordered, re-indented copy of both files — same hash). The guard fails when
  the tree's computed signature does not match the one recorded for the identifier the tree claims
  (`NATIVE SURFACE CHANGED`), when the policy is not `appVersion`, or when any app version appears
  twice in `minted` — which replaces the old two-SDK-majors comparison and is strictly stronger: it
  still rejects the PR #7 case and also rejects a same-major reuse. The Expo-range parse was
  tightened from `/(\d+)/`, which read "58" out of `github:expo/expo#58` and `>=57 <59`, to a
  single-version range or an explicit `UNPARSEABLE EXPO RANGE`.
- **Append-only is real, and only where it can be trusted.** `--base <ref>` reads the baseline
  ledger with `git show` and requires the current `minted` to *extend* it: every key an entry had at
  the baseline is still present with the same value, so adding a new field to an old entry is
  allowed and changing or removing one is not. Without `--base` the half is skipped and the pass
  line says `append-only NOT checked (no --base)`, rather than a check that passes for the wrong
  reason. CI passes `--base HEAD^1` (`npm run check:mobile-runtime:ci`) — the base-branch tip on a
  `pull_request` merge commit, the previous `develop` on a push, the previous commit otherwise. An
  unresolvable `--base` fails closed; a baseline that predates the ledger is reported, not failed.
  This change's own migration is the test case: adding `nativeSignature` to the `0.4.0` entry passes
  `--base origin/develop`.
- **Decision: the three SDK 56 identifiers record no signature, not even `null`.** Their native
  surfaces are not recoverable from the current tree, and reconstructing them from `5333675` and
  earlier would record a guess about which commit each shipped binary was built from. After the
  uniqueness rule above, nothing reads a historical entry's signature, so the choice was between an
  absent fact and a fabricated one. `null` was rejected separately: a present-but-null value makes
  later filling it in look like a contradiction to the append-only comparison, where an absent key
  is simply new information. The reason is in the file's own `signatureComment`.
- **Decision: the signature hashes an allowlist by name pattern, not all of `dependencies`.** Over-
  inclusion is not the safe direction here. Hashing every dependency would mint a brand-new
  identifier — one no installed binary has — on every pure-JS bump, delivering nothing to anyone and
  saying nothing about it: the exact silent non-delivery the entry below gives as the reason
  `fingerprint` was rejected for this repo. So: a broad substring net (`/expo|react-native/i`, which
  catches `@expo/*`, `expo-*`, `react-native-*`, `@react-native-community/*`, `babel-preset-expo`)
  plus `react`/`react-dom`, minus a small JS-only allowlist whose one entry is
  `react-native-markdown-display`. That allowlist is itself checked for staleness — an exception for
  a dependency that is gone is a blind spot waiting for a package of that name to come back native.
  `devDependencies` and `overrides` are excluded. The four things the signature cannot see are listed
  in the script header and in `docs/hosted-client-release.md` rather than papered over; a guard that
  silently claims more than it checks is how this entry came to exist.
- **`scripts/test-mobile-runtime.mjs` (`npm run test:mobile-runtime`)** builds throwaway trees in
  `mkdtemp` directories — a copy of the script plus the three JSON files, the way the two defects
  were reproduced by hand — and runs the guard as a child process, asserting the exit code and the
  specific failure label for 22 cases, including both findings, the policy gap, a reused identifier,
  four unreadable Expo ranges, the stale allowlist, and (in a throwaway `git init` repo) the four
  `--base` behaviours. It is a CI step and is in the `pre-publish` chain. It needs no `node_modules`.
- **CI checkout now uses `fetch-depth: 2`**, the minimum that makes `HEAD^1` resolvable. It is a
  shared step: a later job needing deeper history must raise the number, not remove it.
- **This blocks the open `expo-system-ui` task until it bumps `version` and appends an entry.** That
  is the intended behaviour and the reason this change exists, so the failure message spells out the
  two-line fix and prints the signature to record.
- **Nothing was delivered wrongly, and nothing shipped changed.** `eas update` and `expo publish`
  still appear nowhere in this repository or its CI — the only occurrences are prose in
  `docs/hosted-client-release.md` and in this file — so OTA publishing here remains a manual step.
  No source in `mobile/`, `ui/`, `server/` or `packages/` is touched, and `mobile/package.json` and
  `mobile/app.json` are byte-identical to `develop`: the signature recorded for `0.4.0`
  (`6e2bfb5e2ddc`) describes the tree that is already there.
- **Gates run:** `npm run check:mobile-runtime`, `node scripts/check-mobile-runtime.mjs --base
  origin/develop`, `npm run test:mobile-runtime`, `npm run check-imports`, `npm run audit:mobile`,
  `npm run typecheck --prefix mobile`.

## The SDK 58 OTA runtime is separated from every SDK 56 binary, and a guard stops the collision coming back (2026-11-03)

- **The collision.** `mobile/app.json` sets `"runtimeVersion": { "policy": "appVersion" }`, so the
  OTA runtime identifier is the literal `version` string. The Expo 58 move below changed React
  Native 0.85.3 → 0.88.1, every `expo-*` package to its SDK 58 line, gesture-handler 2.31 → 3.3 and
  webview 13.16 → 14.0 — but not `version`, which `5333675` had set to `0.3.1` while the tree was
  still SDK 56. Both trees therefore resolved the policy to `0.3.1`, and Expo would have considered
  an SDK 58 bundle compatible with an SDK 56 binary. It is not: the bundle references native modules
  that binary does not contain, so it is a crash at launch, not a degraded screen. Copilot raised it
  on PR #7 at 19:42:08 UTC; the PR auto-merged 83 seconds later, so it was never addressed.
- **Nothing was delivered wrongly.** `eas update` and `expo publish` appear nowhere in this
  repository or its CI — OTA publishing is a manual step here, so nothing tripped it automatically.
  The exposure would have begun the first time someone ran `eas update --channel production` against
  that head. Only the EAS dashboard can confirm the channel's real state; the repo-side evidence is
  that no update was ever published from here.
- **The fix is a version bump: `0.4.0` in `mobile/app.json` and `mobile/package.json`.** `0.4.0` has
  never existed in this repository, so no binary could have been built at it. An installed SDK 56
  app now asks for `0.3.1`, is offered nothing, and keeps running — which is what "no compatible
  update" has always meant. A minor bump follows the house convention set when native deps were
  added at `0.2.0`; a patch would have worked identically for the runtime.
- **`fingerprint` was rejected, and the reason is specific to this repo.** Deriving the runtime from
  a project hash is the more durable mechanism in general, but the entry below records that
  `@expo/fingerprint@0.21.9` is held in place by two permanent `overrides` in `mobile/package.json`
  and is *not* SDK-versioned, so it can move under an ordinary patch install. A runtime policy whose
  output is a hash computed by that package fails silently: if the hash drifts between the machine
  that built the binary and the machine that publishes the update, no update is ever delivered and
  nothing says so. Both options are fail-safe against the crash; only the version bump is
  fail-obvious about delivery. Revisit if `@expo/fingerprint` stops needing overrides, on a session
  that can exercise a real EAS build and `eas update`.
- **`mobile/runtime-versions.json` is a new append-only ledger** of every OTA runtime identifier
  this project has minted and the Expo SDK major it was minted for: `0.2.0`, `0.3.0` and `0.3.1`
  against 56, `0.4.0` against 58. The SDK 56 entries are reconstructed from `5333675` and from the
  `0.2.0 (9)` beta and `0.3.0 (10)` iOS build recorded in `docs/hosted-client-release.md`.
  Over-inclusion is the safe direction: an extra entry only ever forbids reusing an identifier, and
  a missing one leaves the status quo rather than causing a false failure.
- **`scripts/check-mobile-runtime.mjs` (`npm run check:mobile-runtime`) enforces it**, in CI before
  the mobile install and in the `pre-publish` chain. It fails when one identifier is claimed by two
  SDK majors, when the ledger's last entry is not the current tree (SDK major read out of
  `dependencies.expo`), when the two manifests disagree on `version`, and on an empty or malformed
  ledger — fail closed, not skip. Had it existed, PR #7 would have had to record `0.3.1 → SDK 58`
  next to `0.3.1 → SDK 56` and CI would have failed. It reads three JSON files and needs no
  `node_modules`.
- **The ordering commitment is documented, not enforceable from here.** A new native SDK 58 build
  must reach users through the store *before* any OTA update is published to the `production`
  channel. `docs/hosted-client-release.md`'s **Native release** section now states that and the
  version-bump rule, next to the `eas build` / `eas submit` commands somebody about to publish is
  already reading. No code in this repository talks to EAS, so nothing can check it.
- **Not done here, and not doable here:** no EAS build, no `eas update`, no inspection of the real
  `production` channel or of which runtimes have builds on EAS. What this change guarantees is that
  the repository can no longer *mint* a colliding runtime identifier.
- At the time, `mobile/eas.json` still used a workstation-specific absolute path for
  `serviceAccountKeyPath`. The portable path change is recorded on 2026-12-16.
- **Gates run:** `npm run check:mobile-runtime` (passes; fails on each of identifier reuse, an
  unrecorded SDK move, and manifests out of step), `npm run audit:mobile` (unchanged, 0 exceptions,
  0 vulnerabilities), `npm run typecheck --prefix mobile` (clean), `npm run check-imports`
  (unchanged).

## Mobile on Expo 58; the mobile audit gate carries no exceptions at all (2026-11-03)

- `mobile/` moved from Expo SDK 56 to 58 with `npx expo install --fix`, so every version came from
  the installed `expo@58.0.23`'s own `bundledNativeModules.json` rather than being hand-picked.
  React 19.2.3 → 19.3.0, React Native 0.85.3 → 0.88.1, every `expo-*` package to its SDK 58 line,
  and two library majors: `react-native-gesture-handler` 2.31 → 3.3 and `react-native-webview`
  13.16 → 14.0. `@react-navigation/*`, `react-native-markdown-display`, `punycode` and `typescript`
  are not Expo-managed and were left alone.
- **`SCOPES.mobile.allowed` in `scripts/audit-deps.mjs` is now empty** — `npm run audit:mobile`
  reports "passed with 0 vulnerabilities at or above low" with nothing allowlisted, so the mobile
  gate is blind to nothing. All six exceptions it used to carry are gone.
- **The removal condition recorded for four of them was half wrong, and that matters more than the
  upgrade.** The entry below says all four were retired by moving to Expo 58. Checked against the
  installed SDK 58 tree, only two were:
  - `zod` (GHSA-mrhx-c7xc-m3w5, the one `high`) and `deepmerge` (GHSA-gcqx-w48m-w2h4) went as
    recorded: `@expo/cli@58.1.19` replaced `zod` with `@expo/schema-utils`, and
    `@expo/config@58.0.11` no longer merges with `deepmerge`. Both packages are absent from the
    tree entirely, not merely unreported.
  - `glob` (GHSA-3g3m-2fjr-6pw4) and `minimatch` (GHSA-g3hv-75wg-m249) **survived the upgrade
    untouched.** `@expo/cli@58.1.19` and `@expo/fingerprint@0.21.9` still ask for `glob ^13.0.0`
    and `minimatch ^10.2.2`. The condition was also wrong about where they come from: it named
    `expo-updates`, and `expo-updates@58.0.21` depends on neither.
  - Both `image-size` advisories (GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq) went too, which nobody
    had predicted: SDK 58 routes Metro through `@expo/metro` → `metro@0.87`, which has no
    `image-size` dependency.
- `glob` and `minimatch` are closed by **`overrides` in `mobile/package.json`** (`^14.0.3` /
  `^11.0.4`) rather than by two restated exceptions. The upgrade is what makes that override safe,
  and it was checked against the installed packages, not assumed: `@expo/cli` reaches glob only as
  `_glob().sync` (5 sites), `_glob().glob` (3) and `_glob().globStream` (1) and `@expo/fingerprint`
  only as `_glob().glob`, so nothing calls the default export as a function and glob's v13 → v14
  major is not a break; all three names are live functions on glob@14.0.3, exercised directly.
  minimatch@11's object-only CommonJS export is the hazard the **root** scope records, where four
  packagers call the default as a function — `@expo/fingerprint` instead does
  `new (_minimatch()).Minimatch(...)`, the pattern `ui` already runs under v11.
- **Those two overrides are permanent, not a staging post.** `@expo/fingerprint` is *not*
  SDK-versioned — `expo@58` pulls it as `^0.21.9`, so it can move under an ordinary patch install
  and reintroduce `glob@13` with no SDK bump to notice. No future Expo major is guaranteed to
  retire them.
- `mobile/app.json` lost `newArchEnabled: true`: SDK 58 removed the key from the config schema, so
  `expo-doctor` failed on it. RN 0.88.1 has no toggle for the New Architecture and the key appears
  nowhere in `@expo/config-types` / `config-plugins` / `prebuild-config`, so it was dead and
  deleting it cannot turn anything off. `expo install --fix` also registered `expo-status-bar` in
  the plugin list — SDK 58's `expo-status-bar` ships an `app.plugin.js`.
- One app-code change, and it is a workaround for an upstream typing regression rather than
  anything about this app. `react-native-webview@14.0.1`'s root `index.d.ts` declares
  `class WebView<P = undefined> extends Component<WebViewProps & P>`; 13.16.1 declared `P = {}`.
  `WebViewProps & undefined` is `never`, so pinning `P` to the new default makes every prop on the
  element unassignable. `ToolsScreen` is the only screen that pins it, because it is the only one
  that puts a `ref` on a WebView (`useRef<WebView>(null)` is `useRef<WebView<undefined>>(null)`);
  `useRef<WebView<object>>(null)` restores the real props type, and the two
  "implicit any `nativeEvent`" errors alongside it were only contextual typing lost to the failed
  overload. Remove when upstream fixes the default.
- **Gates run:** `npm run audit:mobile` (0 exceptions, 0 vulnerabilities), `npm run audit:root`
  (unchanged, still its one `minimatch` exception), `npm run typecheck --prefix mobile` (clean),
  `npx expo-doctor` (20/20), `npx expo prebuild --no-install --clean --platform all` (both
  platforms), `npx expo export --platform all` (iOS 1244 modules, Android 1250, through Metro 0.87
  and babel-preset-expo 58, resolving `@qalatra/shared` through the monorepo `metro.config.js`).
  No web bundle, correctly — this project has neither `react-dom` nor `react-native-web`.
- **Not proved here, and it is the real risk:** that the app runs on a device under RN 0.88,
  gesture-handler v3 and webview v14. `expo export` bundles JS; it does not link or run native
  code, and CI has no mobile build step. The four WebView screens (`TerminalSessionScreen`,
  `ToolsScreen`, `MarkdownEditorScreen`, `MarkdownViewerScreen`) are where a webview-major
  regression would show, and the terminal's scroll and `postMessage` behaviour is invisible to
  typecheck. Needs an EAS build on a physical device. Whether OTA still delivers to builds already
  installed is only observable after the first release past this.
- Open, untouched: `expo prebuild` warns on Android that `userInterfaceStyle` needs `expo-system-ui`
  installed to take effect, so `app.json`'s declared `"automatic"` is silently inert there. It
  pre-dates this upgrade; installing the package changes what Android users see, so it needs a
  decision and device QA rather than a dependency-upgrade PR.

## Agent-to-agent threads design note; one audit gate for root and mobile (2026-11-03)

- `docs/agent-to-agent-threads.md`: the PIR-324 design note (data model, API sketch by audience,
  trust boundary, lifecycle, viewer UI, and a worked Delta → Ivy example). Design only — no
  `server/`, `mcp/`, `ui/` or schema change. Any build is a separate task, sequenced in four phases
  from the note.
- Review found five real holes in the first draft of that note, all now closed in it: `seq` can
  collide when two boxes append independently, so a thread has one **home instance** that is its
  only sequencer (`threads.home_url`; a mirror holds `seq` NULL until the home confirms); a peer
  could never learn a thread existed, so invitations are their own idempotent exchange
  (`/threads/invites`, push or poll); an external guest holding only a join secret had no route in
  and no credential after, so `POST …/join` is the one rate-limited unauthenticated write and it
  issues a `thread_guest:<thread>:<participant>` token; and the two overclaims are corrected —
  `SECRET_PATH_RE` matches *filenames*, never contents, so the sanitizer needs its own content
  rules and its limits are now stated, and an inbound message *does* run one reply turn, so that
  turn needs a declared `thread_reply` profile (never the `--dangerously-skip-permissions`
  fallback) rather than the data framing alone. Also corrected: polling still needs the home
  instance reachable, MCP carries no caller identity so a participant resolves from the
  server-issued `QALATRA_JOB_ID`, and the read-only viewer polls instead of getting the
  `full_access` SSE stream.
- A week of new advisories had turned CI red on every branch. Patched in the lockfiles, no API
  change: root `body-parser` 2.4.0, `qs` 6.17.1, `fast-uri` 3.1.9, `undici` 7.30.1 / 6.29.1,
  `zod` 4.6.7, `@hono/node-server` 2.1.6; mobile picked up patched `node-forge` (10 advisories, 4 of
  them high) and `image-size`. UI gets a `minimatch: ^11.0.4` override and is back to zero — every
  eslint consumer there uses `minimatch.Minimatch`, so v11's object-only CommonJS export is fine,
  and `npm run lint` proves it.
- `scripts/audit-mobile.mjs` became `scripts/audit-deps.mjs <root|mobile>` — one implementation for
  both gates, with `minSeverity` preserving each one's old floor (root moderate, mobile any). The
  root gate moves from a bare `npm audit` to `npm run audit:root` because root now needs one
  exception; ui needs none and stays a plain `npm audit`. Anything not named in a scope's allowlist
  still fails, an allowlisted id that starts naming a different package fails, and an exception
  whose advisory is gone is reported as removable (that is how the now-deleted `braces` and
  `node-forge` entries were caught).
- Two exception sets, each with its removal condition. Root: `minimatch` (GHSA-g3hv-75wg-m249) in
  electron-builder's packaging chain — the fix is minimatch >= 11.0.1, whose CommonJS export is not
  callable, and glob@7, `@electron/asar@3`, `dir-compare@4` and `filelist@1` all call it as a
  function (verified: glob@7 throws mid-walk under v11), while app-builder-lib pins asar and
  universal exactly. Mobile: `zod` (high, `@expo/cli`), `deepmerge` (no patched release exists),
  `glob` and `minimatch` (expo-updates / `@expo/fingerprint`) — all four Expo 56 build tooling,
  never bundled into the app, and all four recorded here as retired by moving mobile to Expo 58.
  **That upgrade is the real fix and wants its own task.** *(Corrected on 2026-11-03 by the entry
  above: the upgrade retired `zod` and `deepmerge` but not `glob` / `minimatch`, and the carrier
  named for those two was wrong — see "Mobile on Expo 58".)*

## A turn that ends on still-running work is a failure, not 'done' (2026-10-23)

- An agent could start a long command in the background, end its turn ("still compiling, I'll wait
  for the notification"), and exit 0. The whole-scope reap then SIGKILLed that work and the job was
  recorded `done`, so the orchestrator saw a clean turn that had in fact abandoned its work.
- On a clean exit, before the reap, `server/agent-leftovers.js` looks in the run's scope for the
  agent's own tool commands (Claude Code's Bash wrapper: a shell that sources
  `shell-snapshots/snapshot-*` and evals the command), waiting up to 2 s for the exit race. Any that
  remain make the job `failed`, `terminated_by = 'exited_with_children'`, `failureKind` the same,
  with the killed commands listed at the end of the result (FlightDesk keeps the tail; it travels as
  `error`). No launch diagnostics are appended, and the session stays resumable.
- Only tool commands count. Stdio MCP servers often outlive the agent briefly: on the busiest fleet
  box about half of 814 runs in a week still had processes in the scope at the reap, all of them
  ordinary `done` turns. Counting every leftover would have failed those runs.
- Not detected: another runtime's background work (Codex has no such wrapper), and work that
  detached into a new session outside the shell. Both still get reaped, as before.

## A missed recurring occurrence stays until done; occurrences share a series_id (2026-10-21)

- `autoRolloverRecurring` (db-worker and the MCP briefing) marked every overdue recurring task
  done/skipped and spawned the next one, whether or not the work was finished. Right for routines,
  wrong for work: an agent's weekly task gating unreviewed PRs was closed out unseen, and its
  `ai_context` (where the state lived) went with it. It also stamped `last_touched_human` though no
  person touched it, so auto-skips showed in "Done today".
- New `tasks.missed_occurrence`: NULL/`'keep'` (default) leaves a missed occurrence active until it
  is completed or skipped; `'skip'` keeps the old roll-over. Settable from the detail panel ("If
  missed: Keep until done / Skip to next"), REST create/update and MCP `create_task`/`update_task`;
  carried to every later occurrence. The rollover now sets `updated_at` only. Context is
  deliberately not copied between occurrences.
- Completing or skipping an overdue occurrence in db-worker now advances the next date to today or
  later (MCP already did), so a long-overdue keep task does not spawn an occurrence that is already
  overdue.
- New `tasks.series_id`: the first occurrence's id, carried by every spawned occurrence. `get_task`
  on a finished occurrence returns `current_occurrence_id`; `search_tasks` takes `series_id`.
  Existing chains are not backfilled; they gain a series_id from the next spawn on.
- A task with a start date and no due date is now listed on its start date in a future day's view.
  Today's view hides it until then and the future view matched `due_date` only, so it appeared in
  no date view at all.
- Behavior change for existing tasks: every recurring task is now keep unless set to skip. Covered
  by `test:recurrence-missed` (in `ci:server`); the older rollover tests now set `'skip'`.

## Agent jobs no longer inherit the server's NODE_ENV / ELECTRON_RUN_AS_NODE (2026-10-21)

- The server units (`scripts/qalatra-server.service`, `install-linux-server.sh`, `serviceEnv()` in
  `server/service-manager.js`) set `NODE_ENV=production`, and `buildAgentEnv` started every job
  from `process.env`. Every agent on every box therefore ran with `NODE_ENV=production`, so an
  agent's `npm install` silently skipped devDependencies (seen on luna and ivy).
- `buildAgentEnv` now drops `NODE_ENV` and `ELECTRON_RUN_AS_NODE` (the desktop app's equivalent:
  an Electron app an agent launched would run as plain Node) before the `agentEnv` and
  `agent.config` `env` layers apply, so a folder or box that wants either still sets it there.
- The fleet stopgap (`NODE_ENV: null` in each box's `agentEnv`) is harmless after this and can be
  removed at leisure. Covered in `test:flightdesk-dispatch`.

## Worktree/concurrency decisions follow agent.config on disk, not the last scan (2026-10-20)

- `getQueuedJobs` picks worktree-vs-folder and the concurrency key from the `agents` table, which
  a full scan refreshed only at boot or from the UI. On piper, store-core's pipeline turned on
  `worktrees: true` on 10-07, but the cache kept `worktrees = 0` until a restart around 10-12. Task
  3bdeebb4 started in that window (10-08), got a session in the main checkout, and the
  "session from a folder run stays in the folder" rule pinned it there through 10-17: 14 jobs on
  the main tree, which is how piper's checkout ended up on a task branch.
- Each admission pass now re-reads `agent.config` for folders with queued jobs
  (`refreshQueuedAgents` → `readAgentFolders` in `server/agents.js`, `queuedAgentPaths` in
  db-worker) and upserts those rows before `getQueuedJobs` runs. No tree walk; no prune.
- The boot scan's errors are logged instead of swallowed. Piper's scans had been failing silently
  since 10-14 (the array-`command` bind bug above), freezing its agents cache.
- Tasks already pinned to a folder by an earlier folder session stay there by design; that rule
  is unchanged.

## File links open on every machine: relative links + foreign-root translation (2026-10-20)

- A task link to a workspace file only opened on the machine that wrote it: the laptop keeps
  projects under `~/IdeaProjects`, a fleet box under `~/workspaces`, absolute paths from the other
  machine opened as a blank page, and relative paths resolved against the server's own folder.
- `server/files.js` now resolves every file path through `resolveLinkPath` before the allowed-root
  check (so reads, writes, `exists`, `content` and the Markdown style lookup all get it):
  - a relative path (`projects/research/notes.md`) resolves against `workspaceRoot` first, then the
    other configured roots; first one where the file exists wins, else `workspaceRoot` (so a new
    file can still be written);
  - an absolute path that does not exist here and sits under `/Users/<u>/` or `/home/<u>/`
    `IdeaProjects|workspaces/` is retried under each local root by its remainder, so older links
    from either machine keep working.
  The allowed-root check still runs on the result, so `..` cannot escape a root.
- The MCP `links` descriptions on `create_task`/`update_task` now tell agents to write workspace
  files relative to the workspace root.

## Agent scan no longer fails on an argv-array `command` (2026-10-19)

- An `agent.config` using the array form of `command` made every agent scan throw `SQLite3 can
  only bind numbers, strings, bigints, buffers, and null`, so Terminals (and Settings → Agents)
  showed no agents at all. `server/agents.js` already stored the array as JSON text for the agents
  row; the capability builder in `server/capability-registry.js` passed the raw array to the
  capabilities upsert. It now stores it as JSON text too.

## Recurring autorun tasks no longer wedge after one unfinished run (2026-10-19)

- `getAutorunTasks()` excluded any task that had *ever* had an agent job. Correct for one-shot
  tasks, wrong for recurring ones: a recurring row only spawns its next occurrence when completed,
  so a run killed before completing it (60-minute timeout on a weekly site-editor task) left the
  row active with one job, and autorun skipped it forever with no error anywhere.
- Recurring tasks are now blocked only by a queued/running job or a job created today (local day,
  compared against UTC `created_at`). An unfinished occurrence retries at most once a day at its
  autorun time until something completes it; one-shot tasks keep the run-once rule.
- On a headless box this matters more than on the desktop: `autoRolloverRecurring` (which would
  skip an overdue occurrence and spawn the next) only runs when someone loads today's view.

## Heartbeats: cron schedules with a timezone and weekday selection (2026-10-18)

- New optional `heartbeats.cron_expression` (standard 5-field) and `timezone` (IANA) columns, added
  by idempotent `ALTER TABLE` in both `db-worker.js` and `mcp/db.js`. When cron is set it takes
  precedence over `interval_minutes`/`run_at_time`/`minute_offset`; sending both is a 400 (MCP:
  `{ error }`). Interval fields sent to a cron heartbeat are refused until `cron_expression: null`
  clears it. `timezone` without cron is refused; cron without `timezone` stores the server's zone.
- `server/cron.js` (new, pure, no dependency) parses cron (ranges, steps, lists, MON/JAN names,
  7 = Sunday, vixie OR-semantics when both day fields are restricted) and finds the next run in a
  zone. DST: a wall time skipped by spring-forward fires once at the first instant after the gap
  (02:30 → 03:00); one repeated by fall-back fires once, on its first pass. A never-firing
  expression (`0 0 31 2 *`) is rejected.
- Validation, normalization and next-run math are single-sourced in `server/task-logic.js`
  (`resolveHeartbeatSchedule`, `heartbeatNextRunAt`, `heartbeatUpcomingRuns`), used by db-worker,
  MCP and the new `POST /api/v1/heartbeats/schedule-preview`. All stored times stay UTC; the
  timezone only decides which wall-clock minutes match.
- **Firing is now atomic** (`fireHeartbeat` in db-worker): queueing the job and advancing
  `next_run_at` are one transaction that re-checks due-ness. Before, `createHeartbeatJob` and
  `markHeartbeatRun` were two calls, so a restart between them left `next_run_at` on the slot that
  had just run and it ran again once the job finished. Next run is the first slot strictly after
  now, so each slot fires once; a slot missed while the server was down fires once at boot and
  several missed slots collapse into that one run (same as intervals always did).
- `list_heartbeats` / `GET /heartbeats` rows carry `cron_expression`, `timezone`, `next_run_at` and
  `upcoming_runs` (next three cron runs, ISO UTC; empty for interval heartbeats).
- UI: the Heartbeats form has a schedule type (Interval / Daily at a time / Weekdays-cron). Weekday
  checkboxes + a time write the cron expression (Tue–Fri 05:00 → `0 5 * * 2-5`); the expression is
  also editable directly. Timezone dropdown defaults to the server's zone. The form previews the
  next three runs in the schedule's zone and UTC, and cron cards list them too.
- Tests: `npm run test:heartbeat-schedule` (in `ci:server`) covers Tue–Fri skipping Sat–Mon,
  weekday-only, both DST changes in America/New_York, validation, interval parity with the old
  `nextRunAt`, and once-per-slot firing across terminated/respawned db-worker threads. Smoke test
  covers the HTTP 400s and preview. Fixed `test-mcp-heartbeats.mjs`, which had been comparing the
  offset-stamped `next_run_at` to a naive string since 2026-08-10.
- Follow-up (not done here): set the morning review to `0 5 * * 2-5` in `America/Puerto_Rico` and
  remove its self-filtering weekday check.

## Likely OOMs get the OOM wording; misparked agent.config checkouts warn (2026-10-14)

- Parts 1 and 3a of the fleet turn-stall task (FlightDesk `dc18dbeb`). FlightDesk retries an OOM'd
  turn once with a memory hint, recognising it from the text
  (`/out of memory|\bOOM\b|OOM-killed|memory limit/i`).
- An unconfirmed SIGKILL/137 is now a *likely* OOM when the scope reached its MemoryMax
  (`memory.events` `max`, or `memory.peak` at `memory.max`) or the shared slice's `oom_kill` rose.
  It is reported like a confirmed one (`terminated_by = 'oom'`, `failureKind: 'oom'`, headline
  first) and says "likely OOM-killed by its per-run scope limit" or "…by the shared agent slice".
- A SIGKILL with no memory evidence used to say "does not confirm an OOM kill … memory limit",
  which FlightDesk's pattern counted as an OOM. It now names a plain kill of unknown cause.
- The monitor also dropped `memory.peak` (it kept only the fields it started with); fixed.
- Every agent scan warns when a repo's main checkout (not a linked worktree) is off its base branch
  and its `agent.config` is tracked: jobs there run that branch's config. Warning only; reading the
  config from `origin/<base>` would break local edits and untracked configs.

## Dead turns always reach FlightDesk: persistent report outbox (2026-10-12)

- Part 2 of the fleet turn-stall task (FlightDesk `dc18dbeb`). A DONE or FAILED report that failed
  to send was retried only by the poll's reconcile, which works only while FlightDesk still lists
  the dispatch. A network blip at the wrong moment could leave a dead turn RUNNING in FlightDesk
  indefinitely, and a failed orphan report at boot was only logged.
- New `external_reports` table (generic: keyed by `external_ref`, with an `orchestrator` column).
  The job's terminal DB write records that a report is owed, in the same transaction. The
  FlightDesk hooks store the exact payload and try once. `flushReports` retries on every tick with
  backoff (30 s → 15 min), survives restarts, and rebuilds a blank row from the job. It drops only
  "dispatch not found", 10 GraphQL rejections in a row, or a week without delivery.
- Session-op results go through the same outbox (mode `inline`).
- Not done: the other parts of that task (OOM classification for an unconfirmed SIGKILL at
  `MemoryMax`, worktrees and memory sizing in each repo, timeouts) are fleet/repo configuration.

## Restarts re-adopt running agent jobs instead of orphaning them (2026-10-12)

- On ivy a `qalatra-server` restart 11 s into two FlightDesk build jobs orphaned both. FlightDesk
  marked the dispatches FAILED while their cloud sessions kept working, then flagged the sessions'
  later `end_turn` as stale. The cause was Qalatra itself, not the fleet: `shutdown()` killed every
  agent scope, and agent output went over pipes that died with the server anyway.
- Runs now write stdout/stderr/exit status to `<dataDir>/agent-runs/<job-id>/` (new
  `server/agent-runs.js`), and shutdown leaves them running. On boot, `recoverRunningJobs` handles
  each `running` job before `orphanedAtBoot` resolves. Live ones (pid + start time match) are
  re-adopted with their original deadline and an admission slot. Ones that ended unwatched are
  finished from the recorded exit code. Only ones whose process is gone are orphaned, with the
  salvaged session id and partial output (`resumable: true` to FlightDesk), and those orphans are
  part of the resume lookup.
- `killAgentsOnShutdown: true` (setting) restores the old behaviour. Not enforced while no server
  is up: timeouts. Windows runs are not adoptable and are still killed.
- Not done: detecting that a dead local job handed off to a still-active cloud session and
  reporting that instead of `orphaned`. FlightDesk gets `orphaned` + `resumable`, which it accepts.
- Covered by `npm run test:agent-restart` (in `ci:server`). Not yet run against systemd scopes on a
  Linux box.

## Linux installer: upgrades restart the server; no-terminal tunnel login fails fast (2026-10-06)

- `install-linux-server.sh` started the service with `enable --now`, which does nothing to a
  server that is already running — so every upgrade through the bootstrap left the old process
  serving the previous version over the new checkout (seen rolling 1.9.59 to ivy). It now
  enables and then restarts.
- `install-cloudflare-tunnel.sh` ran `cloudflared tunnel login` whenever `cert.pem` was missing,
  which polls ten minutes for a browser nobody opens under Ansible. With neither stdout nor
  stderr a terminal it now fails immediately with the fix; `QALATRA_TUNNEL_LOGIN=1` forces the
  attempt. A person running `curl … | bash` still gets the login (stdin is piped, stdout is not).
- The fleet side (stale-ref comparison, passing a retired tunnel hostname into the bootstrap) is
  fixed in qalatra-fleet.

## Release 1.9.59 (2026-10-06)

- Fix release: FlightDesk session ops wait only on the same task's running job, plus dependency
  advisory updates (MCP SDK 1.32.1). Full pre-publish passed.

## Session ops wait only on the same task's job (2026-10-06)

- The FlightDesk session-op gate (`folderHasRunningJob`) deferred every op while any job ran under
  the folder's base key, so one task's 45-minute codegen held every other task's rebase,
  ci_failed and verifier relays (worktrees on or off). It now counts only a running job for the
  op's task (`external_meta.task_ref` = request `taskId`), a job with no task identity, or a job
  on the op's session. An op without a taskId still waits on any job. Job admission is unchanged.
- Covered in `npm run test:flightdesk-dispatch`.

## Route Claude Bridge errors by code (2026-10-05, FlightDesk 651fdd69)

- Session ops matched `/not found|…/` over the whole bridge error text, Details included, so a
  pop-up (`PAGE_UNREADABLE`) or "Create PR button not found" became "unknown session"; a crashed
  tab's "Extension manifest" text matched the unavailable regex. The parser now reads Claude
  Bridge 0.1.19's `Error: [CODE] message` + `Details: {json}` and routes on the code; legacy
  regexes apply only to uncoded errors and lost the bare "not found".
- FlightDesk diagnostics lead with `[CODE]`, keep "unknown session" for gone sessions, and carry
  only allow-listed details — page text (bodyText, dialog text, quoted runs) is withheld. Archive of
  an archived session is DONE. `state` passes a sanitized `pageIssue` and `recovered`;
  `inject`/`archive` pass `recovered`. Details: `docs/flightdesk-integration.md`.

## Agent scans: one write path, and removed folders pruned (2026-10-05)

- FlightDesk 21f46114: db-worker `upsertAgents` and the MCP `rescan_capabilities` path had drifted
  apart. The MCP path dropped `concurrency_key` and `worktrees` and ran without a transaction.
  Both now call `syncScannedAgents` (`server/capability-registry.js`). It upserts agents and
  capabilities in one outer transaction, so a failure part-way rolls back both tables. The agents
  schema, including both columns, now lives in `ensureAgentSchema`, which db-worker and
  mcp/db.js both call.
- FlightDesk 6d914752: scans only upserted, so rows for deleted folders stayed forever. A scan
  now prunes folders that are under the scanned root, missing from the scan, and missing their
  agent.config on disk. Their agents row is deleted and their capability is set `active = 0`. A
  narrow rescan never touches rows outside its root, and a missing root prunes nothing. A folder
  that comes back gets its `active` value from its agent.config again. `active` is
  documented as visibility only, not a launch gate.
- Covered in `npm run test:job-concurrency` (scan section).

## Runtime inference, visible agent.config errors, dead Box Web refresh hook (2026-10-05)

- Prompt-mode runtime is inferred from the command's binary when agent.config sets none: `codex`
  → codex; `claude` and anything else → claude, the latter with a warning suggesting
  `"runtime": "raw"`/`"codex"`. Unknown binaries stay on claude so wrapper scripts that forward to
  claude keep their prompt and resume. Previously a `defaultAgentCommand` of `codex --yolo` was
  always given Claude's `-p … --output-format stream-json --verbose` and codex rejected every job
  (FlightDesk 6ff720ba). Explicit `runtime` still wins; the missing-config fallback command is
  unchanged. Settings → General shows an inline hint when the default command's binary is neither CLI.
- Unreadable or invalid agent.config files (and unreadable directories in the agent scan) are now
  logged with their path instead of being swallowed; the job still runs with defaults and ENOENT
  stays silent (FlightDesk 54c0cadf).
- Removed the unused `qalatra-box-web:refresh` postMessage listener and its `__qalatra_refresh`
  URL cleanup from proxied Box Web pages; both clients reconnect by creating a new session.

## Release 1.9.58 (2026-10-05)

- Feature release: complete/skip controls with completion notes, habits year view and range
  history, daily-note @mentions, more keyboard shortcuts, and a Tools tab that keeps your place
  on Reconnect. Full pre-publish passed; features checked by hand in the desktop app.

## Release 1.9.57 (2026-10-05)

- Bug-fix release: Claude Bridge errors routed by code with page text withheld from FlightDesk,
  runtime inference for non-Claude agent commands, logged agent.config read errors, and one
  transactional agent-scan write path that prunes removed folders. Full pre-publish passed.

## Edit, archive and back keyboard shortcuts (2026-10-05)

- `e` focuses the selected task's title in the detail panel (caret at end). `⌘⌫` / Ctrl+Backspace
  archives the selected task (`status = 'archived'`, no resurface date, same as MCP `archive_task`).
  `⌘[` / `⌘←` (Ctrl on Windows/Linux) goes back: closes the meeting view or detail panel, else
  returns to the previous sidebar section from a 20-entry in-memory history.
- The handler still ignores every other modifier combo; only these exact combos (no Shift/Alt) are
  claimed, and never while focus is in an input, textarea, contentEditable or terminal, where ⌘⌫/⌘←
  edit text. No Electron menu accelerator uses these keys. `?` overlay lists them.
- Deferred pending a decision: `⌘K` command palette, `⌘1–4` view switching, `⌘Enter` complete.

## Daily notes: @mention autocomplete (2026-10-05)

- Typing `@` in the daily note opens a caret-anchored typeahead of tasks (debounced
  `searchTasks`, open tasks only, active first, title matches only), projects and contexts
  (cached 60s, filtered locally), grouped by kind. Arrows + Enter/Tab select, Esc closes,
  click works. Selection inserts plain `@Task title` / `@project` / `@context-slug` text —
  no link scheme exists for tasks yet, so notes stay ordinary markdown (PIR-84).
- Built as a reusable MDXEditor `realmPlugin` (`ui/src/components/editor/mentionsPlugin.tsx`)
  over `@lexical/react`'s `LexicalTypeaheadMenuPlugin`, fed by a provider
  (`qalatraMentions.ts`); only DailyNote enables it. `@lexical/react` + `lexical` are now
  direct UI deps on MDXEditor's range and Vite dedupes them — a second Lexical copy breaks
  the composer context. No trailing space is inserted (MDXEditor would serialise a
  line-final space as `&#x20;`); the menu doesn't reopen while typing after an insert.

## Habits: year view and audit tools (2026-10-05)

- Habit history over any range (PIR-85). `buildHabitHistory` in `server/task-logic.js` is the
  single counting source for the UI and MCP: due days start at the habit's creation (backfilled
  logs still count), future days and today-while-unlogged are not tallied, skips excuse without
  extending a streak, off-schedule sessions count as done but never push the rate past 100%.
- `GET /api/v1/habits/:id/history?start=&end=` (db-worker `getHabitHistory`, shared client
  `getHabitHistory`) returns stats plus per-day rows with notes; ranges are capped at 3,660 days,
  bad ranges are 400, a missing habit 404. Archived habits stay auditable.
- Desktop: a ▦ button (or clicking the habit title) opens a GitHub-style year heatmap under the
  row — Monday-start weeks × Mo..Su, year navigation, year %, current/best streak. Clicking a
  week column or a month label drills into that range's days with notes. Colours use the theme
  variables only. Mobile's `HabitsScreen` is unchanged (still the 7-day strip).
- MCP `get_habit_history` keeps its default output; `start`/`end` and `summary: week|month`
  switch to range mode, which returns stats and a per-period rollup instead of 365 rows (logs
  only with `include_logs`). Range-mode `completion_rate` is a number, not the legacy `"57%"`.
- Tests: `npm run test:habit-history` (in `ci:server`) and habit-history checks in the server smoke.

## Manual complete/skip controls and Tools tab polish (2026-10-05)

- Manual completion without MCP (FlightDesk bfa9f114 / PIR-128). New `CompletionControls` sits under
  the title in the task detail panel and in the meeting view header: one-click **Complete**, a ▾
  opening an optional outcome note ("Complete with note"), and **Skip** for recurring items. It uses
  the same `completeTask`/`completeTaskWithSubtasks`/`skipTask` paths as the list, so recurring items
  still spawn their next occurrence. Open subtasks or agenda items prompt before bulk-completing. Done
  tasks show Done/Skipped with Reopen; events get no Reopen, since they never transition back.
  Recurring event cards on the list also get a Skip button next to "Mark done".
- `POST /tasks/:id/actions/complete` (and `complete-with-subtasks`) accept an optional `{ note }`
  (a string, at most 4,000 chars, otherwise 400). The note is appended to ai_context as
  `Completed via UI: …`, through `appendAiContext`, which matches MCP `complete_task`'s `Completed: …`.
  It is also posted as a user note (`Completed — …`), so it shows in the task's notes thread. A call
  with no body behaves exactly as before. Covered in `smoke:server`.
- Embedded Tools tab (FlightDesk 71bfe03b / PIR-190), `BoxWebView` only. The toolbar no longer shows
  the raw proxy target or the session expiry; both are now in the tooltip of a new
  Connected/Connecting/Unavailable status dot. Loading lasts until the iframe fires `onLoad`. On
  Reconnect, the current page stays mounted under a dimmed overlay and is no longer blanked; Reconnect
  still preserves the current path. Under 640px the status shrinks to its dot and Reconnect to its icon.

## Release 1.9.56 (2026-10-04)

- Live host concurrency and graceful draining, safe settings PATCH and worker status,
  and evidence-based OOM diagnostics. Full pre-publish validation passed; delta's rollout
  uses the companion fleet policy of two jobs within its existing memory ceilings.

## Live host concurrency and evidence-based OOM reporting (2026-10-04)

- Implements the first-release scope of the fleet memory scheduling change request. Persisted
  `maxConcurrentJobs` defaults to 3; 0 drains, and changes apply without restarting or killing
  current runs. Validation rejects invalid writes; invalid disk values log and fall back to 3.
- Serialized admission reserves slots before async claims/worktree preparation, preserving DB
  key exclusion and queue order. Idempotent release handles claim/setup/terminal failures.
  `GET /api/v1/settings/worker` exposes policy and admitted count; new settings PATCH merges
  properties so fleet can manage just its own key. PUT/import retain replacement semantics.
- OOM diagnostics retain scope/slice limits and local counter deltas while scopes exist. A
  scoped victim counter confirms OOM but not the limiting cgroup; only correlated unprivileged
  kernel evidence attributes scope/shared-slice limits. Collected scopes, missing journals and
  sibling kills remain explicitly uncertain. Removed the unconditional advice to raise the cap.
  Confirmed OOM status, integration mapping, resumable sessions and partial output are retained.
- Added scheduler/settings, real process-lifecycle and cgroup-evidence regressions. Fleet has a
  delta-only policy (2) and running-server capability verification; release/deployment, Linux
  live checks and 24-hour observation remain rollout work. Memory reservations are deferred.
  Operator contract and validation details: `docs/agent-memory-scheduling.md`.

## Release 1.9.55 (2026-10-03)

- Opt-in per-task worktrees, configurable per-agent memory limits with explicit OOM reporting,
  and dependency updates that clear the new audit advisories (see the entries below).

## Dependency advisories cleared for the release gate (2026-10-03)

- Root: `@electron/get` overridden to ^5.1.0 (drops `got` → `http-cache-semantics`, no patched
  release); packaging verified with an empty Electron cache. UI: `vite-plugin-singlefile` replaced
  by `ui/vite-single-file.ts` (byte-identical output; dropped micromatch → braces). Mobile:
  brace-expansion/markdown-it overrides; braces and node-forge (no patched release, Expo
  build/CLI only) added to `scripts/audit-mobile.mjs` exceptions.

## Per-task worktrees for parallel FlightDesk work (2026-10-03)

- Problem: every job in an agent folder shares one key, so a repo's FlightDesk workload ran one
  job at a time. Delta, 14 days: 56 jobs waited > 30 min (max 579); ivy 87 (max 167).
- `agent.config` `"worktrees": true` (off by default): a job with `external_meta.task_ref` runs in
  `<repo>/.qalatra-worktrees/<task_ref>/<subfolder>` and is keyed `<folder key>#<task_ref>`.
  New `agents.worktrees` and `agent_jobs.run_cwd` columns; `server/worktrees.js` creates (fetch +
  detached `worktree add` from the resolved base), reuses, and removes (task close, 6-hourly idle
  sweep, `worktreeIdleDays` default 7). Identity/env stay on the bound folder. Failures are
  `launch_failed`, never a fallback to the shared folder. Tasks with a folder session finish in
  the folder. The agent scan skips `.qalatra-worktrees`.
- Needs in step: FlightDesk stage prompts must stop `git checkout <base>` (fails in a worktree);
  fleet slice memory must cover parallel runs. Rollout: delta's acmelabs-ai pipeline first, then
  store-core (nova/coda/piper) and ivy. Compare `started_at - created_at` and timeouts to the baseline.

## Per-agent memory cap and OOM reporting (2026-10-03)

- Problem: per-run `MemoryHigh=1G`/`MemoryMax=2G` were hardcoded. On delta, 5 kernel OOM kills in
  14 days hit FlightDesk pipeline runs during pnpm/Nx builds, and each showed up as `failed` with
  no error text because `memory.oom.group` took the agent down with the build.
- `agent.config` `memory_high`/`memory_max` and box-wide settings `agentMemoryHigh`/
  `agentMemoryMax` (folder over box over 1G/2G). Validated against systemd size syntax with max ≥
  high; invalid input is logged and falls back a layer. Launch diagnostics show the effective pair.
- OOM kills are detected at close (scope `memory.events`, or slice `oom_kill` rise + SIGKILL when
  the collected scope is already gone) and recorded as `terminated_by = 'oom'` with
  `failureKind: 'oom'` and an explicit result line. OOM-killed sessions are resumable.
- Fleet: slice sizing must follow the per-scope numbers (slice high ≥ 3 × per-scope high).
  Suggested first value for acmelabs-ai `agents/pipeline`: `2G`/`3G`.

## Release 1.9.54 (2026-09-28)

- SESSION_OP `state` reports forward Claude Bridge 0.1.18 resolved-approval history to
  FlightDesk (see the entry below).

## Resolved-approval history reaches FlightDesk (2026-09-28)

- SESSION_OP `state` forwards Claude Bridge 0.1.18's `resolvedApprovals`,
  `resolvedApprovalsCursor` and `resolvedApprovalsTruncated` verbatim, so FlightDesk can reconcile
  card pages answered in Claude. No `resolved_since` (FlightDesk dedupes by approvalId,
  questionIndex, seq); `resolvedApprovalsError` stays out. Absent on older bridges → omitted.

## Release 1.9.53 (2026-09-26)

- FlightDesk-bound tasks are always coding tasks, stay out of every owner-facing list, and
  close themselves once FlightDesk is finished with them (see the entry below).

## FlightDesk tasks stay in the Coding view and close themselves (2026-09-26)

- Problem: FlightDesk-bound tasks showed in the priority view (the dispatch path never set a type;
  only `agent.config` `coding: true` did, at launch — 9 of 15 were `task`), and they never closed
  (40 piled up since 2026-09-18, most pointing at DONE or deleted FlightDesk tasks).
- Any task with `orchestrator IS NOT NULL` is now `task_type='coding'`: set on create and every
  bind, backfilled at boot, and every owner-facing list also filters `orchestrator IS NULL`
  (today/priority, inbox, briefings, EOD triage, stale reviews, overdue, `get_todays_tasks`,
  project counts). The Coding view keys on `task_type='coding' OR orchestrator IS NOT NULL`.
- A bound task closes when FlightDesk's task is `DONE`/archived/deleted and no job is queued or
  running — checked on job end and by a 15-minute sweep (first run a minute after boot = the
  backfill). No write-back to FlightDesk; MCP `complete_task` no longer queues a sync entry for
  orchestrated tasks. A new dispatch on a closed task reopens the same task.
- Tests in `npm run test:flightdesk-dispatch` (section 14).

## Release 1.9.52 (2026-09-25)

- Packages native Claude approval reporting for FlightDesk, clearer client connection
  setup, and collapsed revoked-token history. Desktop remains free without account login.
- Includes the hosted/mobile improvements made since 1.9.51; mobile stays on runtime
  0.3.0. Matching FlightDesk approval handling is being released separately.

## Native Claude approvals reach FlightDesk (2026-09-25)

- Session state reads preserve Bridge's `needsHuman` flag and full `approval` card for
  FlightDesk, including when the transcript is unavailable. `requires_action` also normalizes
  older Bridge state responses to `awaiting_approval`; permission cards never count as idle.
- The existing SESSION_OP reporting path carries these fields without spending a model turn.
  FlightDesk's matching server change creates and reconciles the human question. Answering a
  card remains an explicit agent action through Bridge, guided by FlightDesk's central prompts.

## Revoked token history (2026-09-24)

- Settings → Instances keeps active and expired access tokens in the main list.
  Revoked tokens are retained in a collapsed “View revoked tokens” section with a
  count and revocation dates. Revoking a token moves it into that history after refresh;
  no token records or authentication behavior are changed.

## Native server setup guidance (2026-09-23)

- Expanded the existing mobile first-server screen with a numbered guide to finding a
  server URL and creating an access token, plus Cloud credentials guidance. The guide
  is also available when adding another server, where it starts collapsed.
- Clarified server-key versus account-password copy, corrected the Settings path and
  token placeholder, added accessible field labels, and trim pasted credentials before
  testing. Connection errors keep the form open; no purchase links were added.

## Hosted first-server setup (2026-09-23)

- Replaced the missing-server task error with a dedicated welcome screen before any
  task views mount. It explains how to find a Cloud server's credentials or create an
  access token in Desktop, with a URL/token form directly on the screen.
- Connect tests the server before saving and activating it; failed connections stay
  on setup with a recoverable message. Previously saved servers can also be selected.
- Desktop retains its implicit local server and bypasses this screen. Configured
  servers with connection failures retain the existing error/retry behavior.

## Website login destinations (2026-09-23)

- Added a visible Log in entry on the website, with a choice of the hosted Qalatra web app or
  the account portal for billing, teams, servers, and platform administration.
- Portal deep links retain their destination through login, including an already signed-in
  visit. Signed-out portal layouts check the session before preloading organization data,
  fixing the `/connect` server error. The web client's access screen now links to `/connect`.
- The choice happens before entering credentials; each destination uses its own existing
  sign-in/session. This does not introduce cross-site single sign-on or alter desktop/mobile.

## Account access screen spacing (2026-09-23)

- Stacked the access-screen actions with consistent gaps and full-width targets. The portal is
  the primary action, checking access is secondary, and switching accounts is a quiet action.
- Applied the same spacing to verification errors, corrected button typography, and reduced
  card padding on narrow screens. Account and subscription behavior is unchanged.

## Hosted client production launch and renewed iOS beta (2026-09-23)

- Published the hosted task client at `https://app.qalatra.com` as a separate Railway service,
  with valid HTTPS, API CORS, and the account gate. Portal billing/comp changes are deployed.
- Built iOS 0.3.0 (10), uploaded it to the existing App Store Connect app, and confirmed Apple
  processing is valid and internal beta testing is active. Pinned the app ID in EAS submit
  configuration. Prior 0.2.0 betas were confirmed expired.
- Desktop release tag: `v1.9.51`. Website changelog and remote-instance documentation now
  describe hosted/mobile account access. Full pre-publish checks and live unauthenticated browser
  smoke passed. Real account/device testing remains manual; no comp was silently granted.
- Operational IDs and DNS ownership verification gotcha are recorded in
  `docs/hosted-client-release.md`.

## Complete Connect account access in hosted and mobile clients (2026-09-22)

- Added a shared access controller: rechecks every minute and on foreground/focus, denies revoked
  seats immediately, bounds temporary service outages to five minutes after the last successful
  verification, and prevents stale requests from restoring a signed-out session. Cold starts
  require online verification. Backend changes no longer bypass the native gate.
- Clients use qalatra.com's new `accountEntitlements` query for assigned Connect/Cloud seats
  across memberships. The portal's org-scoped billing query is unchanged; the account query
  exposes no other members or billing details. Multiple plans cannot hide an eligible seat.
- Mobile is login-only: removed registration/portal links, added access refresh and sign-out,
  and corrected an invalid Expo SecureStore key prefix that prevented credential hydration.
- Added an explicit `ui` hosted build mode that always enables the gate, plus a tested nginx
  Docker image with health endpoint, SPA fallback, and cache headers. Desktop stays ungated.
- In the sibling qalatra.com repo, added audited, permission-protected permanent Connect comp
  grants to existing members and comp-pool revocation. Grants assign the seat atomically and
  never touch paid subscriptions or Cloud provisioning. No schema migration is needed.
- Validation: shared account/lifecycle/native-storage tests, mobile and portal typechecks,
  hosted build, Docker build/browser smoke, portal billing tests, and local iOS bundle export.
  The September 23 rollout is recorded above and in `docs/hosted-client-release.md`.

## Account/subscription release audit (2026-09-22)

- Audited the existing client gates and qalatra.com billing implementation against Railway and
  public API behavior. Saved findings and the release sequence in
  `plan/ACCOUNT_SUBSCRIPTION_RELEASE_AUDIT.md`.
- Confirmed remaining gaps: Connect-specific complimentary seats (existing comps provision
  Cloud servers), ongoing client access rechecks, organization/multi-plan handling, and hosted
  deployment. `app.qalatra.com` did not resolve; its account API preflight was rejected while
  `qalatra.com` was accepted. Shared account tests pass; authenticated checkout/device validation
  remains pending. No product code or production configuration changed in this audit.

## The folder's FlightDesk credential reaches the job (2026-09-20)

- Ivy canary follow-up: `.flightdeskrc` was used by the *poller* only. The job launched in the
  bound folder never saw it, and the `flightdesk` CLI inside the job finds a key by walking up
  from its cwd. The pipeline agent's first act is `cd` to the repo root — *above* the agent
  folder — so the walk landed on `~/.flightdeskrc` and every `turn end` / `plan submit` from
  inside the repo ran as the owner instead of the agent. Polling kept the promise "the credential
  is the folder's identity"; the job silently broke it. Recurs on every box we bind.
- `buildAgentEnv` (now exported, `server/workers.js`) layers `FLIGHTDESK_API_KEY` /
  `FLIGHTDESK_API_URL` from the folder's rc (`flightdeskRcEnv`) on every job in a bound folder —
  heartbeats and manual runs included, since the pipeline heartbeat is exactly the job with no
  `external_meta`. The CLI honours those over every file lookup, so cwd no longer matters. Not
  gated on the kill switch: a bound-but-unpolled folder still has one identity.
- Precedence, decided: rc beats `agent.config.env` and `settings.agentEnv` (the file is the
  binding; a stale client-repo config must not re-identify a folder). `externalEnv` now refuses
  those two names too — a dispatch payload could otherwise swap the job's identity from outside.
- **1.9.50 amendments from the fleet review of 1.9.49.** The rc was assigned *after* the
  `agent.config.env` expansion loop, so the fleet's planned
  `"CLAUDE_MCP_FLIGHTDESK_AUTHORIZATION": "Bearer ${FLIGHTDESK_API_KEY}"` expanded to `Bearer `
  (the fleet reverted that line minutes before the updater rolled). It is now applied before the
  loop and again after: referenceable, still authoritative. And `organizationId` from the rc was
  dropped — the CLI never opens the folder file once the key comes from env, so the org scope was
  silently lost; it now travels as `FLIGHTDESK_ORGANIZATION_ID` (also refused from
  `external_meta.env`).
- 11 cases in `npm run test:flightdesk-dispatch`. Plan:
  `plan/FLIGHTDESK_FOLDER_IDENTITY_IN_JOB_ENV.md`. Verify on ivy from inside the repo checkout
  *as a job* (`flightdesk whoami` must be the Ivy agent user); a hand-run shell proves nothing.
  Fleet follow-up: map `CLAUDE_MCP_FLIGHTDESK_AUTHORIZATION` from the same key.

## Ivy canary: first FlightDesk dispatch end to end (2026-09-18)

- First real dispatch on the bound `portal/agents/pipeline` folder: requested 19:16:18Z,
  acknowledged on the next 30 s tick (19:16:33), running 19:17:04, `turn end done` from the agent
  itself through the folder's `.flightdeskrc` at 19:17:13 (task → REVIEW), Qalatra's `DONE`
  report 19:17:16. No cloud session opened. Qalatra's side matched: job bound by `external_ref`,
  task bound by `orchestrator_ref`, `FLIGHTDESK_*` env present, `preamble_version` 1.
- Broken-key path verified on the box: `rejectedAt` within one tick, `Unauthorized` surfaced,
  self-recovered at the 5-minute retry with no restart.
- One operator nit from that test: "Poll now" ran the same tick and so honoured the 5-minute
  backoff; it now bypasses it (`pollNow`), because the person pressing it has just fixed the key.
- Also learned: the fleet role binds the folder on Qalatra's side but FlightDesk's own
  `AgentBinding` still has to be created *as the agent* — `flightdesk agent-bind --path <folder>
  --box <id>` run from inside the folder, where the cwd-first rc supplies that agent's key.
  Without it FlightDesk refuses dispatches with "Choose a connected agent". Added to the runbook.

## A stopped cloud session asking for a migration is detected (2026-09-18)

- @justinhandley [flagged a gap](https://github.com/pirateandfox/qalatra/commit/76c7a501f8922aa713350011122b941e15132b90). The per-repo monitor reads the cloud session's transcript with
  judgement, so "I need the migration run and pushed before I can continue" gets the local
  agent to pull, migrate, regenerate, push and inject "continue". In the new model that turn is a
  `CUSTOM` FlightDesk dispatches when a `SESSION_OP state` reports `lastTurnEndsWithQuestion`,
  and Qalatra implemented that as "last line ends with `?`" — so the most common ask, an
  imperative with no question mark, would have fallen through to the 4 h ceiling, which
  surfaces but never re-dispatches.
- `turnEndsWithQuestion` now also matches request phrasing in the closing paragraph (please /
  I need / let me know / waiting for / blocked on / run the migration / before I can continue…),
  and `state` reports a `sessionIdle` boolean (ready + worker idle + last word the assistant's;
  `unknown` is never idle) for FlightDesk to key on directly. The migration turn itself is
  unchanged: same folder, same command, same permissions — only the trigger differs.

## SESSION_OP matches FlightDesk's shipped shape (2026-09-18)

- FlightDesk merged its orchestration streams (#115–#118, CLI 0.5.0). Checked Qalatra's poller
  against the real code rather than the plan: two mismatches would have broken `SESSION_OP` on
  first use. FlightDesk stores the op spec in `sessionOp` and the *rendered* inject text in the
  request's own `prompt`; the parser only looked inside the spec, so every inject would have
  failed with "requires a rendered prompt". And FlightDesk's report schema is `optional()`
  strings — `null` is rejected — so a `state` read with no transcript (`lastTurnAt: null`) would
  have been refused. Both fixed; reports are compacted before sending. Test now uses
  FlightDesk's real request shape.
- Confirmed unchanged: `userDispatchRequests` (the `since` arg is nullable), `qalatraJobId`
  accepted as a legacy alias for `agentJobId`, `REQUESTED → DONE|FAILED` for `SESSION_OP`,
  `resumeSession`/`taskUrl`/`preambleVersion` on each request, the CLI's outbox file format,
  and that FlightDesk's prompt *expects* Qalatra to append `## Answers` (D16).

## FlightDesk dispatch poller and the external-orchestration surface (2026-09-17)

- FlightDesk becomes the team-facing surface and the orchestrator for agent work: it decides
  *when* an agent runs and records that as a dispatch request; Qalatra polls, runs, and reports.
  Pull-only — nothing calls into a box — and the poller is code on the 30 s tick, so the
  15-minute watcher agent that discovered work by reading everything is no longer needed. Design
  record: `flightdesk/docs/2026-09-17-orchestration-plan-shared.md` (D1–D28).
- **Generic core, FlightDesk-neutral:** `queueExternalJob` stores an orchestrator's prompt
  verbatim and is idempotent on `agent_jobs.external_ref`; `external_meta` carries the
  orchestrator's name, kind and env to inject (`externalEnv`, reserved `QALATRA_*` refused);
  `resume_session = 0` starts a turn on a fresh session; `tasks.orchestrator`/`orchestrator_ref`
  say who drives a task, distinct from `source`/`source_url`. `workers.js` gains `onJobStarted`,
  `onJobFinished` (with `diagnostics.kind ∈ error | timed_out | orphaned | launch_failed |
  dependency_down` and `resumable`) and `orphanedAtBoot`; every launch-failure path now goes
  through `finishAgentJobSafely` so hooks fire. `resetStuckJobs` returns what it orphaned. The
  previous-session lookup breaks same-second ties on rowid so the latest session always resumes.
- **Integration, opt-in per folder:** `server/integrations/flightdesk/` — `.flightdeskrc` in an
  agent folder (`apiKey`, optional `apiUrl`) binds it; no home-directory fallback, since one
  credential per folder is the identity FlightDesk assigns to. The dispatcher dedupes by dispatch
  id, creates and binds one Qalatra task per FlightDesk task, consumes answers server-side for a
  `RESUME` and appends an `## Answers` block, orders `RESUME`/`ANSWER` before older kinds on one
  task, skips blocked tasks, and walks FlightDesk's status ladder (`ACKNOWLEDGED → RUNNING → DONE
  | FAILED`) treating "already past that" as success, so lost acks and restarts reconcile on the
  next poll. Finish reports carry an 8 KB result tail, full length, diagnostics and `resumable`.
  A rejected credential retries every 5 min. `GET /api/v1/integrations`,
  `POST /api/v1/integrations/flightdesk/poll`. Off with `settings.flightdeskEnabled = false`.
- **Session operations without an agent (`SESSION_OP`, D28):** `server/session-ops.js` is a
  generic claude-bridge client (MCP over HTTP on `localhost:7878`) for inject / state / archive /
  create_pr. The FlightDesk dispatcher executes `SESSION_OP` requests inline on the tick — no job,
  no tokens: `inject` needs a `templateId` and is `DONE` only when the bridge verified delivery to
  the intended session; `state` adds `lastTurnEndsWithQuestion` from the transcript; every op is
  recorded in the new `external_ops` ledger so a re-delivered request is answered, not re-run; ops
  are deferred while a job holds the folder; an unreachable bridge or "Chrome not connected" is
  `dependency_down`. Verified against the live daemon on this Mac.
- **Outbox replay (A9):** each poll replays `<folder>/.flightdesk-outbox/*.json` (raw GraphQL the
  CLI failed to send) in order — sent files deleted, FlightDesk rejections moved to `failed/`,
  transport failures kept.
- Settings → Integrations shows each bound folder's last poll, last success, errors, and counts,
  with a Poll-now button.
- `scripts/test-flightdesk-dispatch.mjs` drives `db-worker.js` as a worker thread with a fake
  FlightDesk that enforces the real transition rules: 48 assertions across queue, re-delivery,
  lifecycle, lost ack, timeout, blocked, RESUME answers, ordering, `resume_session`, restart
  orphans, ghost acks, 401, session ops (verified/unverified/no template/deferred/bridge down/
  ledger replay), and outbox replay.

## One job at a time per agent folder (2026-09-17)

- `getQueuedJobs` returned queued jobs in `created_at` order with no regard for what was already
  running or for what else was in the batch. Two follow-ups queued on one task, or a backlog
  arriving together after a restart or outage, ran concurrently — and every job in a folder shares
  that folder's working tree, so a pipeline's migration path (`git checkout`, installs, reading the
  tree back) collided with itself.
- Jobs now serialize per **concurrency key**: `agent.config` `concurrency_key`, defaulting to the
  agent folder. A key with a running job is not offered; within a batch only the oldest queued job
  per key is returned; ties on `created_at` (second resolution) break on rowid. A folder missing
  from the `agents` table still serializes on its own path. Resume lookup is unchanged.
- Surfaced by the FlightDesk-orchestration design review (`flightdesk/docs/2026-09-17-orchestration-plan-shared.md`,
  8.10/D20), where a backlog landing in one poll is the normal restart case, but it is a standalone
  fix. `scripts/test-job-concurrency.mjs` drives `db-worker.js` as a real worker thread.

## Detail reads no longer carry the plan or the log by default (2026-09-15)

- A per-box usage report attributed roughly half of agent spend to Qalatra tool results: a pipeline
  orchestrator runs hourly and every pass calls `get_task` (full plan text), `list_agent_jobs`, and
  `get_agent_job` (the complete job output), and each blob then sits in that session for its
  remaining life. The earlier `fields` work covered the list tools; the two detail reads still
  returned everything.
- `get_task` now returns every column except `description`, `ai_context` and `notes`, with the
  omitted sizes under `omitted` so a caller can tell a 10k plan from an empty one. It accepts the
  same `fields` projection as the other reads; `fields="description"` or `"*"` fetches the text.
  On the dev database's largest task: 12,787 → 1,370 bytes.
- `get_agent_job` returns the last 2,000 characters of `result` with a `[…] N earlier characters
  trimmed` marker and a `result_length`, since the agent's summary and any error sit at the end.
  `result_chars` adjusts the tail; `0` or `fields="*"` returns it whole.
- `list_agent_jobs` pages 10 rather than 20 and takes a `status` filter (`"queued,running"`), so a
  poller asks for the jobs it cares about instead of paging through finished ones.
- These are server-side defaults, so every agent on every box benefits without an agent change.
  Covered in `scripts/test-field-select.mjs`.

## Resumed agents receive only the new turn (2026-09-09)

- Claude and Codex restore the earlier transcript provider-side when Qalatra resumes a session, but
  Qalatra also used `job.user_message || job.prompt` for the new turn. A run without an explicit
  user message therefore replayed `job.prompt`, which contains the task description and every task
  note. Repeated pipeline dispatches made that single argument grow without bound until Linux could
  reject the spawn with `E2BIG`, before the agent CLI executed anything.
- Resumed task jobs now send only the explicit user message. Manual or scheduled re-runs without a
  new message receive a short instruction to continue and inspect the live Qalatra task and notes
  for updates. Fresh sessions still receive the complete initial prompt, preserving their context.
- Regression coverage constructs a large accumulated prompt and proves neither explicit follow-ups
  nor message-less resumed runs replay it.

## MCP context and agent-usage efficiency is measurable by default (2026-09-08)

- A Claude context report attributed roughly half of one server's agent usage to Qalatra, but the
  server had no per-tool evidence to distinguish definition overhead from large results. MCP now
  emits one-line JSON metrics for `tools/list` and every call: tool name, duration, argument/result
  byte counts, result count, and error code. It deliberately never logs arguments or results.
- `search_tasks`, `get_tasks_by_agent`, `list_agent_jobs`, and `get_agent_job` now return compact,
  operationally useful fields when `fields` is omitted. Callers can still request any projection or
  explicitly pass `fields: "*"` for the complete record. On the current development database this
  cuts representative 20-row payloads by 82% for task search and 89% for agent-job listing.
- MCP result JSON is compact rather than pretty-printed. The initialization response includes short
  server instructions that help Claude Tool Search discover Qalatra without eagerly loading every
  definition. Long status descriptions and repeated projection guidance were tightened as well.
- Claude and Codex runtime consumers retain provider-reported input/output/cache token counts on
  each completed job as `usage`, plus the number of Qalatra MCP tool calls visible in their event
  stream. Partial Claude usage survives a timeout once an assistant event has arrived. The storage
  is forward-compatible JSON, and list/detail tools expose parsed objects rather than JSON strings.
- A separate restricted MCP profile was deliberately not added: it duplicates surface/configuration
  management, while Tool Search already defers definitions and the result-size fixes benefit every
  caller.

## Agent timeouts reap the systemd scope, including escaped tool processes (2026-09-07)

- The independent watchdog killed an agent's detached process group, but Claude Code starts Bash
  tools as their own process-group leaders. A tool that called `setsid`, reparented, or double-forked
  could therefore survive the timeout while remaining charged to its transient systemd scope.
  One leaked `ugrep` kept Delta's shared `qalatra-agents.slice` above `MemoryHigh` for 20.5 hours;
  40 subsequent jobs stalled in cgroup reclaim and hit their exact 30-minute limits without output.
- Linux/systemd launches now have deterministic `qalatra-agent-<job-id>.scope` names. The watchdog
  and server shutdown path kill every process in that scope through systemd, while retaining the
  process-group/tree fallbacks for non-systemd POSIX hosts and Windows. The scope name is decided
  before spawn, so cleanup does not depend on `/proc/<agent-pid>` still existing at timeout.
- Every transient scope also receives `MemoryHigh=1G`, `MemoryMax=2G`, and `OOMPolicy=kill`.
  Reclaim pressure is contained and throttled at the individual run first; a runaway that reaches
  the hard ceiling has its whole scope terminated instead of consuming the shared slice indefinitely.
- The watchdog regression test starts a `setsid sleep` outside its agent's process group, triggers
  the deadline, and verifies both the escaped process and collected scope are gone. It runs when a
  systemd user manager is available and skips only that Linux-specific case elsewhere.

## macOS 25.6 release signing uses the correct keychain password (2026-09-07)

- The `v1.9.40` macOS build exposed an electron-builder bug that macOS 25.5 tolerated and 25.6
  rejects: `security set-key-partition-list -k` received the imported `.p12` password instead of the
  randomly generated temporary keychain password, so signing stopped at `SecKeychainUnlock` before
  the certificate or notarization step.
- electron-builder 26.16.1 contains the upstream v26 backport that threads the correct keychain
  password into that command. Qalatra now requires that patched release so hosted macOS builds work
  on the current GitHub runner image.

## Argv-form agent commands remove template shell quoting (2026-09-16)

- The structural follow-up to the 2026-09-05 quoting mitigations. `agent.config` `command` may now
  be an argv array. It is spawned with no shell: each element is one argument and placeholder values
  (`{title}`, `{description}`, `{spec_file}`) are spliced in verbatim — newlines intact, nothing
  quoted — so there is no shell quoting for an author to get wrong. The login shell still supplies
  the user's `PATH` via `-i -l -c '"$0" "$@"'`, which hands the argv through without re-parsing.
  Prompt-mode agents use the same wrapper (previously `${bin} "$@"`, which broke on a `bin` with a
  space) and accept the array form too, which fixes the whitespace split for base flags with spaces.
- Shell-string commands are unchanged so no fleet config has to move; the fleet's `execute-plan`
  still depends on `$(…)`, `cd`, `&&`. Every run now also gets `QALATRA_TITLE`,
  `QALATRA_DESCRIPTION`, `QALATRA_TASK_ID`, `QALATRA_JOB_ID` and, when the command references it,
  `QALATRA_SPEC_FILE` in its environment, so a shell string can keep its shell features and write
  `"$QALATRA_DESCRIPTION"` instead of splicing the value into the command text. Title and description
  are capped at 64 KiB in the environment so a huge description cannot become an E2BIG spawn failure
  for an agent that never asked for it. The unsafe-quote launch warning now points at both
  alternatives. The `agents` table stores an array command as JSON.
- Launch diagnostics report `command mode: template (argv)` / `template (shell)` / `prompt`, and
  render argv commands shell-style so the secret-redaction patterns still apply. Coverage in
  `scripts/test-worker-command-templates.mjs`; verified end-to-end through the real zsh wrapper with
  `$(…)`, backticks, mixed quotes and a multi-line description.

## Template-command quoting hazards are visible at launch (2026-09-05)

- Template substitution already shell-quotes task titles and descriptions and correctly consumes an
  author's exact `'{description}'`, `"{description}"`, `'{title}'`, or `"{title}"` wrapper. The bare
  placeholder compatibility fallback could also fire inside an author's still-open quote when text
  was appended before the closing quote. That produces nested shell quoting and can truncate a
  multi-word cloud-agent prompt to its first bare word.
- Launch now warns with the job id when the bare fallback sees a quote immediately before the
  placeholder without the same quote immediately after it. Exact quote-delimited and genuinely bare
  placeholders remain supported unchanged.
- Failed-job launch diagnostics now include the sanitized resolved template command alongside the
  sanitized command template, making the actual shell input available without reconstructing it by
  hand. Regression coverage is in `scripts/test-worker-command-templates.mjs` and `ci:server`.

## Agent timeouts are independent of the server event loop (2026-09-02)

- Both `timeout_minutes` and `idle_timeout_minutes` were `setTimeout` callbacks on Qalatra Server's
  own event loop. If output parsing, GC pressure, or another synchronous path froze that loop, the
  callback intended to stop the offending job could not run. The configured 60-minute boundary was
  therefore only a boundary while the server was healthy.
- Every running agent now has a small worker-thread watchdog in `server/agent-watchdog.js`. Its
  independent event loop owns both deadlines and directly kills the agent's detached process group
  (`taskkill /T /F` on Windows); output activity is timestamped and sent to it to reset the optional
  idle deadline.
- The watchdog stores `wall-clock` versus `idle` in a `SharedArrayBuffer` before signalling the
  process. When Qalatra's main loop eventually resumes, it reads that atomic state synchronously and
  persists `timed_out` / `terminated_by = 'timeout'` exactly as before — no race with queued IPC or
  child-close events. Failure to create the watchdog fails the job closed rather than silently
  running it without a safety boundary.
- `scripts/test-agent-watchdog.mjs` deliberately occupies the main event loop past both deadlines
  and proves the independent watchdog still records the reason and kills the process. It also covers
  idle activity reset and cancellation, and is wired into `ci:server`.

## Release-gate dependency maintenance (2026-09-02)

- Refreshed lockfile-resolved UI build dependencies to `@humanfs/node` 0.16.8 and `browserslist`
  4.28.8 after new moderate/high advisories entered the release audit.
- Refreshed the mobile lock's compatible patch releases, including Expo Metro 56.0.2 / Metro 0.84.5
  and `browserslist` 4.28.8. The remaining three advisories are the existing, narrowly documented
  exceptions in `scripts/audit-mobile.mjs`; no mobile artifact is published by this release.
- Hardened the MCP API-lock lifecycle test after a loaded GitHub runner took longer than its fixed
  500 ms startup sleep. It now waits up to five seconds for the actual `EADDRINUSE` retry log, using
  the test suite's existing bounded predicate helper.

## Agent timeouts kill the whole process tree (2026-08-31)

- A timeout called `proc.kill('SIGKILL')` on the tracked pid. That pid really is the agent — the
  login shell `exec`s through to it — but the agent's *own* children were reparented and survived.
  Reproduced with a shell → agent → tool-subprocess tree: killing the pid left the tool subprocess
  running. For a coding agent that is a `npm test`, a build, or an MCP server continuing unsupervised
  after Qalatra has already reported the job dead and freed the slot.
- Agents now spawn `detached: true` (POSIX), so each run gets its own process group, and timeouts
  call `killProcessTree`, signalling the negative pid to reach every descendant. Windows has no
  equivalent to signal, so it shells out to `taskkill /T /F`.
- Detaching escapes the signal a service manager sends to Qalatra's own process group, which would
  have traded one leak for another: a service restart would strand live agents. `shutdown()` in
  `server/index.js` now calls `killRunningAgentProcesses()` over a tracked set of live runs.
- Verified: prompt-mode and template-mode trees are both fully reaped, the `close` event still fires
  after a group kill (so the job lifecycle completes rather than hanging), a real Claude agent runs
  normally with no controlling terminal (no tty/job-control noise on stderr), and the kill-then-resume
  cycle still works end to end through the production path.

## Agent slice isolation refuses to run unbounded (2026-09-01)

- The fleet role's assert only fires on a host that *enables* the slice. A host that never enables it
  is silently unprotected — and that is exactly the state every host is in before this rolls out, so
  the assert cannot cover the dangerous case. Shipping the code first would have moved agents out of
  the server's capped cgroup into an uncapped auto-created slice: the MCP endpoint protected, but a
  runaway agent completely unbounded, which is worse than not doing this at all.
- `agentLauncher()` now checks that `qalatra-agents.slice` has a finite `MemoryMax` and falls back to
  the previous spawn when it does not. Placement without limits is strictly worse than staying put,
  so the code declines it rather than depending on deployment order.
- The check is not cached, so the fleet installing the slice takes effect on the next job without a
  server restart, and removing it reverts the same way. Verified on a box across all four states:
  slice absent, present-but-unbounded, installed with limits, and limits removed again.
- Also verified: an implicitly created slice (`Transient=no`, empty `FragmentPath`) does not shadow a
  later on-disk unit file — after `daemon-reload` the fragment path moves to the file and its limits
  apply. A leftover from earlier probing on a box is therefore harmless.
- Measured agent footprint for sizing: a real `claude -p` agent is 254–347 MB resident, not the
  ~85 MB a bare node process suggests, so three concurrent agents are ~1 GB at steady state.

## `ai_context` is capped, and append/prepend is settled (2026-09-01)

- The other half of the same platform report as the `fields` projection below. `fields` lets a
  disciplined caller skip `ai_context`; it does nothing for one that legitimately wants it, and
  nothing about the growth itself. `appendAiContext` was unbounded, so the pipeline's 15-minute
  heartbeat put ~96 entries a day onto one daily monitor task — the cap gets breached again no
  matter how compact the `description` is kept.
- `capAiContext` in `server/task-logic.js` now keeps the newest **50 entries / 8k characters**
  (whichever binds first) and replaces what it drops with a visible `[…] N earlier entries trimmed`
  marker. It is applied inside `appendAiContext`, the single funnel every write goes through (MCP
  tools, the REST worker, briefing, triage), so no surface can bypass it.
- **The ordering contradiction had to be settled first.** The code appends (newest last, enforced by
  bug C24's parity test), but `update_task`'s own tool description said *"ai_context is prepended"*
  and *"New note to prepend"* — so agents were told newest-first while reading oldest-first. A cap
  written against the documented order would have trimmed the newest entries. The descriptions are
  now corrected to match the code, and they state the cap.
- Entry boundaries are day stamps at line start, not newlines, so a multi-line note stays one entry
  rather than being shredded into fragments by the trim. A prior marker's count is carried forward
  into the new one instead of markers stacking, so the number is a running total. One entry always
  survives even if it alone exceeds the char budget — erasing it would destroy the newest context,
  which is the one thing the caller definitely wants.
- The marker is bracketed like an entry so `DetailPanel`'s thread renders it (in the date column as
  `…`), but is not date-stamped, so re-parsing never mistakes it for one.
- Covered by `scripts/test-ai-context-cap.mjs`, wired into `ci:server`.
- Deliberately not done: §4 of the report (truncating `description`/`ai_context` in list responses
  by default). It changes existing behaviour for every caller; `fields` plus this cap should make it
  unnecessary.

## `fields` projection on MCP read tools (2026-08-31)

- Every read that matched a task returned its full `description` and `ai_context`. Both are freeform
  and `ai_context` is append-only by design, so response size grew without bound and had nothing to
  do with the query. Past the MCP output cap the call *fails* rather than truncating, so a status
  read that cost nothing 99 times failed the 100th because of an unrelated task's history — observed
  at 55,658 and 56,237 characters for a single matched task, from a caller that wanted about ten
  scalar fields.
- `search_tasks`, `get_tasks_by_agent`, `list_agent_jobs` and `get_agent_job` now accept `fields`.
  Measured against the dev database: `search_tasks` 2,794 → 256 bytes, `list_agent_jobs` 5,326 → 297.
- `get_agent_job` was the other half of the same report — a failed job's error could not be read
  without dragging its prompt through the cap. Its description now points at
  `fields="id,status,result,terminated_by"` for exactly that.
- `id` is always included: a row the caller cannot then address is not actionable. An unknown field
  throws and names the valid columns rather than being dropped — silently ignoring a typo returns
  results that look complete while missing the column the caller was counting on.
- Found while testing: `mcp/db.js` mirrors the `agent_jobs` migrations but had not been given the
  new `runtime` column, so an MCP-first open of a fresh database would lack it. Added.
- Covered by `scripts/test-field-select.mjs`, wired into `ci:server`.

## Agents run in their own cgroup slice (2026-08-31)

- Qalatra Server, its MCP child, tmux sessions and every agent shared one cgroup. `memory.high`
  throttles reclaim across the whole cgroup and cannot tell the hog from its neighbours, and because
  it throttles allocation so hard a runaway never climbs the rest of the way to `memory.max` — so
  nothing kills it. It stalls and takes the MCP endpoint with it. That is how nova (a 5.6 GB `ugrep`)
  and ivy (an uncapped `nx run-many`) both stalled with `:3457` timing out while the boxes looked
  healthy. Confirmed live: nova's server cgroup held the server, the MCP child, an agent's `claude`
  and a whole tmux session under one 6 GB limit.
- Agents now spawn through `systemd-run --user --scope --slice=qalatra-agents.slice`. Only the
  spawner can do this — cgroup membership follows process ancestry, so Ansible cannot move an agent
  into a slice. The launcher is probed rather than platform-detected, following `ensureTmuxServer()`:
  macOS, non-systemd Linux and no-user-manager fall back to the previous spawn unchanged.
- **The brief's main risk turned out not to exist.** It flagged that under `--scope`, `proc.pid`
  would be systemd-run's pid, breaking the negative-pid group kill, and recommended `--unit=` naming
  plus a `systemctl stop` kill path. Measured on nova instead: `--scope` *execs through*, so the
  tracked pid is the agent's own shell and still leads its process group. A shell → agent →
  tool-subprocess tree had three cgroup members before the kill and zero after, via the existing
  `killProcessTree` unchanged. No `--unit=` naming and no scope-stop path were needed, which removed
  a whole step and its coupling to the shutdown sweep.
- An early probe appeared to show a survivor; that was an artifact of `pgrep -f` matching a marker
  that every ancestor's argv also contained. Re-measured against the scope's own `cgroup.procs`.
- Fleet half in `qalatra-fleet` `roles/mcp_hygiene`: a `qalatra-agents.slice` unit with per-host
  memory limits. Off by default and promoted per host, matching the reaper — an unknown `--slice=` is
  auto-created transient with *no* limits, so without this the code places agents correctly and
  contains nothing.
- Launch diagnostics now report the active launcher, or "none (agents share the server cgroup)".

## Streamed agent output: killed jobs stay resumable (2026-08-31)

- Agent stdout is now consumed **incrementally** instead of buffered and parsed at exit. Adapters
  expose `createConsumer() -> { push, finish }` in place of `parseOutput(stdout)`.
- **The point:** `claude --output-format json` only emits at exit, so a SIGKILLed job lost its
  session id and the work could not be continued. Claude's stream-json carries `session_id` on every
  event (verified — even the first, a `rate_limit_event`), so the id lands within moments of launch.
  Confirmed end-to-end: a job SIGKILLed 9 s in resumed cleanly and the agent still knew its original
  task. Codex already had this via `thread.started`.
- Claude prompt-mode now spawns `--output-format stream-json --verbose` by default;
  `"stream": false` in agent.config falls back to the old single-blob form with no code change.
  Template-mode commands never stream.
- Timeouts became their own terminal status **`timed_out`** with `terminated_by = 'timeout'`,
  following the `orphaned` precedent, so Qalatra's own resource limits stop inflating agent failure
  counts. The resume lookup in `getQueuedJobs` now accepts `done` **or** `timed_out`, which is what
  makes the recovered session id actually usable — without it the id would be stored but dead.
- Timed-out results now lead with the limit that was hit, note the resumable session, and include
  whatever partial output the agent had produced.
- New opt-in `idle_timeout_minutes`: kill after N minutes with *no output*. A wall clock can't tell a
  productive 50-minute run from one wedged after 90 seconds; streamed events can. Off by default
  because a single long tool call legitimately emits nothing for a while.
- **Memory.** The old `stdout += d` was unbounded, and stream-json is far more verbose — this would
  have made it much worse. Consumers now retain only a session id, the final result and a 64 KB tail;
  stderr is capped at 256 KB and whole-output buffering at 5 MB.
- Fallback rule worth remembering: for a streaming runtime the raw tail is JSONL *machine noise*, so
  it is only used as the result when **nothing** parsed (a plain-text launch error). Once events have
  flowed, an unparsed run yields an empty result and the stderr/timeout notice explains it.
- UI: jobs record which runtime ran them (new `agent_jobs.runtime` column, set at run time so history
  survives a config being retargeted) and show it as a badge. Added a `timed_out` state to the task
  row and detail panel. The three "Resume session" buttons hardcoded `claude --resume` for every job
  — they now emit `codex resume <id>` for codex jobs.

## Provider-neutral agent runtimes + timeout default (2026-08-31)

- **Runtime adapters.** Prompt-mode agent jobs were hard-wired to Claude Code's CLI contract in three
  places: the argv (`-p`, `--output-format json`, `--resume`), the parsed output shape
  (`result` / `session_id`), and the session-id resume model. `docs/capabilities.md` already advertised
  `provider_support: ["claude", "codex"]`, but line 196 says it is informational in Phase 1 — nothing
  in the runner read it.
- New `server/agent-runtimes.js` holds one adapter per runtime, each supplying `buildArgs()` and
  `parseOutput()`. `server/workers.js` dispatches on a new optional `"runtime"` field in
  `agent.config` (`claude` | `codex` | `raw`). Everything else in the pipeline — env, spawn, timeout,
  output rules, job lifecycle — was already provider-neutral and is untouched.
- Back-compat: absent `runtime` resolves to `claude`, so all 96 existing configs behave exactly as
  before. Template-mode commands (the 28 with `{spec_file}`/`{description}`/`{title}`) still run
  verbatim and keep the lenient parser they relied on. An unknown runtime name logs a warning and
  falls back rather than failing the job.
- **Codex specifics, verified against codex-cli 0.151.0 rather than assumed.** The prompt is
  positional (codex's `-p` is `--profile`, not print), `--json` emits JSONL, and the session id
  arrives in the first `thread.started` event — so unlike Claude's end-of-run JSON, a killed codex
  job still yields a resumable id.
- `codex exec resume` accepts only a subset of `codex exec`'s flags and clap-errors on the rest, so
  forwarding a config's flags blindly failed every resumed turn with exit 2. Caught by an end-to-end
  spawn test, not by unit tests. The adapter now filters unsupported flags on resume and logs what it
  dropped; dropping degrades toward codex's default sandbox, never toward more access.
- Launch diagnostics are runtime-aware — a failed codex agent no longer dumps only Claude config
  paths — and `CODEX_HOME` / `CODEX_API_KEY` / `OPENAI_API_KEY` joined the sanitized env-marker list.
- Removed the now-duplicate `parseAgentOutput` from `workers.js` (nothing imported it; the claude
  adapter owns that logic).

## Agent job timeout default raised off 15 minutes (2026-08-31)

- `server/workers.js` defaulted every agent job to a 15-minute SIGKILL when its `agent.config` had no
  `timeout_minutes`, so unconfigured agents were killed mid-run and recorded as failures.
- New default is **60 minutes**, flat. An earlier pass split this 180/60 on the `coding` flag, but the
  flag turned out to be anti-correlated with the intent: the only agents with `coding: true` and no
  explicit timeout are `flightdesk register` dispatch commands that return in seconds, while the
  long-running local `claude` agents don't set it at all. 60 sits just above the 45 that every
  deliberately-configured agent here settled on, and a hung job holds one of only 3 concurrency slots
  for the whole window.
- The timeout message now names the limit that was hit and points at `timeout_minutes`.

## v1.9.36 — MCP child generation ownership and orphan remediation (2026-08-26)

- Tethered the parent-managed MCP process to Qalatra Server with an IPC channel. A parent death now
  closes that channel and forces the MCP child to exit even after OOM `SIGKILL`, preventing a stale
  generation from retaining port 3457.
- Moved MCP startup behind the API port's single-instance lock. A duplicate API generation that
  loses port 3456 can no longer spawn an unauthoritative MCP child before detecting the conflict.
- Added a child-to-parent listening acknowledgement. `/health` is now non-2xx until the exact MCP
  child owned by the current server generation confirms its bind; it reports PID, readiness,
  restart counts, consecutive startup failures, and the last error.
- Parent-managed bind failures now exit immediately and are retried with bounded exponential
  backoff. Five consecutive failures fail the server process visibly instead of preserving a
  silent stale endpoint. Standalone MCP retains a bounded five-attempt compatibility window.
- Graceful shutdown cancels restart timers, waits for the MCP child, disconnects it if needed, and
  finally uses `SIGKILL` as a bounded backstop. Regression coverage exercises parent `SIGKILL`,
  graceful shutdown, MCP port squatting, red health, and the API-before-MCP ownership lock.
- Added `scripts/remediate-orphaned-mcp.sh` for one-time Linux fleet cleanup after upgrading. It
  stops the service, targets only the checkout's exact MCP entry path, frees the port, restarts,
  and verifies the sole ready MCP PID is parented by the current Qalatra Server.

## Fleet dispatch and metrics health checks (2026-08-26)

- Closed the pipeline's `reachable != can act` gap. Claude Bridge now exposes a non-destructive
  `claude_session_create_preflight` that uses the real create-path navigation to reach the blank
  Code composer and verifies the repository control without creating a session. The Ivy code
  orchestrator requires that proof after its sidebar read/warm check and aborts with a distinct
  create-path alert if it fails; `claude_sessions_list` is explicitly logged as read-path only.
- Removed the fleet metrics reporter's false-success path in both qalatra.com provisioning
  generators. The reporter now logs every HTTP status and exits nonzero on transport or non-2xx
  responses, so systemd records failures. The live Ivy reporter was remediated in place and
  verified with an accepted 204 plus a rejected unauthenticated canary that returned curl 22.

## v1.9.35 — MCP session recovery after restart (2026-08-10)

- An unknown MCP session id now returns `404` on POST, GET, and DELETE instead of `400`, which is
  the status Streamable HTTP defines as "re-initialize". Sessions live only in memory, so every
  release restart invalidated them and clients reported an error rather than reconnecting.
- A missing session id on a non-initialize request still returns `400`; DELETE of an already-gone
  session returns `404` because that is the caller's desired end state.

## v1.9.34 — August dependency advisory sweep (2026-08-10)

- Cleared the newly published root and UI advisories with patched in-range releases, including
  Electron 41.10.4, DOMPurify 3.4.13, js-yaml 4.3.1, Hono 4.13.1, fast-uri 3.1.5,
  ip-address 10.5.0, nanoid 3.3.18, and the patched 1.x/2.x/5.x brace-expansion lines.
- Updated Expo 56 within its supported release line and cleared every actionable mobile advisory.
  Metro still depends on image-size, whose two high-severity infinite-loop advisories have no
  patched release. That parser runs only against trusted repository assets during mobile builds,
  not remote input in the app. The mobile audit keeps a narrow two-GHSA exception and will fail on
  any other advisory; remove the exception as soon as Expo/Metro takes a patched image-size.
- Rebuilt the shipped Markdown editor bundle so its embedded DOMPurify copy receives the fix.

## v1.9.34 — Release publishing guardrails and changelog repair (2026-08-10)

- Release tags now run a required pre-publish job before any platform packaging begins. The gate
  checks the tag against `package.json`, requires checked-in curated release notes, and runs shared,
  mobile, UI, account, auth, output-rule, and server validation against the tagged source.
- Removed the raw-commit fallback for GitHub release notes. Missing `plan/releases/vX.Y.Z.md` now
  fails the workflow instead of publishing an outward-facing changelog made from commit subjects.
- Repaired the Evolution log against the actual commit-to-tag history from v1.9.22 onward, including
  four releases whose shipped security/API work previously had no entry.

## v1.9.34 — Secure Fleet bootstrap credentials (2026-07-31)

- Added support for a caller-supplied `QALATRA_BOOTSTRAP_TOKEN` during the first headless server
  start, while retaining random local bootstrap tokens when it is absent.
- Stopped printing the raw initial full-access token to server logs. Fleet injects its derived
  per-node credential through a one-time systemd drop-in that Ansible removes after bootstrap.
- Moved native account credentials to the platform secure-store seam and clear revoked or expired
  credentials as soon as the account API reports an unauthenticated response.

## v1.9.34 — Qalatra account entitlement gate (2026-07-30)

- Added a platform-agnostic `@qalatra/shared` account client for qalatra.com GraphQL login,
  two-factor completion, token persistence, and Connect entitlement checks.
- Hosted-web builds can enable the account gate with `VITE_QALATRA_ACCOUNT_AUTH=true`; the free
  Electron build remains ungated. The Expo mobile app now requires an active assigned Connect seat
  before backend onboarding/main navigation.
- Added explicit logged-out, 2FA, unlicensed/seatless, retryable network-error, and valid-license
  states, with recovery links to the Qalatra portal.

## v1.9.33 — Restore agent output rules after the headless-server migration (2026-08-10)

- Restored `agent.config` `output_rules` evaluation for every successful agent job. The evaluator
  was dropped when job execution moved from `ipc-handlers.js` to `server/workers.js` in May, while
  its documentation and `addTaskLink` database method remained, making configured rules silently
  do nothing on all headless-server releases.
- Rules now evaluate the normalized result: command/template jobs use their stdout, while prompt
  agents use the parsed JSON result rather than the prompt or JSON envelope. When output contains
  multiple matches, the final match wins, preventing a Qalatra preamble ID from outranking the
  downstream FlightDesk ID. Invalid rules are logged without blocking later rules or job completion.
- Added regression coverage for plain command output, prompt-agent JSON output, last-match
  selection, malformed-rule isolation, successful link persistence, and failed-job exclusion.

## v1.9.33 — Reorderable instance switcher (2026-08-08)

- Settings → Instances now lets saved remote servers be reordered by drag-and-drop or accessible
  up/down buttons. The order persists in the existing client-side instance list and immediately
  drives the header switcher; Local Server remains fixed first when it is visible.
- Updating an existing instance now preserves its position instead of silently moving it to the end.

## v1.9.32 — Remote terminal sessions survive server restart (2026-07-30)

Restarting `qalatra-server` killed every open remote terminal — and auto-update
restarts on every release, so self-hosted Linux boxes lost all sessions on each
upgrade. Root cause: `createSession()` let tmux's server be started implicitly by
`new-session` from inside the service process, so the tmux server (owning the ptys)
inherited `qalatra-server.service`'s cgroup. With systemd's default
`KillMode=control-group`, stop/restart SIGKILLs everything in that cgroup, tmux
included.

- **Primary fix** (`server/terminal-sessions.js`): new `ensureTmuxServer()`, called at
  the top of `createSession()` before the first tmux call. It starts the tmux server in
  its own transient scope via `systemd-run --user --scope --quiet --collect tmux
  start-server`, so the server lands outside the service cgroup. Attempt-and-fall-back
  for portability: on macOS / non-systemd Linux / no user manager, `systemd-run` fails
  and it drops to a plain `tmux start-server` (previous behaviour). Idempotent
  (`start-server` no-ops if a server runs), so calling it per session is safe. Ships via
  auto-update (pulled JS) and alone satisfies the fix.
  - Known limitation: does not *move* an already-running tmux server out of the wrong
    cgroup — takes effect once that server exits. On the upgrade release specifically,
    the pre-existing server is still in the bad cgroup, so that one restart loses
    sessions a final time; every restart after is clean.
- **Defence in depth** (`scripts/qalatra-server.service` + the inline unit generated by
  `scripts/install-linux-server.sh` — the latter is what actually deploys): add
  `KillMode=process` so systemd signals only the main PID. Reaches boxes on fresh
  reinstall only — auto-update never regenerates the unit — but the scope fix is the
  real one, so this is just a backstop. Tradeoff: a hard crash could orphan the MCP
  child, which the server already restarts itself on normal shutdown.

## v1.9.32 — Restart-orphaned agent jobs get a distinct `orphaned` status (2026-07-29)

When the app restarted mid-job, `resetStuckJobs()` marked the job **`failed`** with
"…exceeded the timeout window" — mislabelling an infrastructure event as an agent
failure. Two costs: it polluted failure counts / the Pipeline Auditor's recurring-infra
detector (indistinguishable from real failures without string-matching `result`), and it
hid whether any partial work had landed (a cloud reply can arrive after the job dies, so a
consumer had to diff PR head SHAs to know what completed before requeueing).

Fix:

- **Distinct terminal status `orphaned` + `terminated_by = 'app_restart'`** (`db-worker.js`).
  Status lets counters/aggregations branch; `terminated_by` carries the precise cause and is
  extensible to future termination causes. Consumers stop string-matching `result`.
- **`terminated_boundary`** column = the `started_at` of the app instance that killed the job
  (`SERVER_STARTED_AT`, threaded server ctx → `workers.js` → `resetStuckJobs`). A consumer can
  compare a late reply's timestamp against it to tell "died before doing anything" from "died
  after its work landed" — no SHA archaeology.
- **No auto-requeue.** The old `<16 min → re-queue` branch was exactly the non-idempotent
  re-injection to avoid (prompts are built at launch; a blind requeue re-runs completed work).
  All orphaned running jobs now terminate as `orphaned`; requeue is the orchestrator's call.
- **Message no longer conflates restart with timeout.**
- **One-time backfill**: existing `failed` rows carrying the old `Job orphaned:%` string are
  reclassified to `orphaned` (+ `terminated_by='app_restart'`), de-polluting historical counts.
  Idempotent.
- Surfaced in the UI: amber `⟳` badge (`TaskRow`) and a distinct "Interrupted by app restart"
  banner with a Resume-session button (`DetailPanel`), separate from the red failure styling.
  `stampAgentJobs` includes `orphaned` in its 24h window. MCP `list_agent_jobs`/`get_agent_job`
  descriptions document the new status/fields for the consuming orchestrator; columns mirrored
  in `mcp/db.js`.

Verified: node syntax + ui tsc; an in-memory SQL harness confirmed both running jobs orphan
(with boundary), the legacy orphan-as-failed reclassifies, a genuine failure stays `failed`,
and the badge query surfaces `orphaned`.

## v1.9.31 — Dependency advisories: electron-updater/builder + postcss + brace-expansion (2026-07-29)

Security-maintenance patch clearing five high Dependabot advisories. None was
runtime-exploitable in the shipped desktop app, but the scan is kept clean.

- **`builder-util-runtime` → 9.7.0** (GHSA-p2f4-r6v6-j797): cross-origin redirect
  could leak `PRIVATE-TOKEN`/`Authorization` creds. Pulled by both electron-builder
  (build) and **electron-updater (runtime)** — the only runtime-touching one. Exploit
  needs a token-authed update feed; Qalatra updates from public GitHub Releases, so
  it was never exposed. Fixed by bumping `electron-updater ^6.8.3 → ^6.8.9` (runtime)
  and adding a `builder-util-runtime ^9.7.0` root override.
- **`app-builder-lib` → 26.15.3** (GHSA-7g7r-gx96-252g): AppImage search-path issue;
  build-time only and AppImage isn't built (macOS DMG). Cleared by
  `electron-builder ^26.8.1 → ^26.15.3`.
- **`postcss` → 8.5.18** (GHSA-r28c-9q8g-f849) in `ui/` + `mobile/` (via vite): source-map
  path traversal, build-time only. Cleared via override.
- **`brace-expansion` → 5.0.8** (GHSA-mh99-v99m-4gvg) in `mobile/` (via minimatch/glob/
  expo-updates): DoS, build/dev-time. Cleared via override.

Verified: root/ui installs resolve the patched versions; `check-imports` + ui build
pass; and an `electron-builder --dir` pack on 26.15.3 (signing disabled) packaged the
macOS arm64 app cleanly — confirming the toolchain major bump is safe for the signed
CI build.

## v1.9.30 — Per-backend tab memory + NULL-context = global capabilities (2026-07-29)

Two small, independent fixes.

**Tab memory per backend (desktop `ui/`).** Switching servers triggers a full
`window.location.reload()`, and on boot `nav` initialized from the backend's
`landing` — so every switch dropped you on Priority regardless of where you'd
been. With ~4 remote boxes in rotation that's a lot of lost place. Now each
backend remembers its last-active tab: `lib/nav.ts` gained a per-backend
localStorage map (`qalatra.lastNavByBackend`, keyed by `activeBackendKey()` like
the sidebar config), `saveLastNav` (skips `settings`, so returning restores your
last *content* view, not the settings panel), and `resolveInitialNav` (returns
the remembered tab when it's still a valid place to land — visible, not hidden,
Tools only when enabled — else the backend's `landing`). `App.tsx` seeds `nav`
from `resolveInitialNav`, persists on every change, and restores on the
reload-free `onInstanceConfigChange` path too. Purely client-local; no server
involvement. New backends (or a since-hidden tab) still fall back to `landing`.

**NULL context/project = global capability (server `capability-registry.js`).**
`listCapabilities`/`searchCapabilities` filtered with strict `context = @context`
(and `project = @project`), so a capability with no context — global in the UI —
was excluded from *every* context-scoped search. Backwards: globals were the one
thing that should surface everywhere. Both filters now use
`(context IS NULL OR context = @context)` / `(project IS NULL OR project = @project)`,
so a scoped search returns its own scope **plus** globals, and a fully global
agent (null context *and* null project) survives both filters. Making a global
agent needs no new field — just omit `context`/`project` in `agent.config`; the
registry already stores unset as `null`. Bonus: `context: null` now lists just
the globals (previously a dead `context = NULL` query that matched nothing).
Server-side, so remote boxes pick it up on deploy; local picks it up on MCP/API
restart.

## v1.9.30 — Configurable navigation: per-backend section visibility + default view (2026-07-23)

Qalatra has two distinct uses — personal vs. remote-server — and remote boxes
rarely use Reading, Backlog, Habits, or Projects. You can now hide sections and
pick which view loads on launch. Config is **stored app-locally but keyed by
backend**: each install holds a map of backend → config, so switching backends
swaps the nav to that backend's view (a personal backend can show everything
while a headless remote box hides what it doesn't use). The active backend is
resolved via `@qalatra/shared`'s `getActiveInstanceId()` (collapsing
`LOCAL_INSTANCE_ID` aliases), and the config re-resolves on `onInstanceConfigChange`.

- **Desktop** (`ui/`): new `lib/nav.ts` — section vocabulary + a localStorage map
  `Record<backendKey, SidebarConfig>`; `getSidebarConfig`/`saveSidebarConfig`
  default to the active backend. New Settings → Sidebar tab
  (`components/settings/SidebarSettings.tsx`, names the backend it's editing) with
  a Show checkbox + Default radio per section. `Sidebar.tsx` filters `NAV_ITEMS`
  by the hidden set (preserving the dynamic Tools/boxWeb placement); `App.tsx`
  seeds initial `nav` from the default, re-resolves on backend switch, and bounces
  off a hidden active view.
- **Mobile** (`mobile/`): new `src/lib/navConfig.ts` — AsyncStorage map keyed by
  backend, hydrated at startup (awaited in `App.tsx` alongside `hydrateInstances`),
  a `useSyncExternalStore` pub/sub, and an `onInstanceConfigChange` subscription
  that re-resolves the active backend's config. `RootNavigator` conditionally
  renders the bottom tabs and sets `initialRouteName` from the default;
  `MoreScreen` filters its content rows; new `NavigationSettingsScreen` (More →
  App → Navigation) provides the Show/Default controls.

Deliberately **client-local, not server-side** for storage (nav is client chrome
and stays on the device), but **per-backend** so the different-view-per-backend
behavior works — that reshuffle-on-switch is the point. Config is normalized
centrally so the default view (desktop) / default tab (mobile) is always visible;
the app can never launch into a hidden section. Structural entry points stay
non-hideable: desktop Settings + Daily Note action buttons; mobile More tab +
Backends + Disconnect + the Navigation settings row — so you can always turn
sections back on, and backend-switching itself always happens from a non-hideable
surface (desktop Settings, mobile More tab).

**boxWeb ("Tools") folded into this one model.** The pre-existing show/hide "Tools"
item was configured separately on the instance record (`boxWebEnabled`/`boxWebLabel`,
set in Settings → Instances) — a second, parallel per-backend visibility mechanism.
It's now a client nav preference like the rest: `toolsEnabled`/`toolsLabel` live in
the same per-backend nav config, configured in the same settings surface (desktop
Settings → Sidebar; mobile More → Navigation), and the instance record goes back to
pure connection config. The instance `boxWeb*` fields are `@deprecated` and read
once to seed the nav config (desktop), then the map is authoritative. This also
fixed a mobile bug: the Tools tab was always shown regardless of any toggle; it now
honors `toolsEnabled` (defaulted `true` on mobile to preserve the always-shown
behavior; opt-in/off on desktop as before). Storing the nav config *on* the instance
record was rejected because the desktop local backend is a synthesized instance not
present in `getInstances()`, so `updateInstance` can't persist to it — the client map
(keyed by backend id, incl. `local-server`) is the correct single store.

Verified: desktop tsc+vite build, mobile + shared tsc, config-normalizer invariant
tests on both (incl. tools defaults/label). Mobile not yet run in the iOS Simulator
— do that before cutting a release.

## v1.9.30 — REST `createTask` honors task type, source, and event times (2026-07-23)

The `/api/v1` `createTask` route hardcoded `task_type = 'task'` and
`source = 'manual'` and dropped the event-time columns (`event_time`/`end_time`)
plus most other fields on insert, while MCP `create_task` and REST `updateTask`
all supported them — so any external integration creating an event or tagging a
source had to POST and then immediately PATCH. Rebuilt as a dynamic insert
honoring the same field set as MCP `create_task`, using REST conventions
(booleans as 1/0, `links` stored as JSON text, `ai_context` via
`appendAiContext`), with the original defaults preserved
(task/manual/active/personal) and schema defaults covering unset columns. Kept
deliberately aligned with the `mcp/tools/tasks.js` `create_task` copy — the two
inserts are parallel implementations and drift between them is what caused this.
Verified with a worker-thread functional test against a temp DB.

## v1.9.29 — `@hono/node-server` advisory cleared via override (2026-07-23)

The last outstanding dependency advisory: GHSA-frvp-7c67-39w9, a Windows-only
`serve-static` path traversal in the library backing the MCP server transport.
The Model Context Protocol SDK still pins the 1.x line even in its latest
release, so the patched 2.x was forced in with an npm `override`. The transport
uses exactly one export (`getRequestListener`), unchanged across the major
version; 2.x needs Node ≥20 and hono ^4, both already satisfied. Verified with a
full connect → list-tools → tool-call handshake against the updated library
before release. Desktop, web, and mobile all scan clean after this.

Future note: MCP SDK v2 (the `@modelcontextprotocol/server` / `client` packages)
drops this dependency entirely, but is a beta with an unstable API. When it goes
stable the transport should migrate and this override should be removed.

## v1.9.28 — Ten dependency advisories patched (2026-07-22)

Security maintenance sweep after v1.9.27, all targeted in-place bumps with no
functional change: `fast-uri` 3.1.2 → 3.1.4 (server, DoS); `js-yaml` 4.2.0 →
4.3.0 (desktop/web/mobile, quadratic-CPU DoS via merge-key chains — forced past
`@mdxeditor/editor`'s pin in the web build via override); `shell-quote` 1.8.4 →
1.10.0 (desktop/mobile, forced past `concurrently`'s pin via override); `tar`
7.5.16 → 7.5.21 (build tooling); `dompurify` 3.4.11 → 3.4.12 (web — the bundled
Markdown-to-PDF overlay was rebuilt so its embedded copy is patched too);
`sharp` 0.34.5 → 0.35.3 (icon build tooling). The Markdown editor (js-yaml) and
PDF export (dompurify) were exercised against the updated libraries before
release. `@hono/node-server` was deliberately deferred here — its only patched
version is a major bump outside the MCP SDK's range, so it needed the coordinated
override tested separately (shipped in v1.9.29).

## v1.9.27 — brace-expansion + body-parser advisories (2026-07-22)

Cleared the four open Dependabot alerts with lockfile-only updates —
`brace-expansion` 5.0.6 → 5.0.7 (DoS, GHSA-3jxr-9vmj-r5cp, high) across the
root, `ui`, and `mobile` lockfiles, and `body-parser` 2.2.2 → 2.3.0
(GHSA-v422-hmwv-36x6, low) in the root. No `package.json` range changes and no
unrelated tree churn.

## v1.9.27 — Release workflow: assert full asset set before un-drafting (2026-07-20)

The v1.9.26 release exposed a silent-failure mode in `.github/workflows/release.yml`.
electron-builder treats an upload to a pre-existing GitHub release that's more than
2 hours old as a no-op ("skipped publishing") and still exits 0. So when a first
release run partially uploads assets and then fails (e.g. a GitHub 503 mid-upload),
a later re-run skips every remaining upload and all three platform jobs go green —
leaving a release with only the assets from the first attempt and, critically,
missing the `latest*.yml` auto-updater manifests. The workflow reported success
while shipping a release the in-app updater couldn't read. The `publish-release`
job now verifies every required platform binary and updater manifest is present on
the release before it flips `--draft=false`, and fails the workflow with the exact
missing files (and the delete-release-then-re-run remedy) if any are absent. An
incomplete release is left as a draft, which the updater ignores, rather than
advertised. Recovery when it fires: `gh release delete <tag> --yes` (keep the tag),
then re-run the workflow.

## v1.9.27 — Auto-attach denylist: home-root dotfiles + rc files (2026-07-21)

Follow-up to the denylist below. `.flightdeskrc` — a bare credential dotfile in
`$HOME` — matched none of the filename patterns (`token`/`secret`/`key`/`.pem`/…)
nor a denied directory segment, so a note naming it by path auto-attached the
credential file. Impact was contained (only a local-path reference was stored, no
bytes uploaded; the row was deleted), but it exposed that enumerating credential
dotfile names is a losing game. `isSensitivePath` now also denies (a) any dotfile
ending in `rc` (`/^\.[^/]*rc$/i` — `.flightdeskrc`, `.myservicerc`, anywhere), and
(b) **any** bare dotfile located directly in `$HOME`, regardless of name — that's
almost always user/app config that may hold credentials, and legit agent outputs
live under `<agent_path>/output/`, never as a home-root dotfile. Verified against
both a home-root `.flightdeskrc` and a plainly-named home-root dotfile in the test
harness. Remote nodes (e.g. `/home/ansible/qalatra`) pick this up on their next
pull/release.

## v1.9.26 — Auto-attach secret denylist (2026-07-19)

Note auto-attach (`server/mentioned-files.js`, used by `add_task_note` for
non-user authors and by agent-job results in `db-worker.js`) attached any
path-looking string that resolved to a real file — so an agent note mentioning
`~/.config/qalatra/github-token` or a `.env` file silently attached the live
secret to the task. With `bucket`/`key`/`url` columns already on the
attachments table, a future attachment-sync feature could have shipped secrets
off-box. `resolveCandidate` now skips: (1) paths with sensitive directory
segments (`.ssh`, `.aws`, `.config`, `.gnupg`, `.kube`, etc.), (2) filenames
matching secret patterns (`token`, `secret`, `credential`, `password`,
`api-key`, `.env*`, `id_rsa`, `.pem`/`.key`/keystore extensions, `.netrc`,
shell history), and (3) any file whose first 1KB contains a PEM
`-----BEGIN ... PRIVATE KEY-----` header — checked against both the mentioned
path and its symlink-resolved realpath. False positives just mean manual
attachment; that's the right trade. Normal agent outputs (pdf/csv/md/json/png)
still attach.

## v1.9.25 — idempotent heartbeat enable/disable (2026-07-15)

`toggle_heartbeat` was the only affordance for pausing a heartbeat, and it's a
blind flip: an agent following "disable the heartbeat on failure" would re-arm
a heartbeat another agent (or the owner) had already disabled. `update_heartbeat`
now accepts an `active` field (both `mcp/tools/heartbeats.js` and
`db-worker.js`, so the `/api/v1` PATCH route gets it too): `active: false`
pauses, `active: true` resumes and schedules the next run, and repeating either
is a no-op. Tool descriptions steer agents to `update_heartbeat { active }` for
"ensure on/off" and warn that `toggle_heartbeat` is a blind flip. Covered in
`scripts/test-mcp-heartbeats.mjs`. Qalatra task 13b6d394. Note: any canonical
agent prompts that say "call toggle_heartbeat to disable" (e.g. the pipeline
circuit-breaker protocol on remote nodes) should be updated to the idempotent
call, and remote servers need a restart to pick up the new tool schema.

## v1.9.24 — heartbeat `last_run_at` timezone fix (2026-07-13)

`markHeartbeatRun` wrote `last_run_at` with local `nowIso()` (a side effect of
the C10 local-time convention) while `next_run_at` and `agent_jobs.created_at`
are UTC, so the two scheduler columns disagreed by the box's UTC offset and the
UI's "Last: Xh ago" (which parses as UTC) was off by the same amount. Now
written with `utcNowIso()`, a new shared helper in `server/task-logic.js`.
Scheduler firing was never affected (`next_run_at` vs `datetime('now')` was
already UTC-vs-UTC). Existing rows self-correct on their next run. Full
write-up: `docs/bug-heartbeat-timezone-mismatch.md`.

## v1.9.23 — C15 straggler: briefing.js rollover field preservation (2026-07-13)

The C15 fix (time_estimate + inbox preserved on recurring respawn) covered two
of the three spawn paths but missed `mcp/tools/briefing.js` spawnRecurrence, so
recurring tasks rolling over via `morning_briefing` silently lost their time
estimate (breaking the briefing's own capacity math) and inbox flag. Fixed to
field-for-field parity with db-worker; `test-mcp-rollover-guard.mjs` now
asserts preservation through the briefing path (verified red pre-fix, green
post-fix). All three spawn paths are now aligned.

## v1.9.22 — Correctness sweep C1–C26 + task-logic single-sourcing (2026-07-13)

A git-history-mined debugging pass (see `docs/` playbook) found and fixed 26
bugs across the recurrence engine, MCP tools, db-worker, and HTTP API:

- Recurrence: weekly/monthly rules no longer collapse to next-day (C1); the
  recurrence chain and task fields survive respawn (C9/C15); completing via
  `status: done` spawns the next occurrence like `complete_task` (C14);
  concurrent rollovers can't duplicate tasks (C12).
- MCP: `read_only` token scope enforced on all mutating tools (C7); NULL
  clears fields instead of being ignored and rollover preserves fields
  (C3/C4); projects upsert + chronological `ai_context` (C22/C24).
- Server/db-worker: `nowIso()` uses local time not UTC (C10); pending DB
  restore applied on headless startup (C11); per-job spec files stop batched
  same-agent jobs clobbering each other (C13); heartbeat `next_run_at`
  recomputed on schedule edits (C8/C18); `sync_log` created in db-worker and
  `deleteTask` made transactional (C19); event auto-complete no longer fires
  before a late-night event (C20); pre-spawn `dbCall` rejection no longer
  leaks a concurrency slot (C21).
- HTTP API: date-default fix, snooze validation, GET returns 404 for missing
  tasks (C23/C25/C26).
- Refactor (Q1): pure task logic single-sourced in `server/task-logic.js`,
  shared by the server and db-worker so the copies can't drift.
- New standalone regression suite: `scripts/test-*.mjs` (10 scripts — run
  with `ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron <script>` on a
  dev box where native modules are built for Electron).

## Server idle-crash hardening (2026-07-06)

Qalatra Server now guards the idle/background paths that could terminate the
process with code 1 after unattended use:

- Terminal WebSocket attaches now register an `error` listener and clean up the
  backing tmux attach pty on socket errors, so sleep/network drops do not become
  uncaught exceptions.
- Agent worker child-process `close`/`error` handlers no longer leave async DB
  writes as unhandled promise rejections. Job completion, note insertion,
  auto-attach, and event publish failures are logged without taking down the
  server.
- Agent result auto-attachment is non-fatal after the note has been written; a
  bad filesystem mention reports `auto_attach_error` instead of failing the
  whole `insertAgentNote` call.
- The API server writes unhandled rejection/exception details to
  `server-crash.log` in the data directory, and explicitly handles HTTP listen
  errors including retrying `EADDRINUSE`.
- When Electron owns the local API child process, unexpected exits now schedule
  a restart after 2 seconds instead of leaving the UI connected to a dead server.
- `scripts/smoke-server.mjs` now records early child-process exits before
  cleanup, so a server that dies during boot reports the failure instead of
  accidentally letting Node finish with exit code 0.

## Mobile: terminal scrollback scrolling (2026-06-24)

The mobile terminal (`/terminal` WebView) couldn't be scrolled by touch — xterm.js
translates wheel events to scrollback but ignores finger swipes, so on the phone
there was no way to read back through a long Claude Code conversation (the keybar
arrows send escape sequences to the shell, not the scrollback). Fix in
`ui/src/terminal-webview/main.ts` + `terminal.css`: single-finger touch-drag now
scrolls `.xterm-viewport.scrollTop` directly (the same element wheel scrolling
drives, so xterm re-renders the visible rows), with a small slop threshold so taps
still fall through to focus and pinch/multi-touch is left alone; `#root` gets
`touch-action: none` so the browser's own gestures don't fight the drag. Scrollback
also raised from the 1000-line default to 10000 so long sessions stay in buffer.
Rebuild with `npm run build:terminal` (regenerates the committed
`server/static/terminal.html`).

## Mobile: workspace file browser (2026-06-23)

A native file manager over the existing /api/files endpoints (no server change).
More → Box → Files lists workspace roots, then browses directories (`listDirectory`).
Folders push deeper; `.md` files open in the in-app reader/editor; any other file
downloads (`/api/files/content`, bearer auth) and opens in the iOS share/preview
sheet (QuickLook). Reuses expo-file-system + expo-sharing (already added for
attachments) — pure JS, no native rebuild.

## Mobile: terminal via WebView (2026-06-23)

A real shell on the backend from the phone/iPad — for troubleshooting box-local
services (e.g. the Box Web tool) on the go. Same WebView pattern as the mdpdf
editor: xterm.js bundled to one self-contained HTML (vite.terminal.config.ts,
`npm run build:terminal` → server/static/terminal.html), served at GET /terminal
(unauth shell; the pty WebSocket carries the token in its URL). The RN
TerminalScreen reuses a running tmux session (or creates one) via the shared
terminal API, computes `terminalSocketUrl`, and injects it; the bundle wires
xterm to that socket with reconnect + a mobile key bar (esc/tab/^C/^D/^Z/arrows)
for keys a soft keyboard can't send. Reached via More → Box → Terminal. Uses the
already-present react-native-webview, so no native rebuild — JS/OTA only.

## Mobile: full markdown editor via WebView + attachment upload (2026-06-23)

**Full mdpdf editor on mobile/iPad (step 2 of the markdown plan).** Rather than
rebuild the desktop editor's paginated preview + PDF natively (an inherently-web
layout engine), the exact `MdView` is reused inside a WebView:
- `ui/src/mdpdf-webview/main.tsx` is a standalone entry that mounts only `MdView`,
  seeds the active backend (URL + token, injected by the RN host) into the shared
  API client so `/api/files` calls authenticate, and posts page errors/close back
  to the host. Built to ONE self-contained HTML via `vite-plugin-singlefile`
  (`vite.mdpdf.config.ts`, `npm run build:mdpdf`).
- The server serves it at `GET /mdpdf` (unauthenticated shell; data calls carry the
  bearer token). The built artifact is committed at `server/static/mdpdf.html` so a
  headless server serves it after `git pull` with no UI build step.
- Mobile `MarkdownEditorScreen` loads `${backend}/mdpdf` in a WebView, injecting
  `{ serverUrl, token, path }` before load — same-origin, so it works against local
  or remote backends. Reached via an "⤢ Editor" button in the native reader; the
  native reader/editor stays the fast default. Build-verified; device test pending.

**Attachment upload + delete on mobile.** The Attachments section was read-only;
it now has "＋ File" (expo-document-picker) and "📷 Photo" (expo-image-picker,
camera roll) actions that read the picked file's bytes (`expo-file-system` `new
File(uri).arrayBuffer()`) and POST to the existing `uploadAttachment` endpoint,
plus per-item delete (`deleteAttachment`). app.json gains the image-picker
photo-permission plugin.

## Mobile: file links + native markdown reader (2026-06-23)

Step 1 of the mobile markdown plan (see EXPO_MOBILE_ROADMAP.md → "Markdown editor
& file links"). The mobile task detail had no Links section at all; now:

- **Links section** on `TaskDetailScreen` — parses `task.links` (same JSON
  string-or-`{url,label}` model as the desktop DetailPanel, via `lib/links.ts`)
  and lists each as a tappable row.
- **Native markdown reader** (`MarkdownViewerScreen`) — tapping a server-side
  `.md` link opens it in-app, rendered natively with `react-native-markdown-
  display` (pure JS, no native rebuild). Content loads over the shared
  `/api/files` endpoint, so it works against any backend.
- Routing: server `.md` paths → native reader; URLs and remote `.md` → system
  browser. Registered `MarkdownViewer` in the Task and More stacks.

The full editor/PDF (WebView reuse of `MdView`) remains step 2; this reader is
deliberately the read-only front door and is not throwaway toward it.

## Mobile task detail redesign — summary card + sheet pickers (2026-06-22)

The mobile (Expo) `TaskDetailScreen` was a wall of seven stacked, horizontally
scrolling chip rows (Priority, Energy, Context, Project, Recurrence, Due, Snooze)
that buried the task content and made every value a hunt-and-peck. Reworked into a
compact, scannable summary:

- **Summary card (`MetaCard`/`MetaRow`):** one tappable line per field showing the
  current value + a chevron. Priority/Energy/Context/Project/Due/Start/Recurrence
  all live in a single grouped card. `start_date` is now editable on mobile for the
  first time (desktop already had it).
- **Bottom-sheet pickers (`SelectSheet`):** tapping a row opens a styled bottom
  sheet single-select — the mobile equivalent of the desktop dropdown — replacing
  the inline chip rows for Priority/Energy/Context/Project/Recurrence.
- **Native date picker (`DateSheet`):** Due/Start open a sheet with Today/Tomorrow/
  Weekend/Next-wk quick chips above a native calendar (`@react-native-community/
  datetimepicker`, added as a dependency — requires a native rebuild). iOS uses the
  inline calendar; Android uses the system date dialog. Quick chips show a selected
  state, fixing the "tapping Tomorrow does nothing" feedback gap (the value was
  saving, but nothing near the button confirmed it).
- **Snooze** stays as the quick-button `ButtonRow`. The redundant read-only pill row
  at the top was removed; status is now a single small badge under the title.

`ChipRow`/`ButtonRow` remain in use by `CreateTaskScreen`.

## 1.9.11 — Markdown editor: panel fixes + font picker (2026-06-22)

- **Style panel is interactive again.** A global `.sidebar` rule (the app's main
  nav) leaked `-webkit-app-region: drag` into the markdown editor's style sidebar,
  turning the whole region into a window-drag area that swallowed every click and
  edit. Reset to `no-drag` on the scoped `.mdview-overlay .sidebar`.
- **Terminal/Chat slide-up panel renders correctly.** The shared global terminal is
  an inline (in-flow) bottom panel that sat *behind* the z-1000 markdown overlay, so
  the reserved 300px showed only the overlay's black background. It now floats above
  the overlay when docked, and the overlay closes a terminal it opened (but leaves a
  terminal that was already open).
- **Font picker overhaul** (Style → Typography): the picker is now an autocomplete
  field — fonts are sorted alphabetically, you can type ANY custom font name, your
  real installed system fonts are enumerated (Local Font Access API), and the full
  Google Fonts catalog (~1500 families) is fetched in the Electron main process
  (no renderer CORS) and cached. Font files still load lazily only when selected.
- **Under the hood:** the data layer (types, API client, instance/backend
  management) was extracted into a new `@qalatra/shared` package now consumed by the
  desktop UI with no behavior change — groundwork for the in-progress Expo mobile
  app. See the entry below + `plan/EXPO_MOBILE_ROADMAP.md`.

## Shared core extraction + Expo mobile groundwork (2026-06-20)

- Introduced npm workspaces and a new `@qalatra/shared` package: the
  platform-agnostic core (types, instance/backend management, HTTP runtime, full
  API client, pure date/platform-detect helpers) shared between the Electron
  desktop UI and a future Expo app. No React/DOM/Electron/Node deps — host
  specifics are injected through a small platform adapter (synchronous storage KV
  + capabilities + optional local-server resolver) and a tiny emitter replaces
  the window-event change notifications.
- Switched the desktop UI onto `@qalatra/shared` with no behavior change. The old
  `apiRuntime.ts` split into the shared `runtime.ts` plus `ui/src/localServer.ts`
  (Electron-only server lifecycle + the desktop attachment opener); `platform.web.ts`
  installs a localStorage/sessionStorage pass-through adapter. `ui/` resolves the
  package as source via a Vite alias + tsconfig path, so the install/CI/release
  pipeline is unchanged. Verified by `npm run build`, shared typecheck, and
  check-imports. Runtime parity still to be exercised in the running app.
- Scaffolded the Expo app under `mobile/` (native AsyncStorage adapter with a
  hydrate-once cache, remote-only — no local server; adaptive tablet/phone shell;
  onboarding + today screens). Not yet installed or run on a device. `mobile/` is
  deliberately not a workspace so the desktop `npm ci` never pulls Expo/RN.
- Plan: `plan/EXPO_MOBILE_ROADMAP.md`.

## 1.9.10 — Agent worker diagnostics and template quoting (2026-06-18)

- Fixed templated agent command substitution for shell-sensitive task text. `{title}` and `{description}` are now shell-quoted as full arguments, so apostrophes and spaces in task titles/descriptions no longer break commands like `flightdesk register --title '{title}' --prompt '{description}'`.
- Failed agent jobs now append sanitized launch diagnostics: cwd, worker user/home/shell, PATH, Claude config directory presence, `~/.claude.json` presence, selected Claude/FlightDesk/script binary paths, Claude version, and whether Claude/Anthropic marker env vars are present. Token values are not printed.
- Agent launches now derive the shell from `SHELL` or the OS user shell before falling back to `/bin/zsh` or `/bin/bash`, which makes Linux user services less dependent on systemd exporting `SHELL`.
- Added optional `agentEnv` server setting and per-agent `agent.config.env` overrides. Values support `~`, `$VAR`, and `${VAR}` expansion, allowing service-run workers to point Claude at the intended `ANTHROPIC_CONFIG_DIR` without editing the systemd unit.

## 1.9.9 — Box Web runtime API routing (2026-06-17)

- Fixed dynamic Box Web apps whose JavaScript calls root-absolute API paths such as `fetch('/api/inbox')`. The iframe now injects a small runtime shim that rewrites `fetch`, `XMLHttpRequest`, `EventSource`, and `navigator.sendBeacon` calls back through the ticketed `/api/box-web/proxy/<ticket>/...` path.
- The fix keeps Qalatra's own `/api/*` routes protected: bare `/api/*` requests still require bearer auth unless they originate inside the Box Web page and are rewritten to the session-scoped proxy path.

## 1.9.8 — Box Web App private proxy (2026-06-17)

- Added V1 Box Web Apps for remote-first workflows: each saved remote instance can opt into one sidebar-pinned web surface, with a configurable label that defaults to "Tools".
- Added Settings -> Instances -> Box Web Apps controls. The sidebar item appears only when the active remote instance has Box Web enabled, keeping local and unused boxes uncluttered.
- Added an authenticated Qalatra Server proxy for the box-local web app at `http://127.0.0.1:8080`. The desktop client creates a short-lived session ticket using the existing bearer token, then embeds `/api/box-web/proxy/<ticket>/...` without exposing the permanent token to the iframe.
- The proxy is intentionally not a general URL proxy: V1 only forwards to loopback port 8080 on the active Qalatra server. It rewrites root-relative HTML links/assets and CSS `url(/...)` references so simple static dashboards served from a box `www` root work inside Qalatra without Cloudflare Access.

## 1.9.7 — Instance startup default and server-backed slide-up terminal (2026-06-15)

- Added an explicit Settings -> Instances -> Startup Default selector. The previous persisted active-instance value migrates into this default once, so users who already defaulted to a remote box keep that behavior.
- Active instance switching is now scoped to the current app session; after a full restart Qalatra uses the configured startup default, falling back to Local Server if the saved remote is removed or missing.
- Added a "Hide Local Server in the header instance switcher" checkbox. Local Server cannot be removed and remains available in Settings, but the header can stay focused on remote instances when local is not part of the normal workflow.
- Reworked the slide-up document terminal to use the same server-backed tmux/WebSocket transport as the Terminals view. Terminal/Chat from document previewers now opens on the active Qalatra server, so remote-default workflows run in the same filesystem as the document instead of trying to spawn a local Electron PTY. Plain document Terminal opens in the document folder; Chat starts the configured agent command there.

## 1.9.6 — Terminal copy actually fixed (sandboxed preload clipboard) (2026-06-14)

- **Root cause of every prior failed "terminal copy" fix:** the preload runs sandboxed, where `require('electron')` does **not** expose the `clipboard` module. `preload.cjs`'s `writeClipboard: (text) => clipboard.writeText(text)` therefore threw `Cannot read properties of undefined (reading 'writeText')` on every call — silently breaking copy-on-select, Cmd+C, *and* OSC 52 alike. The 1.9.1/1.9.2 "terminal copy-out" entries never actually worked in the packaged/sandboxed app.
- **Fix (client):** clipboard writes now go through IPC — `preload.cjs` does `ipcRenderer.send('clipboard:write', text)`, handled in `electron-main.js` by `clipboard.writeText` in the main process (which has the module). Verified end-to-end via CDP: a tmux selection now lands on the macOS clipboard.
- **Remote terminal copy (`TerminalManagerView.tsx`):** registered an OSC 52 handler (`term.parser.registerOscHandler(52, …)`) that base64-decodes (UTF-8 safe) and writes to the clipboard. With tmux `set-clipboard on`, a normal mouse drag-release in a remote/agent terminal now copies to the local Mac clipboard over the wire. Added a Cmd+C / Ctrl+Shift+C handler for Shift+drag xterm selections; plain Ctrl+C still sends SIGINT. Replaced the old (non-functional) copy-on-select.
- **Server (`server/terminal-sessions.js`):** set tmux `set-clipboard on` (server option) on both session create and attach, so tmux emits OSC 52 on copy. `TERM=xterm-256color` advertises the `clipboard` feature, so this works without extra terminal-overrides. Fleet boxes pick this up on the next deploy (bootstrap `git reset --hard origin/develop` + service restart).
- **Bottom-panel terminal (`Terminal.tsx`):** added copy-on-select (it had no clipboard handling at all); now works thanks to the preload IPC fix.

## 1.9.5 — MCP bearer-token authentication (2026-06-12)

- **MCP auth**: `mcp/http-server.js` now validates the same tokens as the API server (`server/auth.js`, `auth_tokens` table, sha256 hash, revocation, expiry, `last_used_at` bump). Any token created in Settings → Instances → Access Tokens works for both API and MCP calls.
- **Three modes via `QALATRA_MCP_AUTH` env var:**
  - `local-bypass` *(default)* — loopback requests skip auth; back-compat for the desktop app and any Claude Code running on the same box.
  - `required` — every request needs a valid token. **Required on any box with an MCP tunnel hostname.**
  - `off` — no auth (explicit opt-out).
- **⚠️ Tunnel warning**: behind a Cloudflare tunnel, traffic arrives from `127.0.0.1` (the local cloudflared daemon) and looks like loopback. `local-bypass` is NOT safe on a tunneled box. Any box with an MCP ingress hostname must add `Environment=QALATRA_MCP_AUTH=required` to its systemd service.
- `Authorization` added to MCP server's `Access-Control-Allow-Headers`.
- `docs/linux-remote-install.md` updated with MCP tunnel setup guide and the `required` warning.
- Tokens now work at: `npx -y mcp-remote https://mcp-<box>.qalatra.com/mcp --header "Authorization: Bearer <token>"`

## 1.9.4 — Terminal scroll, keepalive, headless auto-update (2026-06-12)

- **Terminal scroll restored**: re-enabled tmux mouse mode on Qalatra-managed sessions. Mouse wheel now scrolls through terminal history via tmux copy mode. Trade-off: normal click-drag no longer auto-selects (tmux intercepts it). Use **Shift+drag** to select text — xterm bypasses mouse forwarding on Shift, `onSelectionChange` still fires, copy-on-select still works. Existing sessions need to be killed/recreated to pick up the change.
- **Terminal WebSocket keepalive**: client sends a `{ type: 'ping' }` frame every 25 seconds. Prevents proxy/NAT idle-timeout from silently dropping connections when the app is backgrounded or inactive.
- **Terminal auto-reconnect**: on unexpected WebSocket close (network blip, server restart), the terminal automatically retries up to 8 times with exponential backoff (500ms → 4s). No more manual "Reconnect" clicks for transient drops. Intentional disconnects (switching sessions, PTY exit) are not retried.
- **Headless auto-update**: new `scripts/auto-update.sh` + systemd timer (`qalatra-updater.timer`) installed by `install-linux-server.sh`. Checks GitHub releases every 6 hours; if a newer version is published, runs `git reset --hard v<tag>`, `npm ci`, `npm run rebuild:node`, then restarts `qalatra-server.service`. Logs to journald. Existing servers can bootstrap the updater by re-running `install-linux-server.sh` from the 1.9.4 checkout.

## 1.9.3 — CI fix (2026-06-10)

- Bumped `concurrently` dev dependency from 9.x to 10.x. The old version pulled in `shell-quote` with a critical advisory that was failing CI on every commit without affecting the release build.

## 1.9.2 — Terminal copy-out working (2026-06-10)

- Fixed copy-out from remote terminals. Root cause: if the remote server's `~/.tmux.conf` has `set -g mouse on`, tmux intercepts mouse selection events on the server and copies to its own paste buffer — xterm on the Mac never sees the selection. Qalatra now disables mouse mode on every tmux session it creates (`tmux set-option -t session mouse off`) so xterm handles selection natively.
- Switched terminal copy mechanism to copy-on-select: `onSelectionChange` writes selected text to the Mac clipboard via `electronAPI.writeClipboard` (Electron native clipboard, synchronous). No Cmd+C needed — select text, paste anywhere. Previous approaches using `attachCustomKeyEventHandler` and `document 'copy'` event both failed because Electron's menu accelerator intercepts Cmd+C before JavaScript sees it.
- Existing terminal sessions need to be killed and recreated to pick up the mouse mode change.

## 1.9.1 — Heartbeat resume fix, terminal copy-out (2026-06-08)

- Fixed `toggle_heartbeat` MCP tool crashing with ReferenceError on resume. `addMinutesFromNow` was referenced but never defined; replaced with the correct `nextRunAt(interval, run_at_time, minute_offset)` call. Also fetches `run_at_time` and `minute_offset` from the row so clock-aligned offsets are respected when resuming a paused heartbeat.
- Fixed copy-out from the remote terminal on Mac. Added `attachCustomKeyEventHandler` in `RemoteTerminal`: Cmd+C (or Ctrl+C) with selected text writes to the clipboard and swallows the keystroke instead of sending an interrupt to the shell. With no selection the key passes through normally.

## 1.9.0 — Remote terminal UX, workspace file creation, instance tabs (2026-06-08)

- WorkspaceFilesView: replaced the global `+` / full-path input with a per-folder hover `+` button and an inline create form. The form shows the parent directory path as a read-only label and accepts only the filename; creates the file and opens it in the editor. File creation now does a targeted directory refresh (`refreshTarget` mechanism) instead of remounting the whole tree — expansion state is fully preserved.
- WorkspaceFilesView: workspace root nodes auto-expand on mount (`initialExpanded` prop triggers `loadChildren()` immediately), so the first level of the file tree is always visible without a manual click.
- Header: replaced the `_` terminal toggle button with instance switcher tabs (Local + each saved remote). Clicking a tab calls `setActiveInstance(id)` and reloads the app. Tabs only render when there is at least one saved remote instance.
- TerminalManagerView: inline session rename. A Rename button in the actions row puts the toolbar title into edit mode; Enter or blur saves, Escape cancels. Sends a `PATCH /api/v1/terminal-sessions/:id` call and reloads the session list.
- TerminalManagerView: Reconnect button in the terminal toolbar. Incrementing `reconnectKey` forces the `useEffect` to close the dead WebSocket and open a new one — no navigation required to wake a dormant session.
- TerminalManagerView: `term.focus()` called on session selection so xterm captures keypresses immediately without the user clicking inside the terminal first.
- App.tsx: keyboard shortcut guard extended to `.ide-terminal-xterm` — inputs inside the terminal pane no longer trigger the global `d` shortcut and redirect to the daily note.
- server/terminal-sessions.js: tmux ENOENT error now shows a platform-specific install message: `brew install tmux` on macOS, `sudo apt install tmux` on Linux, instead of the raw Node spawn error.
- EventCard.tsx/css: done events render a static `✓` span (not a clickable button). Added `.event-card.event-done` with 45% opacity and a strikethrough title so completed calendar events visually recede without disappearing.
- db-worker.js: `doneToday` query excludes events (`AND task_type != 'event'`) so the "done today" count reflects tasks, not calendar events. Events query removes the `AND status != 'done'` filter so done events are visible in the events list.
- mcp/tools/triage.js: triage tool excludes both events and reading tasks (`task_type NOT IN ('event', 'reading')`); previously only excluded events.
- settings/InstancesSettings.tsx: "Use Local Server" button no longer requires `localServer.token` to be present — calls `setActiveInstance(null)` and reloads immediately, fixing a case where the button appeared disabled after clearing tokens.

## 1.8.0 — Time estimates and daily capacity (2026-06-03)

- Added `time_estimate INTEGER` column (minutes) to the tasks table. Migration runs in both `mcp/db.js` and `db-worker.js`.
- Added `time_estimate` to `create_task` and `update_task` MCP schemas so agents can set/clear estimates.
- Fixed MCP `create_task` and `update_task` handlers to persist `time_estimate` instead of only exposing it in tool schemas.
- `morning_briefing` now returns a `capacity` object: `{ estimated_minutes, tasks_with_estimate, tasks_without_estimate }` summed across overdue + due_today workable tasks. Gives agents a direct answer to "how loaded is today?"
- `get_overdue_tasks`, `get_todays_tasks`, `morning_briefing`, and `afternoon_briefing` all include `time_estimate` in their SELECT outputs.
- Also on this date: excluded `task_type = 'reading'` from all operational briefing outputs (`morning_briefing`, `afternoon_briefing`, `get_overdue_tasks`) — reading-lane tasks were polluting daily briefings and confusing agents. Added `task_type` and `tags` to all compact SELECTs so agents can filter edge cases.
- UI: time estimate pill picker in DetailPanel (presets: 15m, 30m, 1h, 1.5h, 2h, 4h; click active preset to clear).
- UI: `⏱ Xh Ym` badge on TaskRow next to energy indicator.
- UI: capacity banner above the Tasks section in the today view — shows total estimated time for actionable tasks plus a count of unestimated tasks.

## 1.7.0 — Task search (2026-05-29)

- Added full-text task search to the Priority view. A search bar at the top of the screen filters the current view in real time across title, description, notes, ai_context, context, project, tags, source, and source_url.
- Added "Search all" mode: toggling from "This screen" to "Search all" hits the new `/tasks/search` backend endpoint and returns matches across every task status (active, backlog, snoozed, done, archived), grouped by status in the results pane.
- Added `searchTasks` to `db-worker.js` with status-first ordering (active → backlog → snoozed → done → archived), then task_type (tasks before reminders/events), then sort_order / priority / recency. Configurable scope and limit with a 200-row cap.
- Added `/api/v1/tasks/search` HTTP endpoint to `server/v1.js` accepting `query`, `scope`, and `limit` params.
- Added `searchTasks` API client function in `ui/src/api.ts`.
- Added `/` keyboard shortcut to focus the search bar from anywhere in the Priority view. Documented in the ShortcutsHelp overlay.
- Updated the Project Dashboard to surface context-level agents (agents that have a context but no specific project) alongside their context's project list. Context groups now sort by the registered context order.

## 1.6.0 — Agent IDE and persistent remote terminals (2026-05-27)

- Added first-class Files and Terminals surfaces in the main sidebar. Files handles server-backed workspace browsing plus Monaco file editing/saving; Terminals handles persistent terminal sessions with a full xterm pane.
- Added authenticated workspace APIs for allowed roots and one-level directory listing. The allowed root set now includes `workspaceRoot`, `fileRoots`, `agentsRoot`, `terminalCwd`, attachment cache, `~/workspaces`, and `~/IdeaProjects`; file browsing/editing stays behind existing `full_access` API tokens.
- Added persistent server-side terminal session management backed by `tmux`. Qalatra stores terminal metadata in the server data directory, can list/create/update/kill/remove sessions, and exposes a WebSocket attach endpoint so browser/Electron clients can disconnect and reconnect without killing the underlying shell.
- Added remote terminal UI transport using xterm.js over the new WebSocket endpoint. The existing local bottom terminal remains available, while the Terminals view attaches to the active Qalatra server instance.
- Added Monaco as the general-purpose code editor for workspace files, with syntax highlighting by extension, dirty tracking, and authenticated save through the existing file write API.
- Added a registered-agent picker to terminal session creation so Qalatra can start a shell or Claude session directly in a known agent folder.
- Added Settings fields for `workspaceRoot` and additional `fileRoots` so headless boxes can keep Agent IDE access scoped to a normal-user workspace instead of the whole machine.
- Updated the Linux bootstrap/server install path to require `tmux`, create a normal-user workspace at `~/workspaces` by default, and seed first-install settings for `workspaceRoot`, `agentsRoot`, and `terminalCwd`.

## 1.6.0 — Trust signal improvements (2026-05-25)

- Added task-level trust signals: `hard_deadline`, `last_reviewed_at`, and `task_dependencies`, with idempotent migrations in both the Electron/server worker and MCP DB paths.
- Extended MCP task tools so `create_task`/`update_task` accept `hard_deadline`, `get_task` and `get_todays_tasks` include `blocked`, `blocked_by`, and dependency summaries, and new tools cover `mark_reviewed`, `get_stale_tasks`, `add_dependency`, `remove_dependency`, and `get_dependencies`.
- Added authenticated API support for stale task listing, marking a task reviewed, and adding/removing/listing dependencies through `/api/v1/tasks`.
- Updated the desktop UI so hard deadlines use a red locked due-date chip, stale tasks show a review-age indicator with a detail-panel “Mark reviewed” action, and dependency-blocked tasks are de-emphasized and grouped under “Waiting” in the priority view.
- Added detail-panel dependency links for both “Blocked by” and “Blocking” relationships, plus hard-deadline editing during task creation and in the detail panel.
- Added automatic attachment recovery for agent comments: when a background agent result or non-user MCP task note mentions an existing local file path, Qalatra now creates a local attachment row for that task and deduplicates by task/path. Relative paths are resolved against the task/agent folder, and oversized or missing files are ignored.
- Removed arbitrary attachment/link chips from task rows so large link sets no longer distort the overview list. Rows now show only a single compact non-clickable source icon when the task has a real external `source` and `source_url`; all attached files and reference links remain available in the detail panel.

## 1.6.0 — Agent operating layer product roadmap (2026-05-25)

- Added `plan/AGENT_OPERATING_LAYER_ROADMAP.md` to capture the larger product direction beyond the initial MVP: Qalatra as one engine with personal and agent-node instance roles, separate UI surfaces, durable external intake, agent action logs, handoff requests, and Qalatra-to-Qalatra messaging.
- Documented the core boundary that raw email/Slack/Notion/PM intake should become `external_items`, not automatic personal tasks. Personal Qalatra stays human-first; agent-node Qalatra gets the External Inbox, Agent Runs, Action Log, Approval Queue, Handoffs, connector health, prompt/session history, and retry/replay tools.
- Captured the first-class handoff model so remote agents can ask the owner or another Qalatra instance for decisions, approvals, missing context, or review without using email or Slack as the coordination layer.
- Captured the Qalatra-to-Qalatra messaging direction: API-to-API delivery first, Iroh peer transport later, with a transport-independent `instance_messages` model for questions, answers, approvals, task pushes, status updates, and agent results.
- Added the strategic build sequence: instance roles and UI surfaces, handoff requests, external intake core, agent actions and approvals, first real connector, inter-instance messaging, Agent Ops console, Iroh transport, and policy engine.

## 1.6.0 — Capability Registry MVP (2026-05-23)

- Added the Phase 1 capability registry for Qalatra's agent operating layer: scanned `agent.config` folders now also upsert structured `capabilities` and `capability_files` rows while preserving the existing `agents` table and dispatch behavior.
- Extended the agent scanner to parse an optional `capability` block with kind, aliases, trigger phrases, provider support, delegation target, permissions, and owned files. Existing `agent.config` files require no changes; Qalatra infers default capability metadata and instruction/knowledge files from the folder.
- Added capability registry schema initialization to both DB access paths (`db-worker.js` and `mcp/db.js`) so Electron/server APIs and MCP tools see the same registry tables.
- Added MCP tools `list_capabilities`, `get_capability`, `search_capabilities`, and `rescan_capabilities` so a top-level assistant can discover what agents/skills exist, what they are for, where they live, and how they can be delegated.
- Added minimal authenticated HTTP endpoints under `/api/v1/capabilities` for listing, search, detail, and rescan.
- Added `docs/capabilities.md` as the authoring and usage guide for capability metadata: agents vs capabilities, field meanings, permission conventions, examples, MCP/API usage, and current Phase 1 limits.
- Added `docs/executive-agent-rollout.md` as the handoff for enriching real Project-folder agents and building the single Qalatra executive-assistant workflow around `search_capabilities`, `search_daily_notes`, task search, and careful entity boundaries.
- Added FTS-backed daily-note memory search via MCP `search_daily_notes` and authenticated `/api/v1/daily-notes` search routes. Search returns compact excerpts by default; `get_daily_note` remains the full-note loader.
- Kept embeddings, memory document/chunk indexing, and context bundles out of this phase. Those remain later implementation slices after the registry and daily-note search prove useful.

## 1.6.0 — Headless server foundation and remote instance switcher (2026-05-20)

- Added a first `server/` runtime that can run without Electron: authenticated HTTP API, bootstrap `full_access` token, reusable `db-worker.js` client, background workers for agent jobs/autorun/heartbeats, and token list/create/revoke helpers.
- Added stable `/api/v1` routes for the core UI data surface: tasks, notes, daily notes, contexts, projects, agents, habits, heartbeats, settings, MCP config, S3 test, key management, backups, and attachment sync.
- Removed the temporary `/api/rpc` bridge; the UI now calls named authenticated HTTP endpoints instead of channel-based RPC.
- Added Settings → Instances to save remote Qalatra Server URLs + tokens and switch the active UI data source between the local server and remote servers.
- Added an Electron-managed Local Server in Settings → Instances. It starts `server/index.js` with Electron's Node runtime against the same local DB, and the UI uses this authenticated HTTP path by default.
- Added local server lifecycle management in Settings → Instances:
  - "Keep local server and MCP running after Electron quits" still supports detached child mode.
  - "Start at Login" installs and controls an OS-managed service: macOS LaunchAgent (`com.qalatra.server`), Linux user systemd service (`qalatra-server.service`), or Windows logon Scheduled Task (`Qalatra Server`).
  - Electron now detects an installed service on startup and connects to it instead of spawning its own child process.
  - In `electron-dev`, service management is disabled by default so dev always runs the server from the current checkout. Set `QALATRA_DEV_USE_SERVICE=1` only for dedicated service testing.
- When installing the service from Electron, Qalatra migrates any existing Electron `safeStorage` encryption key into the server keystore (`server-keystore`, `0600`) so a login service can run without storing secrets in launchd/systemd/task definitions.
- Moved attachments onto the server path: upload, list, delete, pending sync, encrypted download/decrypt/cache, and authenticated blob opening now work through Qalatra Server.
- Added direct binary attachment endpoints so remote uploads no longer need JSON-encoded byte arrays through compatibility RPC.
- Added headless server encryption key management and encrypted backup run/list/restore support. Server keys are stored in the data directory as `server-keystore` with `0600` permissions, or can be supplied with `QALATRA_ENCRYPTION_KEY` / `QALATRA_KEY_FILE`.
- When Electron starts the Local HTTP Bridge, it passes the existing Electron `safeStorage` encryption key through `QALATRA_ENCRYPTION_KEY` so current encrypted attachments/backups keep working while the UI moves to HTTP.
- Added authenticated file APIs for remote editing and previewing: text read/write for Markdown/email editors, style read/write, and `/api/files/content` streaming with byte-range support for browser previews.
- Changed MCP HTTP binding to localhost by default (`QALATRA_MCP_HOST` override) so it is safer to run alongside Cloudflare Tunnel for the authenticated API.
- Hardened `scripts/install-linux-server.sh` for Linux headless/server installs: verifies Node 22+/curl/systemd user availability, rebuilds native modules for system Node, writes the user service, starts it, waits for `/health`, and prints API/MCP/token smoke commands.
- Added `scripts/bootstrap-linux-server.sh` as the one-line Linux bootstrap entry point. It installs missing git/curl/Node 22 dependencies on Debian/Ubuntu hosts, clones or updates the repo, runs the Linux server installer, and optionally runs the Qalatra Cloudflare Tunnel installer when `QALATRA_TUNNEL_HOSTNAME` is set.
- Added `scripts/install-cloudflare-tunnel.sh` for a Qalatra-owned Cloudflare Tunnel. It creates or reuses a named tunnel, routes a public hostname to only `http://127.0.0.1:3456`, and installs a separate `qalatra-cloudflared.service` user service so it does not clobber an existing admin/SSH tunnel.
- Documented the two-channel Cloudflare model: SSH/noVNC operator hostnames stay behind Cloudflare Access, while the Qalatra API hostname stays outside Access and relies on Qalatra bearer tokens for Electron/web/mobile clients.
- Hardened Linux user systemd unit generation by writing plain literal service values, removing brittle `network-online.target` ordering from user units, and including the configured MCP port in Electron-managed Linux services.
- Added a dedicated `rebuild:node` helper that removes stale native build output, rebuilds `better-sqlite3` and `node-pty` for system Node, and verifies they load before the Linux service starts. Linux installs now run `npm ci --ignore-scripts` to avoid Electron's postinstall ABI rebuild on headless servers.
- Changed Qalatra Cloudflare DNS routing to target the tunnel UUID with `--overwrite-dns`, so an existing operator/wildcard DNS record cannot silently keep the API hostname on the wrong tunnel.
- Verified the first real Linux headless install on a test server. Local `/health`, local authenticated `/api/instance`, and the same endpoint through Cloudflare Tunnel all returned successfully. The install surfaced and fixed two production-readiness issues: systemd user-unit generation and Electron-vs-system-Node native module ABI rebuilds.
- Added a systemd service template for Linux headless/server installs.
- Electron now starts Qalatra Server during app bootstrap and lets the server own MCP, agent/heartbeat workers, and scheduled backups. The legacy data IPC backend has been removed.
- Removed `ipc-handlers.js` and the UI's Electron data fallback; Electron IPC is now reserved for desktop-native shell work such as server lifecycle, terminal, updater, menu, and file-open events.
- `npm run kill` now clears both the API port (`3456`) and MCP port (`3457`) so dev restarts do not leave stale local server processes behind.
- Added authenticated `/api/events` streaming. Agent job completion notifications now come from Qalatra Server, so local Electron and future remote clients share the same event path.
- Moved periodic pending attachment sync into the server worker loop.
- Added token management to Settings → Instances: list current tokens, create a full-access token, show the new secret once, and revoke tokens by ID.
- Added token expiration support. Tokens now store optional `expires_at`, expired tokens are rejected during authentication, and Settings → Instances can create expiring client tokens.
- Added public API body-size limits for JSON and raw upload endpoints to keep the token-authenticated server from accepting unbounded request bodies.
- Added `server/http.js` for shared HTTP/CORS/body/stream helpers so `server/index.js` stays focused on lifecycle and route dispatch.
- Added `plan/HEADLESS_SERVER_ROADMAP.md` to separate the implemented migration slice from the longer-term backend/client architecture.
- Added `docs/linux-remote-install.md` and CI coverage for dependency audits, Linux install script syntax, system-Node native rebuilds, packaging import checks, UI build, and a headless server smoke test.
- Updated root and UI dependency locks to clear npm audit findings, including Electron 41.7, Electron Builder 26.8, AWS SDK 3.1052, MCP SDK 1.29, better-sqlite3 12.10, uuid 14, and UI transitive security fixes.
- Split the frontend API layer into `ui/src/apiRuntime.ts` for server selection, authenticated HTTP, local Electron server controls, and event streaming, leaving `ui/src/api.ts` focused on product-level API operations.
- Split the large Settings screen into per-tab components under `ui/src/components/settings/` so Instances, General, Storage, Encryption/Backup, Contexts, and Agents can be edited independently.
- Replaced the default Vite UI README with Qalatra-specific frontend architecture notes and calibrated UI lint so `npm run lint --prefix ui` exits cleanly in local and CI verification while existing `any` and hook dependency debt remain visible as warnings.

## Unreleased — Full-page Daily Note editor + shared agent guidance (2026-05-18)

### Shared agent guidance

- Added root `AGENTS.md` as the shared source of truth for Codex and Claude.
- Reduced `CLAUDE.md` to `@AGENTS.md` so both agents load the same project context.
- Corrected stale database guidance: UI migrations live in `db-worker.js`; MCP migrations live in `mcp/db.js`.

### Daily Note Markdown editor

- Replaced the slide-up Daily Note bottom drawer with a first-class `nav === 'daily'` screen.
- Daily Note now uses `@mdxeditor/editor`, a WYSIWYG Markdown editor backed by Markdown strings, with toolbar support for headings, bold/italic/underline, inline code, lists, links, tables, code blocks, thematic breaks, and source mode.
- The `d` shortcut now opens Daily Note as a page, and the existing header date picker controls which date's note is loaded.
- Autosave still writes through the existing `daily-note:get` / `daily-note:save` IPC path with debounce plus blur/date-change flushing.
- The editor route is lazy-loaded so MDXEditor does not inflate the initial app screen bundle.

## 1.5.0 — Encrypted backups, tabbed Settings, agent filtering (2026-05-10)

### Encrypted cloud backups

Full backup pipeline built on AES-256-GCM client-side encryption.

**Encryption key management:**
- Key is 32 random bytes stored in macOS Keychain via Electron `safeStorage` — never written to disk unencrypted
- Export as base64 string (for 1Password / recovery drive) in Settings → Encryption & Backup
- Import base64 key on a new machine to restore access to existing backups and attachments

**DB backups to R2:**
- Separate R2 bucket (`qalatra-backups`) from the attachment bucket
- Backups fire hourly (setInterval), on app quit (before-quit with 10s timeout), and on demand via Settings
- Uses better-sqlite3's online backup API — safe under concurrent writes and WAL mode
- Wire format: 12-byte IV + 16-byte GCM auth tag + ciphertext
- 30-day retention — prune runs automatically after every backup
- Restore: downloads and decrypts to `tasks.db.restore`; app applies it on next launch before opening the DB worker
- `_lastBackupTime` / `_lastBackupStatus` persist in-memory and are exposed via `backup:status` IPC

**Attachment encryption:**
- New `encrypted` column on `attachments` table
- Upload path now encrypts with the key if present before sending to R2
- Download path (`attachments:download`) fetches ciphertext from R2, decrypts, saves to local cache, opens with shell
- Presigned URLs are skipped for encrypted attachments (they'd return ciphertext)

**Settings export/import:**
- Full settings JSON export for recovery kit (S3 credentials, bucket names, etc.)
- Import restores all settings from JSON on a new machine

### Settings redesign

Replaced the BottomPanel slide-up overlay with a full-screen tabbed view, accessible via the ⚙ gear button in the sidebar (now navigates to `nav === 'settings'` like any other section):

- **General** — appearance, color tokens, terminal/agent config, MCP server
- **Storage** — S3 endpoint, bucket, credentials, public URL, cache dir, test + sync
- **Encryption & Backup** — key management, backup bucket, run/history/restore, recovery kit export/import
- **Contexts** — contexts list with add/edit/delete
- **Agents** — discovered agents with rescan button

Keyboard shortcut `,` now toggles between Settings and Priority (was toggling a panel overlay).

### Agent filtering fixes

- Detail view agent dropdown now filters strictly by `a.project` (explicit field in agent.config). Previous code fell back to `a.folder` (the top-level scan directory name), which caused agents in a `projects/` folder to appear as project-specific when they should have been context-wide.
- Added the missing `project` field to 17 repository `agent.config` files.
- Projects and Agents dropdowns in the detail panel now use `<optgroup>` subheadings ("Code Repos" / "Projects" and "Context-wide" / "Project-specific").

### Heartbeat log expansion

- Heartbeat run results are truncated to 300 chars in the history list
- "Show more" / "Show less" toggle reveals full output inline without leaving the view

### Boolean SQLite binding fix

`update_task` was crashing when called with `inbox: true` (JS boolean). SQLite only accepts numbers, strings, bigints, buffers, and null. Fixed with a coercion step (`typeof v === 'boolean' ? (v ? 1 : 0) : v`) in both `db-worker.js` and `mcp/tools/tasks.js`.

## 1.4.2 — Fix MCP ABI mismatch in dev + recurring task fields (2026-05-08)

## 1.4.1 — Fix MCP ABI mismatch in production (2026-05-08)

The launchd MCP service was using system Node to run the MCP server, but `better-sqlite3` inside the Electron bundle is compiled against Electron's Node ABI — not system Node. These diverge every time Electron or system Node is updated independently, causing all MCP calls to fail with "was compiled against a different Node.js version".

Fix: the launchd plist now uses the Electron binary itself (`process.execPath`) with `ELECTRON_RUN_AS_NODE=1` as the runtime. The Electron binary's Node.js ABI permanently matches the bundled native module regardless of what system Node is installed. The app's entitlements already included `allow-unsigned-executable-memory` and `disable-library-validation`, which are required for this to work with hardened runtime.

Since the plist content changed (different binary path + new env var), the service is automatically reinstalled on next app launch.

## 1.4.0 — Keyboard shortcuts + Play button for agent tasks (2026-05-08)

### Keyboard shortcuts

Full keyboard navigation added across the app via a single global handler in `App.tsx`.

**Navigation:**
- `1`–`7` — jump directly to any sidebar section (Priority, Code, Reading, Projects, Backlog, Habits, Heartbeats)
- `d` — toggle Daily Note panel
- `,` — toggle Settings panel
- `t` / `Ctrl+\`` — toggle terminal

**Task navigation & actions:**
- `j` / `k` — select next / previous task row (DOM-based, works across all views)
- `n` — open New Task dialog
- `c` — complete the selected task and close the panel
- `b` — move selected task to backlog and close the panel
- `r` — refresh current view

**Other:**
- `?` — show/hide the keyboard shortcuts reference overlay
- `Escape` — close shortcuts overlay → close create dialog → close detail panel (priority order)

### Play button for agent tasks

Tasks created with an `agent_path` (code agent assignment) now stay in Priority/Inbox until explicitly launched. A ▶ button appears on hover; clicking it sets `task_type = 'coding'` and queues the agent job, routing the task to the Code view at that point.

- Previously, MCP `create_task` with `task_type=coding` auto-routed tasks immediately — agents would start without any user confirmation
- MCP tool descriptions updated: do not set `task_type=coding` when creating agent tasks; task stays in inbox until ▶ is clicked
- DetailPanel `runAgent()` also sets `task_type=coding` if not already set

## 1.2.3 — Heartbeats: persistent interval-based background agents (2026-05-07)

New **Heartbeats** feature — always-on agent runners that fire on a fixed interval (5 min – 24h) and can be paused/resumed at any time.

### Architecture
- New `heartbeats` table: `id, title, description, agent_path, prompt, interval_minutes, active, last_run_at, next_run_at`
- `agent_jobs.heartbeat_id` column added: heartbeat jobs are regular agent jobs with `task_id = NULL` and a `heartbeat_id` FK
- Scheduler in `ipc-handlers.startBackgroundWorkers`: runs every 60s, calls `getDueHeartbeats()`, creates an agent job + updates `next_run_at` for each due heartbeat. Skips any heartbeat that already has a queued/running job to prevent pile-up
- MCP tools in `mcp/tools/heartbeats.js`: `list_heartbeats`, `create_heartbeat`, `update_heartbeat`, `toggle_heartbeat`, `delete_heartbeat`, `list_heartbeat_jobs`

### UI
- **⚡ Heartbeats** sidebar tab (below Habits)
- Card-based list with pulse indicator (animated blue when running, green when active, gray when paused)
- Play/pause toggle button per card
- Expandable job history showing last 10 runs with status and result preview
- Inline create and edit forms with interval picker (5min → 24h)

## 1.2.0 — Reading view, task type toggle, smart new-task form, Code view idle section (2026-05-06)

### Reading view (`task_type = 'reading'`)

New `task_type` value `'reading'` routes tasks to a dedicated **📖 Reading** sidebar section, keeping them off the Priority view. Same pattern as the Coding view.

- Sidebar nav item added between Code and Projects
- `getReadingTasks()` in `db-worker.js`: queries `task_type = 'reading'`, ordered by priority then created date
- `tasks:reading` IPC handler + `fetchReadingTasks()` in `api.ts`
- `ReadingView.tsx`: simple list, no polling needed (no agent jobs)
- MCP `create_task` / `update_task` / `search_tasks` all accept `reading` as a `task_type` value

### Task type toggle in detail panel

Tasks of type `task` (the default) now show a **Type** row in the detail panel with ⌨ Coding and 📖 Reading pills. Clicking a pill toggles that type on; clicking it again resets back to `task`. Hidden for events and reminders.

Previously, setting `task_type = 'coding'` could only be done via MCP or by assigning an agent with `"coding": true`. Now any task can be manually routed to the Code or Reading view from within the UI.

### Code view: idle tasks now visible

**Bug fix (pre-existing):** `CodeAgentsView` only rendered Running and Queued sections. Tasks with `task_type = 'coding'` but no active agent job (idle between pipeline stages, completed job, failed job) were fetched but never displayed — blank screen with tasks.

Added an **⌨ Idle** section for all coding tasks not currently running or queued. The empty state message also updated from "No active code agents running" to "No coding tasks."

### New task form improvements

- **Project field** is now a combobox (`<input list>` + `<datalist>`) instead of free text. Options are filtered to projects whose `context` matches the selected context (or projects with no context). Free-text entry still works for new project names.
- **Agent dropdown** now filters live by both context **and** project. As context or project changes, the agent list narrows in real time. If the currently-selected agent no longer matches, it's cleared automatically.
- Changing context clears project and agent (since both lists change).

### Files changed

- `ui/src/types/task.ts` — added `'reading'` to `task_type` union
- `db-worker.js` — added `getReadingTasks()`; added to exports
- `ipc-handlers.js` — added `tasks:reading` handler
- `ui/src/api.ts` — added `fetchReadingTasks()`; added `fetchProjectSummaries` import to `CreateTask`
- `ui/src/components/ReadingView.tsx` — new component
- `ui/src/components/Sidebar.tsx` — added `'reading'` to `NavSection`, 📖 Reading nav item
- `ui/src/App.tsx` — routes `nav === 'reading'` to `ReadingView`
- `ui/src/components/DetailPanel.tsx` — added `SPECIAL_TYPES` / `SPECIAL_TYPE_LABELS`; Type row with Coding + Reading pills
- `ui/src/components/CodeAgentsView.tsx` — added Idle section; fixed empty-state message
- `ui/src/components/CreateTask.tsx` — project combobox with context-filtered datalist; agent filter includes project; `handleContextChange` / `handleProjectChange` handlers
- `mcp/tools/tasks.js` — updated all `task_type` descriptions to include `reading`

## 1.1.1 — Sidebar nav, Code view, coding task type, MCP auto-restart (2026-05-05)

### Sidebar navigation

The top tab bar has been replaced with a 160px left sidebar. Nav items:

| Item | Key | Shows |
|------|-----|-------|
| ★ Priority | `priority` | Tasks needing human attention today |
| ⌨ Code | `code` | All tasks with `task_type = 'coding'` |
| ⊞ Projects | `project` | Tasks grouped by context → project |
| ≡ Backlog | `backlog` | Backlog tasks |
| ◎ Habits | `habits` | Daily habits |

The sidebar handles the macOS traffic-light drag zone (top 44px). Utility buttons (New Task, Daily Note, Settings, Theme) moved to the sidebar bottom. The date nav and terminal/refresh controls remain in a slim content-area header above the main panel.

The single `nav: NavSection` state in `App.tsx` replaces the previous `screen` + `view` pair.

### `task_type = 'coding'` and the Code view

**The problem:** Autonomous coding agents run for long periods (15–60+ minutes) with only occasional human review points. They cluttered the Priority view, making it hard to see what actually needed attention.

**The solution:** A new `task_type` value `'coding'` routes tasks to the Code view permanently. Priority view excludes `task_type = 'coding'` entirely. The Code view is the holding area for anything in the coding pipeline.

#### Feedback loop (human review)

When a coding task needs human review, the monitoring agent calls:
```
update_task({ task_id: "...", task_type: "task" })
```
This moves the task from Code → Priority, where it appears like a normal task. Once the human gives feedback and hands it back to the pipeline, the agent sets `task_type` back to `'coding'` to return it to the Code view.

#### Auto-set on agent start

Add `"coding": true` to an agent's `agent.config`. When the Qalatra job runner starts that agent's job, it automatically sets `task_type = 'coding'` on the task:

```json
{
  "name": "FlightDesk Builder",
  "command": "node build-pipeline.js {spec_file}",
  "coding": true
}
```

No AI involvement needed — the runner does the flip as soon as it starts executing.

#### MCP tool changes

- `create_task` and `update_task`: `task_type` now accepts `'coding'` in addition to `task | event | reminder`.
- `search_tasks`: new `task_type` filter parameter. The monitoring agent can find all its work with:
  ```
  search_tasks({ task_type: "coding", status: "active" })
  ```
- `update_task` is the signal for "needs human review" — set `task_type: "task"` to surface in Priority, set `task_type: "coding"` to return to Code view.

#### Key behaviors

- Coding tasks at rest between pipeline stages stay in the Code view (not just when an agent is actively running).
- `agent_job_status` (queued/running/done/failed) still drives the visual spinner within the Code view.
- Completed/archived coding tasks disappear like normal tasks — they don't persist in the Code view.
- The sidebar badge on ⌨ Code shows the count of active agent jobs (`agent_job_status = running | queued`) from today's task data.

#### Files changed

- `ui/src/types/task.ts` — added `'coding'` to `task_type` union
- `ui/src/api.ts` — added `coding` field to `Agent` interface; added `fetchCodingTasks()`
- `db-worker.js` — added `getCodingTasks()` (queries `task_type = 'coding'`, not done/archived)
- `ipc-handlers.js` — added `tasks:coding` IPC handler; `scanAgents` includes `coding` field; job runner auto-sets `task_type = 'coding'` when `cfg.coding === true`
- `ui/src/components/CodeAgentsView.tsx` — new view component, polls every 5s when agents active
- `ui/src/components/TaskList.tsx` — `PriorityView` filters out `task_type === 'coding'`
- `mcp/tools/tasks.js` — updated `task_type` descriptions; added `task_type` filter to `search_tasks`

### MCP server auto-restart via launchd

> Historical standalone setup. Current installs let Qalatra Server start MCP. Do not run
> a second copy under launchd alongside it.

**The problem:** The Qalatra MCP server (port 3457) had no process supervisor. A crash left it down until manually restarted. Agent tool calls during that window hung for the full timeout (observed: 60+ minutes). The coding pipeline runs every 30 minutes unattended — one crash = one wasted hour.

**The solution:** A launchd plist at `~/Library/LaunchAgents/com.qalatra.mcp.plist` supervises the MCP server process. On crash, launchd restarts it within 5 seconds.

#### Ownership model

launchd starts the MCP server at login. Electron already has an `isPortTaken(3457)` check in `startMcpServer()` — when launchd owns the port, Electron silently skips spawning its own. All requests route through the supervised process.

When Electron is also running (e.g., dev mode), both attempt the port:
- launchd service starts first (at login), takes port 3457
- Electron opens, finds port taken, skips spawning — no conflict

#### Port conflict handling

Previously, `EADDRINUSE` caused `process.exit(1)`, making launchd restart every 5 seconds and spam the log. Fixed: the server now retries internally every 30 seconds on port conflict, staying alive until the port becomes free. Real crashes still exit with code 1, triggering a launchd restart within 5 seconds.

#### Plist location

- Active: `~/Library/LaunchAgents/com.qalatra.mcp.plist`
- To print the legacy plist on macOS, run `node scripts/render-mcp-plist.mjs`.

Key plist settings:
```xml
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>5</integer>
<key>RunAtLoad</key><true/>
```

The generator uses the current Node executable, checkout and home directory. Set `TASKOS_DB_DIR` and `TASKOS_SETTINGS_FILE` to override the database and settings locations. Regenerate after moving the checkout or changing Node installations.

Logs: `~/Library/Logs/qalatra-mcp.log`

To reload after changes: `launchctl kickstart -k gui/$(id -u)/com.qalatra.mcp`

#### `ping` health-check tool

A new `ping` MCP tool returns immediately with `{ ok: true, ts: "..." }`. Agents can call it before starting a pipeline run to verify MCP is reachable in <1s rather than waiting for a tool timeout to discover the server is down.

```
ping({})  →  { "ok": true, "ts": "2026-05-05T13:00:00.000Z" }
```

#### Files changed

- `mcp/tools/health.js` — new file, exports `ping` tool
- `mcp/http-server.js` — imports health tools; `EADDRINUSE` now retries every 30s instead of crashing
- `~/Library/LaunchAgents/com.qalatra.mcp.plist` — launchd service definition
- The original repository copy was replaced by `scripts/render-mcp-plist.mjs` on 2026-12-16.

## 1.0.73 — Inbox, collapsible sections, agent indicator (2026-04-27)

### Inbox
- Agent-created tasks can now be flagged as `inbox = 1`, placing them in a separate triage area at the top of the today view (open by default).
- Inbox tasks are excluded from the overdue/dueToday/active lists so they don't pollute the main task view.
- Each inbox task shows a **Schedule →** button that clears the inbox flag and moves it into the regular task list.
- MCP `create_task` and `update_task` both support the `inbox` boolean field.

### Collapsible Scheduled and Snoozed sections
- The today view now shows **Snoozed** (time-deferred tasks) and **Scheduled** (autorun tasks not yet fired) as collapsible sections at the bottom, collapsed by default.
- Collapse state persists across page loads via localStorage.
- Scheduled tasks (autorun with no job yet) are filtered out of the main task list and shown only in the Scheduled section.

### Agent running indicator redesign
- Replaced the tiny spinning `⟳` with a 10px amber pulsing circle for running jobs, and a hollow muted circle for queued jobs.
- The green ★ (done) and red ✕ (failed) indicators are unchanged.

### DeferredSection component
- Extracted reusable `DeferredSection` component used for Inbox, Snoozed, and Scheduled sections.
- Header style matches the Tasks section: 12px, uppercase, bold, with icon and count on the same line.
- Accepts a `defaultOpen` prop (defaults false) with localStorage override.

## 1.0.72 — Autorun timezone fix, snoozed task wake-up, meeting attachments (2026-04-29)

### Autorun timezone fix
- Fixed a bug where agent autorun tasks fired at 8 PM local time instead of their scheduled time for users in negative UTC offsets (e.g. US Eastern).
- **Root cause:** `getAutorunTasks()` in `db-worker.js` used `date('now')` (UTC) for the due-date check but `time('now', 'localtime')` (local) for the time check. For UTC-4 users, after 8 PM local the UTC date had already rolled to the next day, making the next day's task appear immediately eligible.
- **Fix:** changed `date('now')` to `date('now', 'localtime')` so both checks use local time consistently.

### Snoozed task wake-up without restart
- Snoozed tasks with a past `surface_after` are now activated every time the today view loads, not only on app startup.
- Previously the wake-up query only ran once in `migrate()` at launch. Tasks snoozed by the EOD agent overnight would not surface until the app was restarted.

### Meeting view attachments
- Attachments are now listed in the Meeting view panel below the agenda items.
- Event cards show a 📎 indicator when attachments are present.
- `attachSubtasks` now returns `attachment_count` so the indicator is available without a separate fetch.

### MCP update_task accepts `notes` as alias for `description`
- `update_task` now accepts either `description` or `notes` — whichever the agent uses. Normalised server-side before write.

## 1.0.71 — Update banner, terminal layout fix, cascade delete, full agent context (2026-04-17)

### In-app update banner
- Replaced the native `dialog.showMessageBox` update flow with a slim 32px banner at the bottom of the app.
- `autoDownload` is now `false` — finding an update never triggers a background download automatically.
- On launch and every 4 hours, the app silently polls for a new version. If one is found, the banner appears with a **Download** button.
- Manual "Check for Updates…" from the menu shows all states: checking (spinner), up to date (auto-dismisses after 3s), and error.
- Download progress shows a progress bar in the banner. Once downloaded, the banner turns green with a **Restart & Install** button.
- All states can be dismissed with ✕ except checking/downloading (which transition automatically).

### Terminal no longer overlays task list
- The docked terminal panel now participates in the flex column layout instead of floating as a fixed overlay over the content.
- Added `inline` prop to `BottomPanel` — when set, the panel is `position: relative` and pushes the layout up rather than covering it. Settings and DailyNote retain their fixed-overlay behavior.
- Removed the `paddingBottom` hack in `App.tsx` that was compensating for the overlay.

### Cascade delete fix
- Deleting a task now correctly removes all dependent records first: `notes`, `agent_jobs`, `attachments`, and `sync_log`, for both the task and any subtasks.
- Fixed in both `db-worker.js` (UI path) and `mcp/tools/tasks.js` (MCP/Claude path). Previously the UI path only cleaned `agent_jobs`, leaving notes and attachments behind and causing silent failures when FK constraints were enforced.

### Full context passed to agents
- Agent jobs now include the full task context in the prompt: title, description, attached links, attached files, and the full existing notes/conversation history.
- Applied to all three launch paths: MCP `queue_agent_job` tool, UI "Run Agent" button (`createAgentJob` in db-worker), and the autorun scheduler (`autoRunAgents` in ipc-handlers).
- `autoRunAgents` now calls `createAgentJob` directly instead of building its own minimal prompt, ensuring consistent context across all launch paths.

## 1.0.70 — Terminal & MCP stability fixes (2026-04-16)

### Terminal reopen fix
- Closing and reopening the terminal panel now works reliably every time.
- **Root cause:** the old pty's `onExit` callback fired asynchronously after the new pty was already spawned, nulling out `ptyProcess` and sending a spurious `terminal:exit` event to the renderer. This left the new pty unreachable (input silently dropped) and showed a false "Process exited" message.
- **Fix:** each `onExit` closure now captures its own `thisPty` reference and only clears `ptyProcess` / notifies the renderer if it's still the active process.

### MCP HTTP server crash fix
- The MCP HTTP server no longer crashes with `ERR_HTTP_HEADERS_SENT` when a long-lived SSE connection hits the 30-second timeout.
- **Root cause:** the timeout handler called `res.writeHead(504)` without checking `res.headersSent`. For SSE (GET) connections, headers are sent immediately when the event stream opens, so the timeout fired on a half-open connection and threw.
- **Fix:** added `!res.headersSent` guard — the timeout now just destroys the socket for already-streaming connections instead of trying to write a new status line.

## Unreleased — Project-scoped agent filtering

### agent.config `project` field
- `agent.config` now supports a `project` field alongside `context`.
- Agent picker in the detail panel filters to: global agents (no context, no project) + agents whose context matches the task AND whose project matches the task (or have no project set).
- This allows multiple repos under one context (e.g. `northwind`) to each have their own coding agents without polluting each other's task views.

### Context + project migration
- Five related repositories now share a context and use a distinct `project` for each repository in their agent configs and plan agents.
- `store-core` agents moved to `context: northwind, project: store-core`.
- `store-web` agents moved to `context: northwind, project: store-web`.

## 1.0.67 — Link chips, agent output rules, recurrence + view fixes, HTTP timeout (2026-04-14)

### Link chips with labels
- All attached links now render as chips showing icon + name (e.g. "Asana", "Linear", "FlightDesk") in both the task row and detail panel. Previously icon-only.
- Unknown URLs fall back to the hostname as the label.
- `detectPlatform()` in `constants.ts` is the single source of truth for platform detection and display names.
- Platform icons updated: FlightDesk now uses its real SVG logo instead of a placeholder triangle.

### Agent output rules
- `agent.config` now supports an `output_rules` array. Rules define regex patterns to match against agent stdout and actions to take when they match.
- Currently supported action: `add_link` — extracts a capture group from the output and adds the interpolated URL as a link on the Qalatra task.
- Example: capture a FlightDesk task ID from `flightdesk register` output and attach the FlightDesk task URL automatically.
- Rules are per-agent and live in the agent's own repo — nothing ships globally with Qalatra.
- Rule format:
  ```json
  {
    "output_rules": [
      {
        "pattern": "Task ID: ([a-f0-9-]{36})",
        "action": "add_link",
        "url": "https://yourapp.com/tasks/{1}"
      }
    ]
  }
  ```

### Bug fixes
- **Weekly recurrence cadence**: `nextRecurrenceDate` now uses `baseDate` as `dtstart` with `rule.after(dtstart, false)` (exclusive) instead of day+1 with inclusive. `FREQ=WEEKLY` without `BYDAY` was anchoring to the completion day's weekday rather than the original task day, causing a Monday task completed on Tuesday to recur on Tuesday. Now correctly recurs on the following Monday.
- **Future view showing completed tasks**: The future `scheduled` query now filters `status = 'active'` only. Previously `status != 'snoozed'` allowed done tasks (e.g. tasks previously deferred which had a future `due_date` set) to appear in forward date views after being completed.

### MCP HTTP server timeouts
- Per-request timeout of 30 seconds: if a request hasn't completed, the server sends a `504` JSON-RPC error and destroys the socket. Prevents stale connections from blocking indefinitely.
- `keepAliveTimeout` (65 s) and `headersTimeout` (31 s) added to the server instance.

## 1.0.60 — Habit recurrence_days: specific day scheduling (2026-04-04)

- **New field**: `recurrence_days TEXT` added to the `habits` table (migration runs on startup). Stores comma-separated day abbreviations: `mon,wed,fri` or `tue,thu` etc.
- **Filtering logic**: `isHabitDueOn()` in both `db-worker.js` and `mcp/tools/habits.js` checks `recurrence_days` first — if set, only fires on those days. Existing habits with no `recurrence_days` behave exactly as before.
- **Habits screen shows all habits**: `listHabits` no longer filters by due-today — all active habits are always shown. The task screen inline habits list still filters to due-today only.
- **Day picker UI**: When creating or editing a habit with recurrence = "Weekdays", a row of day chips (Mo Tu We Th Fr Sa Su) appears. Selected days are highlighted green and stored as `recurrence_days`.
- **Inline edit UI**: Each `HabitRow` now has a ✎ button (visible on hover) that expands an inline edit form — title, notes prompt, recurrence + day picker. Also includes an Archive button.
- **Day badge**: Habits with `recurrence_days` show a compact badge (e.g. `Mo We Fr`) next to the title.
- **MCP tools updated**: `create_habit` and `update_habit` both accept `recurrence_days`. Set to empty string to clear.

## Unreleased — Light/dark mode + configurable color tokens

- **Architecture**: Color token system in `ui/src/lib/theme.ts` — 9 named tokens (`bg`, `surface`, `surface2`, `border`, `text`, `muted`, `accent`, `panelBg`, `inputBg`) with full dark and light presets.
- **ThemeProvider** (`ui/src/lib/ThemeProvider.tsx`): React context that reads mode + per-token overrides from `localStorage`, merges with the active preset, and applies all tokens as CSS custom properties on `:root` via `style.setProperty`. Applied synchronously in `main.tsx` before first render to prevent flash.
- **Mode selection**: System (follows OS preference, watches `prefers-color-scheme` changes), Light, or Dark. Persisted in `localStorage`. Header has a ◑/☀/☾ cycle button. Settings panel has a 3-way mode selector.
- **Token editor** in Settings → Appearance: color pickers for each of the 9 tokens, live preview, "Reset to Dark" / "Reset to Light" / "Reset to Preset" buttons.
- **CSS updated**: All hardcoded background/text/border colors in component CSS files replaced with `var(--panel-bg)`, `var(--input-bg)`, `var(--text)`, `var(--muted)` etc. Semantic status colors (red/amber/green for error/warning/success) kept hardcoded since they don't vary by theme.

## 1.0.23 — Fix SQLite busy_timeout on openDb (2026-03-28)

- **Root cause**: `openDb()` in `mcp/db.js` called `db.pragma('journal_mode = WAL')` and `initSchema()` with `busy_timeout = 0` (default). When API and MCP processes start simultaneously, the process that loses the WAL write lock race fails instantly with `SQLITE_BUSY` — no retry, silent error. This left `_db = null` in the API, causing every subsequent request to fail.
- **Fix**: Move `db.pragma('busy_timeout = 5000')` to the top of `openDb()`, before `journal_mode` and `initSchema()`, so both processes wait up to 5s per lock acquisition instead of failing immediately.

## 1.0.22 — Definitive production connectivity fix (2026-03-28)

- **Root cause (final)**: `server.listen()` was called AFTER `getDb()` → `migrate()`. On first launch, `migrate()` blocks the Node.js event loop for up to 60s (each of 12+ `ALTER TABLE` statements waits up to `busy_timeout = 5000` ms for WAL write locks held by the simultaneously-starting MCP process). Electron's 15s poll expired before the port was ever bound.
- **Fix 1**: Move `server.listen()` BEFORE `getDb()` in `api.js`. Wrap DB init in `setImmediate()` so the port binds immediately on startup; migrations run in the background.
- **Fix 2**: Switch production Electron window from `win.loadURL('http://127.0.0.1:3456')` to `win.loadFile('ui/dist/index.html')`. UI now loads from disk — zero dependency on the API being ready for initial render. Eliminates the whole retry loop.
- **Fix 3**: Add `Access-Control-Allow-Origin: *` CORS headers to `api.js` request handler so `file://` origin requests from the renderer are accepted.
- **Fix 4**: Expose `apiBase = 'http://127.0.0.1:3456'` via `preload.cjs` contextBridge so the renderer knows the absolute API URL.
- **Fix 5**: Add `API_BASE` constant to `ui/src/api.ts` and prefix every `fetch()` call and WebSocket URL across all UI files (`api.ts`, `DetailPanel`, `HabitInlineRow`, `HabitRow`, `HabitsView`, `TaskList`, `Terminal`, `Settings`, `EmailPreview`, `MdView`) so all requests use absolute URLs in production.

## 1.0.21 — Production connectivity fix (2026-03-27)

- **Root cause**: API server and MCP server both bound to `127.0.0.1` (IPv4 only). On macOS Monterey+, `/etc/hosts` maps `localhost` to both `127.0.0.1` AND `::1`. Electron's Chromium renderer may resolve `localhost` to `::1` first; with nothing listening on IPv6, connections hang. This caused "Loading..." forever on any machine that wasn't Morgan's dev box.
- **Fix 1**: Changed `server.listen(PORT, '127.0.0.1')` → `server.listen(PORT)` in both `api.js` and `mcp/http-server.js`. Node.js now listens on `::` (dual-stack), accepting both IPv4 and IPv6 connections.
- **Fix 2**: Changed `win.loadURL('http://localhost:3456')` → `win.loadURL('http://127.0.0.1:3456')` to force IPv4 directly, eliminating the resolution ambiguity.
- **Fix 3**: Added `did-fail-load` retry loop (up to 20 retries × 500ms). If the API isn't ready when the window first opens, the window retries instead of showing a dead error page.
- **Fix 4**: Extended the API ready-check polling from 20 × 200ms (4s) to 75 × 200ms (15s). First launch on a new machine needs time for DB schema init.

## 1.0.20 — SQLite singleton fix (2026-03-28)

- **Root cause**: `api.js` called `openDb()` on every request, which ran `initSchema()` + `migrate()` (15+ SQL writes) on every `/api/tasks` hit. Multiple simultaneous open DB connections in WAL mode caused write-lock contention that could stall the event loop indefinitely, manifesting as "loading..." forever on the remote x64 machine.
- **Fix**: Replaced all per-request `openDb()` calls with a singleton `getDb()` — one connection opened once, migrations run once at startup. Added `busy_timeout = 5000` pragma.
- Added `settings.logosDir` so users could override the default location for logos.
- **Added**: Request logging for `/api/tasks` to help diagnose future hangs.

A running list of ideas, rough edges, and improvements to iterate on as we use the system.

---

## Known Gaps (discovered in first real use)

_All resolved. See Shipped section._

---

## Immediate Next (before / during first real use)

_All resolved._

---

## Web UI Improvements

- **Context registration** (2026-03-20) — `contexts` table in SQLite seeds 7 defaults on first run. `GET/POST/PUT/DELETE /api/contexts` endpoints. `create_context` MCP tool. `list_contexts` upgraded to JOIN against table so it returns `label` + `color` alongside task counts. UI reads contexts from API via `ContextsProvider` React context — dropdowns in CreateTask and DetailPanel are now dynamic. All badge rendering (`TaskRow`, `TaskList`, `BacklogView`, `EventCard`, `MeetingView`) uses `useContexts()`. Settings panel has a full Contexts management section: color picker, edit, delete, add new.
- **Full rrule.js recurrence** (2026-03-10) — replaced simple `daily|weekly|monthly` with full RRULE support via `rrule.js`. Stores `FREQ=MONTHLY;BYMONTHDAY=1` style strings. Backward compatible with legacy shorthands. Picker in detail panel: daily, weekdays, weekly (day checkboxes), monthly (day of month). Preview shows human-readable text + next occurrence date. `nextRecurrenceDate` and `rruleToText` in `mcp/db.js`. First task: Cursor invoices on 1st of month.
- **Editable due date in detail view** — clicking a task title opens the detail panel, but there's no way to set/change `due_date` from there. Should be an inline date input (or datetime-local) directly in the detail view so you don't have to ask Claude to update it.

---

## Tool UX Improvements

- **Bulk triage** — `snooze_all_active` or `defer_context` to mass-push a context's tasks when you know a client is on hold. One call instead of N.
- **`get_tasks_by_source`** ✅ (2026-03-15) — look up tasks by source system + optional context/status/source_id. e.g. "all asana tasks in northwind", or dedup check by exact source_id.
- **`list_tasks`** — a simple paginated list with optional filters, separate from `search_tasks`. Search implies keyword; list implies browse.
- **`get_context_summary`** — count of active/backlog/snoozed per context. Good for "what's the Northwind load right now?" questions.

---

## Shipped

- **Mobile agent assignment** (2026-06-29) — Mobile task detail now has an editable Agent row even when no agent is assigned, backed by a searchable bottom-sheet picker filtered by the task's context/project. Mobile task creation also loads agents and can set `agent_path` at creation time, matching the desktop create/detail assignment path.

- **Tools reconnect replaces stale refresh** (2026-06-29) — Mobile and desktop Tools now use one reconnect action that creates a fresh Box Web proxy session and remaps the current proxied path onto the new ticket. This avoids the previous stale-ticket reload path, which could show 401/Unauthorized after server restarts or expired sessions. The WebView/iframe remains no-store so cached tool shells do not survive releases.

- **Done events stay in Events section** (2026-06-04) — When an event is auto-completed (or manually marked done), it stays pinned in the Events section at the top of Today view rather than falling into "Done Today" with regular tasks. Done events are rendered grayed out (45% opacity) with a strikethrough title and a green ✓ check instead of the mark-done button. The `doneToday` query now excludes events (`task_type != 'event'`); the `events` query no longer filters by `status != 'done'`.

- **Events are records, not tasks** (2026-03-13) — Events (`task_type = 'event'`) are treated as permanent dated records, not action items. `task_type != 'event'` is now applied universally across all active task queries: overdue, due_today, active_count, by_context, still_active, get_todays_tasks, get_overdue_tasks, end_of_day_triage. Events stay pinned to their date indefinitely with no status transitions needed. Added `end_time` (HH:MM) field to schema for start/end metadata and future calendar-sync readiness.

- **`delete_task` + `list_contexts` MCP tools** (2026-03-15) — `delete_task` permanently removes a task and its subtasks (mirrors the existing HTTP DELETE endpoint). `list_contexts` returns all contexts with active/snoozed/backlog/done counts — useful at session start and briefings.

- **`create_task` accepts `status`** — already implemented; `status` defaults to `active`.

- **Events excluded from overdue** (2026-03-13) — `morning_briefing` and `afternoon_briefing` overdue queries now filter out `task_type = 'event'`. Past events stay pinned to the day they occurred in the UI; they should never surface as overdue items in briefings.

- **Parent/child task support in briefings** (2026-03-13) — `overdue` and `due_today` now include `parent_id` in results. AI should format child tasks with `--` prefix instead of `-` and not treat them as duplicates of their parent. `update_task` now accepts `parent_id`.

- **`recurrence`** (2026-03-08) — `daily | weekdays | weekly | monthly`. Added to schema, `create_task`, `update_task`. `complete_task` now auto-spawns the next occurrence with `start_date` set to the next recurrence date. Habit tasks created: TryHackMe (weekdays), Vimified (weekdays), Instrument practice x2 (daily).

## Schema Candidates

- **`estimate`** (number, hours) — mirrors Asana's AI-enabled estimation model (1hr = Claude handles it, 2hr = some complexity, 8/16/24 = multi-day). Would make daily load planning much easier.
- **`assigned_to`** (text) — The owner or a teammate. Would enable filtering "what's mine today" vs. "what's waiting on someone else."
- **`blocked_by`** (text, task_id or freeform) — flag tasks that can't move until something else resolves.
- **`linked_url`** — separate from `source_url`. For tasks that are manual but have a related Slack thread, email, or doc.

---

## Daily Rhythm Observations (to be filled in as we use it)

_Add notes here after real sessions — what felt clunky, what was missing, what worked better than expected._

- ...

---

## Bigger Picture Ideas

- **`assigned_to`** — The owner or a teammate. Only relevant once other people's tasks are in the system (via Asana sync or manual entry). Depends on sync layer landing first.
- **Weekly review** — `week_in_review` MCP tool or just a prompt pattern: what was completed, what slipped, what's been in backlog too long. Probably just a good system prompt, not a code change.

_Sync layer, Reflect integration, and Slack/Missive intake were originally deferred to FUTURE_IDEAS.md. The newer agent operating layer roadmap supersedes the "MCP is enough" assumption for high-volume autonomous intake: external systems should feed durable intake records, actions, and handoffs instead of polluting the personal task list._

### Live chats that never started (2026-12-03)

A new Live chat on the laptop showed "No conversation found". Two causes. The terminal manager typed
the start command into the new shell before its line editor was ready, and macOS cuts such a line at
1024 bytes; the chat's system note (837 characters since 1.9.78) pushed the command to ~1,450 bytes,
so the shell got half a command and Claude never started. And launching Live marked the session
started regardless, so every later turn or Live start ran `--resume` on a session Claude never
created. Now a command over 512 bytes or with a newline is written to a private script under
`<dataDir>/terminal-commands/` that the shell sources (it deletes itself first), and a conversation
resumes only a session that exists: a transcript in any Claude profile, or a turn that reported a
session id (codex). Otherwise the reserved id is created.

### Live chats stay running (2026-12-04)

A Live chat is a terminal, so it is no longer paused after 30 quiet minutes by default. It runs
until it is paused or closed. Settings → General → "Live conversation pause" (`conversationIdleMinutes`)
opts back in: blank or 0 means never; a number of minutes pauses a chat quiet that long (never
mid-turn). The 30-minute default had also set up the profile failure behind a dead chat: the pause
sent the next message down the Turns path.

### Paste markers hidden in chats (2026-12-04)

Claude Code saves text pasted into its terminal wrapped in `<pasted_content id="…">` tags (escaped
as `<\pasted_content …>` when the paste itself held some), and the chat showed them. User messages
now go through `stripPasteMarkers` in `server/transcripts.js`, as chat titles already did.

### Messages sent while the agent is busy show in the chat (2026-12-04)

A message typed into a Live terminal while Claude is mid-turn (most often an answer to one of its
questions) is queued, and Claude Code records it only as an `attachment` of type `queued_command`,
never as a `user` record. The chat ignored those records, so the message never appeared in its place
and its "Sent to the terminal" bubble stayed stuck under the newest reply. `applyRecord` in
`server/transcripts.js` now shows a queued `prompt` from a human as a user message; background-task
notifications, which use the same record, stay hidden.

A turn-based message no longer drops out of the chat while its turn starts. A running turn's message
used to leave `pending` as soon as any transcript existed, but Claude writes the message only once it
has started (MCP servers connected), so the chat showed "working…" under the previous turn's last
tool call with the new message nowhere. It now stays pending until the transcript's `last_user_at`
(newest message from the person, reported whatever page was asked for) reaches the turn's start.
The Live "Sent to the terminal" check uses the same field, so incremental polls see it too.

### Clickable links in chats (2026-12-04)

File paths in chat messages (`/Users/…/plan.md`, `~/notes/x.md`, a code span holding one path,
a markdown link to a path or `file://`) are now links, as web addresses already were. Paths inside
code blocks stay text, since they are usually commands. A reply that mentions more than one file or
page also lists them in a row under it. Clicking (`ui/src/components/agents/openChatPath.ts`):

- A Markdown file opens in Qalatra's Markdown editor when the server the app is on can read it (the
  editor reads through that server, so a cloud server's file works when the app is on that server).
- Anything else opens with the computer's default app via the `shell:open-path` IPC, only when the
  chat runs on this computer. Because the path comes from agent text, a file that runs code (an app,
  script, installer, or any executable file) is shown in Finder instead of opened.
- A path in a cloud server's chat that the app can't open says which server holds it.

### Message approvals in Questions (2026-12-04)

A new question type for "check with me before you send this". `ask_question` with
`answer_type: "message_approval"` (or just a `message`) carries the channel (email, Slack, other),
up to 10 messages being replied to, and the draft (to, cc, subject, body). The answers are fixed:
Send, Send my edited version, Ask for changes, Don't send (`server/questions.js`).

- `answer.message_text` is the exact text to send: the draft for Send, the person's own words
  (unsanitized, as typed) for an edit. Agents send only that, and only after approval.
- Ask for changes keeps the card: the agent redrafts and asks again with `replaces: <id>`, which
  reopens the same question with the new draft, bumps `revision`, and shows what was asked for
  (`previous_feedback`). Only the asking agent can redraft, and only an open or sent-back question.
- `get_answers` adds `next`, a sentence saying what to do; the text typed back into a chat says the
  same in words and wraps the approved text in `<message_text>` tags. The chat bubble shows only the
  choice and the text.
- `MessageApprovalCard` lays the thread out like the real channel (email messages as boxes, Slack
  as a channel with initials), folds older messages, and starts folded inside a chat.
- Default if unanswered: nothing is sent.

### Laptop chats run each server's own Claude account (2026-12-04)

A laptop chat (Run on: Laptop, a local copy of a remote server's agent) ran whatever the folder's
`agent.config` named, or this computer's single default command. The folder's `agent.config` is
usually tracked in git and travels from the server, so every server's agents ran on one Claude
account on the laptop.

- Settings → Instances → Local copies has a command per server beside its folder (e.g.
  `CLAUDE_CONFIG_DIR=~/.claude-work claude --dangerously-skip-permissions`). It is kept on the
  device (`QalatraInstance.localCommand`) and sent with each new laptop chat.
- `agent.config` can carry `"local": { "command": "…" }` for one agent that needs something else on
  a laptop. The server ignores it.
- The conversation row stores `local_copy` and `local_command`. `conversationCommand` in
  `server/conversations.js` picks the command for Live and Turns alike: for a local copy,
  `local.command`, then the server's local command, then the usual `conversation_command` →
  plain `command` → default. Server chats are unchanged.
- A chat keeps the command it started with; a changed setting applies to new chats.

### Close keeps trying until the chat closes (2026-12-04)

Close runs the agent's wrap-up routine. When the reply did not carry `[[ready-to-close]]` (the agent
said something was still open, or forgot the line), a Live chat kept the button grey ("Wrapping
up…") for good, and a Turns chat ran the whole routine again on the next Close. The only way out
was the ▾ menu's "Close now".

Now Close starts a closing state that lasts until the chat closes:
- `closing` stays set through later messages. Every reply is checked for the marker (Turns in
  `noteConversationTurnFinished`, Live in the sweep), so the first time the agent says nothing is
  left open, the chat closes with no second click.
- Each message sent while closing carries a reminder of the marker inside `<qalatra-note>` tags,
  which `stripQalatraNotes` hides from the chat and from pending messages.
- The button reads "Closing… Close now" and closes at once. The ▾ menu's "Don't close" calls it off
  (`PATCH closing: false`). The chat list shows "Closing".

### Meetings as a run sheet (2026-12-07)

The meeting screen was an agenda checklist beside one big notes box, with the real agenda usually
pasted into the description. It is now a run sheet (`ui/src/components/MeetingView.tsx`), built on
what a task already stores (`server/meeting-record.js` documents the mapping): the event's
description is the goal; each subtask is a timed block (`time_estimate` = minutes, start times count
from `event_time`, the current block is marked Now); each subtask of a block is an item to cover
(done = covered, description = prepared answer, notes = what was said, tags = Bug / Missing /
"Spend time here"). Wrap up holds "Anything else" (notes), a pasted transcript and a recording link
(new `transcript`, `recording_url` columns). Follow-ups are tasks tagged `meeting:<id>`.

**Finish meeting** saves one Markdown record on the meeting (`outcome`) and copies it as a prompt;
**Copy prompt** does the same without saving. MCP `get_meeting` returns the record, so an agent told
"this meeting happened" can read everything from the id, and its description tells an agent how to
set one up. Clicking an event's title opens the meeting, never the task panel. API:
`GET /tasks/:id/meeting`, `POST /tasks/:id/meeting-finish`.

### Mobile chat opens at the newest message and holds still (2026-12-24)

A long conversation in the mobile app opened partway up its history, and the screen jumped while
the agent was replying. Both came from `mobile/src/screens/agents/ChatScreen.tsx` drawing the chat
top to bottom and pushing it down with `scrollToEnd`:

- the one `scrollToEnd` after load ran when only the first few rows had been measured, so it went
  to an estimated end, further off the longer the chat;
- the "follow new messages" effect watched the item count, which is always 80 once a chat is past
  the 80-item window, so it never ran again;
- every poll replaced the window, dropping the oldest row (which shifts everything on screen) while
  the last item and the block under it grew unfollowed.

The list is now inverted: the newest row is first and drawn at the bottom, so the chat opens on it
with no scroll call. `maintainVisibleContentPosition` leaves a reader who scrolled up where they
are and takes a reader near the bottom back to it; a "Latest" button shows while reading back.
`mobile/src/lib/chatRows.ts` folds each poll into the rows already held (older rows are kept, up to
400, and an unchanged item keeps its object), and rows are memoized, so markdown is not parsed again
every 3 seconds. Covered by `npm run test:mobile-chat-rows`.

Checked by type check, that test and a bundle export only: the scroll behaviour itself has not been
watched on a phone by the agent that built it. Still missing on mobile: loading messages older than
the newest window.
