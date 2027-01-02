# Job alerts

A failed or timed-out job opens an incident on the server that ran it, and Qalatra
raises a card in the Questions inbox. No job is retried by the alert system.

## What the card says

The card is written for a person, not as a log:

1. which job didn't finish (`Didn't finish: Weekly report`);
2. why, in everyday words: it ran out of time, hit a usage limit, ran out of memory,
   couldn't start, stopped with an error, or its login expired;
3. whether it will run again by itself (a heartbeat does at its next scheduled time,
   a task does not);
4. the one thing to do;
5. that Qalatra raised the card, on which server, and how often it has failed.

The failure class, timestamps, agent folder, job id and a sanitized error excerpt are
under **Technical details**, with a button for the full job log. The full log stays on
that server.

## Buttons

A card offers only the buttons that do something for that failure.

| Button | Offered for | What it does |
|---|---|---|
| **Run it again** | A heartbeat that is on, or an active task with an agent that no outside orchestrator runs. Only when nothing is already queued or running for it. Never for a login or a job with no task. | Queues one run. A task resumes its session where one survived. One press queues at most one run. |
| **Open the task** | A failure that has a task. | Opens the task. The card stays open. |
| **Pause this heartbeat** | A heartbeat failure. | Turns that schedule off. Only the owner can. |
| **Dismiss** | Every card. | Closes the card. Nothing more is sent about this failure unless a job fails again. |

A dismissed failure stays listed as an open incident, because the job is still failing.
When a job fails again after its card was answered or dismissed, a new card is raised.
A failed login check alone does not raise a dismissed login card again.

## When a card goes away by itself

- **The job works again.** A successful run resolves the incident. An open card turns
  into "Working again" and can be dismissed.
- **The work is closed.** When the task behind a failure is completed, archived or
  deleted, its heartbeat is deleted, or its agent folder no longer exists, the incident
  closes and its card is withdrawn. There is no reminder and no "Working again" card.
  Failures are kept per task, so closing one task never clears another task's failure
  in the same folder. A run that ends badly after its task was already closed raises
  no card. Closes made in the app take effect at once; closes made by an
  agent through MCP take effect within 30 seconds.

There is one reminder, at three failures or six hours, whichever comes first, and only
while the card is open and with the person. An answered or dismissed card, a card an
agent still has, and a heartbeat that has been turned off get none.

Settings → Instances and Heartbeats show current failures. Read the same data
through MCP list_incidents and get_incident or the authenticated API at
`/api/v1/incidents` and `/api/v1/incidents/:id`. Default status is open. An incident
carries `dismissed_at` when its card was dismissed and `closed_reason` (`task_closed`,
`heartbeat_deleted` or `agent_removed`) when it closed because its work did.
An outage affecting the same login groups across heartbeats on the box.
Existing cumulative failure counts remain. Incidents opened before failures were kept
per task are closed by the same rules, judged by the tasks in their own history.

## An agent first (optional)

By default every card goes to the person. A server that accepts delegate agents
(`QALATRA_DELEGATES`, see [question-delegates.md](question-delegates.md)) can send
failure cards to one of them first:

```json
{"jobAlerts":{"agentFirst":"Assistant"}}
```

with a delegate of that name configured on the same server:

```json
[{"name":"Assistant","principal":"Example Owner","sha256":"<digest of the delegate key>","agent_paths":["/home/example/agents/assistant"]}]
```

- The card is addressed to that agent and stays out of the person's inbox and counts.
  The agent can run the job again, dismiss the card, or hand it to the person with
  `hand_question_to_person`. It cannot pause a heartbeat.
- A card the agent has not answered comes back to the person after four hours, like
  any addressed card.
- The card goes straight to the person when the name is not a configured delegate,
  when the failed job is that agent's own (its folder is one of the delegate's
  `agent_paths`, or is named after it), and always for logins. A login card
  (`auth_expired`, `auth_expiring`) can only be answered by the person.
- A push notification waits while the agent has the card. It is sent when the card
  comes back to the person and dropped when the agent deals with it. Webhooks are
  not held.

## Configuration

The optional server settings.json object has these defaults.

```json
{"jobAlerts":{"questions":true,"loginProbe":true,"probeHours":6,"reminderRuns":3,"reminderHours":6,"push":true,"webhook":true,"sms":false,"agentFirst":null}}
```

There is no Settings screen for these yet: edit the `jobAlerts` object in the server's
settings.json. It is read on every use, so a change needs no restart.

Keep credentials in the server service environment. Restart after changing it.

* The probe runs `claude auth status --json` without a prompt. It can detect a reported
  logout or expiry. A local status alone cannot prove that a remote token works.
  If the default command is absent from the service PATH, the probe also checks
  `~/.local/bin/claude`. Omit `claudeBin` for automatic discovery. An explicit
  executable always wins. An inconclusive probe logs a warning without opening an incident.
  Missing CLI, timeouts and unrecognized output are inconclusive. A real authentication
  failure needs a successful run with the matching login to recover.
* CLAUDE_CODE_OAUTH_TOKEN is passed through to jobs. Set QALATRA_CLAUDE_TOKEN_EXPIRES_AT
  to an ISO timestamp if the configured token is opaque. Warnings begin within 14 days
  when an expiry is known. Disable loginProbe for boxes without Claude.
* Push is inactive without QALATRA_ALERT_EXPO_TOKENS (comma-separated owner device
  tokens). Expo gets only box name, class, notification kind and incident ID.
* Webhooks are inactive without both QALATRA_ALERT_WEBHOOK_URL (HTTPS) and
  QALATRA_ALERT_WEBHOOK_SECRET. Use a trusted endpoint. The signed JSON includes
  local identifiers, paths, title, sanitized error, timestamps, count, incident_id
  and state (opened, updated, reminder or recovered). Verify x-qalatra-signature
  as sha256= followed by the hex HMAC-SHA256 of the raw request body. Deduplicate
  retries by x-qalatra-event-id. Only webhooks get individual count updates.
  A failure that closed because its work was closed is sent as recovered with one
  extra field, closed_reason. A job that fails again after its card was answered or
  dismissed is sent as opened again, with the same incident_id and the running count.
  Dismissing a card sends nothing.
  SMS is reserved and off. A controller can route notifications separately.

## Privacy release checks

Run scripts/check-product-privacy.mjs with the desktop build, hosted build and
iOS and Android Expo exports. Run scripts/test-product-privacy.mjs with Chromium
and Playwright as in CI. The latter exercises synthetic sign-in, pairing and
navigation against an isolated server. It checks browser requests. Native exports
are static checks only. Inspect device and packaged application network traffic
separately on release hardware, including sign-in, pairing, navigation and errors.
Keep real workspace data and credentials out of fixtures and evidence.
