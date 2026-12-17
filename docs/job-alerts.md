# Job alerts

A failed or timed-out job opens an incident on the server that ran it. The Questions
inbox shows a sanitized excerpt and a link to the full job log. The full log stays
on that server. Repeated failures update the same open card. There is one reminder
at three failures or six hours, whichever comes first. Answering acknowledges the
card. Choosing **Pause this heartbeat** as the owner disables that schedule.
A successful run resolves the incident. No job is retried by the alert system.

Settings → Instances and Heartbeats show current failures. Read the same data
through MCP list_incidents and get_incident or the authenticated API at
`/api/v1/incidents` and `/api/v1/incidents/:id`. Default status is open.
An outage affecting the same login groups across heartbeats on the box.
Existing cumulative failure counts remain. New incidents start with the first
failed run or failed login check after upgrade.

## Configuration

The optional server settings.json object has these defaults.

```json
{"jobAlerts":{"questions":true,"loginProbe":true,"probeHours":6,"reminderRuns":3,"reminderHours":6,"push":true,"webhook":true,"sms":false}}
```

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
  SMS is reserved and off. A controller can route notifications separately.

## Privacy release checks

Run scripts/check-product-privacy.mjs with the desktop build, hosted build and
iOS and Android Expo exports. Run scripts/test-product-privacy.mjs with Chromium
and Playwright as in CI. The latter exercises synthetic sign-in, pairing and
navigation against an isolated server. It checks browser requests. Native exports
are static checks only. Inspect device and packaged application network traffic
separately on release hardware, including sign-in, pairing, navigation and errors.
Keep real workspace data and credentials out of fixtures and evidence.
