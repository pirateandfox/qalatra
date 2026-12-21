# Reaching a Mac's Qalatra from a phone

A desktop Mac running Qalatra is already a complete Qalatra backend: it runs the same
`server/` code as a headless Linux box, serves the same authenticated `/api/v1`, and the
mobile client is a remote-only client that takes a URL plus a token. Nothing has to be
built to put a Mac's agents, chats, questions and terminals on a phone. Three operational
gaps stand in the way, and this document closes them.

1. The API binds to `127.0.0.1` (`server/index.js`), so nothing off the machine can reach it.
2. Under `electron-dev` the server is a child of Electron and dies when the app quits;
   service management is deliberately disabled there (`QALATRA_DEV_USE_SERVICE=1` opts in).
3. A laptop that sleeps is a backend that is down. No configuration fixes that.

This describes the **Tailscale** route: the Mac stays on a private tailnet, nothing is
published to the internet, and the phone reaches it by a stable HTTPS name on any network.
For a public hostname instead, see `docs/linux-remote-install.md` — that installer is
systemd-only, so a Mac equivalent means a hand-written launchd service for `cloudflared`.

---

## Why `tailscale serve` and not a different bind address

The obvious alternative is to bind the API to the Tailscale interface and skip the proxy.
Two things argue against it. The LaunchAgent writer hardcodes `apiHost: '127.0.0.1'`, so a
different bind address survives only as a hand-edit to
`~/Library/LaunchAgents/com.qalatra.server.plist` that the next install overwrites. And
binding `0.0.0.0` to avoid tracking the tailnet IP would expose the API on every café and
hotel network the laptop joins.

`tailscale serve` listens on the tailnet and forwards to loopback, so Qalatra keeps its
loopback bind, the app's own service toggle stays authoritative, and the exposure boundary
is the tailnet rather than the local subnet.

---

## Which Qalatra to run

Use the **installed app**, not the dev checkout — for one reason: the start-at-login
LaunchAgent, which keeps the server up whether or not the app window is open. In dev that
path is switched off on purpose, because dev should run the checkout's server.

**They do not use the same database.** In dev, `electron-main.js` keeps the data in the
checkout's `db/` folder. The installed app uses `ensureUserData()`, which resolves to
`~/Library/Application Support/Qalatra/db`. Moving to the installed app therefore means
copying the dev database across, with both servers stopped:

```bash
sqlite3 <checkout>/db/tasks.db "PRAGMA wal_checkpoint(TRUNCATE);"
cp -p <checkout>/db/{tasks.db,settings.json,admin-token.txt,terminal-sessions.json} \
  ~/Library/Application\ Support/Qalatra/db/
```

Back up the installed app's `db/` first. Remove its stale `tasks.db-wal` and `tasks.db-shm`
before copying, so they are not replayed over the new file.

### Switching from dev: free port 3457 first

Running both at once is destructive, not merely conflicting: `startLocalApiServer` calls
`clearPort` on the **API** port, which `kill -9`s whatever is listening on 3456, including a
dev server. It never clears **3457**, so the new server's MCP child cannot bind, `/health`
returns 503 (`ok` requires `mcp.ready`), `isLocalApiHealthy` rejects it, and after the
six-second wait the UI reports *"Local Qalatra Server did not start"* even though the API
itself is listening. Diagnose the two cases apart:

```bash
curl -s http://127.0.0.1:3456/health; echo; lsof -ti :3457
```

`ok: false` with something on 3457 is the collision. Connection refused means the API
genuinely failed — read `~/Library/Logs/Qalatra/server-error.log`. `ok: true` means the
server is fine and the missing piece is the token file.

Quit the app, then `npm run kill` in the checkout: it boots out both LaunchAgents and frees
3456 **and** 3457, which quitting Electron does not. Confirm `lsof -ti :3456 :3457` is empty
before launching.

### Switching from dev: the server list does not come with you

Conversations are server-side rows (`conversations` in `tasks.db`, keyed by `agent_path`)
and carry over with the database. The **instance list does not.** It lives in
`localStorage` under `qalatra.instances` (`packages/shared/src/runtime.ts`), and
localStorage is per-origin: dev loads `http://localhost:5173`, the packaged app `loadFile`s
from `file://`. The installed app therefore opens showing only Local Server, and because
access tokens are displayed once at creation, re-adding servers by hand can mean minting a
new token on every box.

There is no export in the UI. Copy the keys through DevTools. View → Toggle Developer
Tools works in the packaged app too. Do it while the old app is still running, and do not
script it against the profile on disk. Both apps share one Chromium `Local Storage`
database in `~/Library/Application Support/Qalatra`. A script that opened it once hit an
IO error, and Chromium deleted and recreated the whole database, which lost every saved
server. If you must touch it from outside the app, quit every Qalatra process and
`cp -Rp` the `Local Storage` folder first. In the old app:

```js
copy(JSON.stringify({
  instances: localStorage.getItem('qalatra.instances'),
  defaultInstanceId: localStorage.getItem('qalatra.defaultInstanceId'),
  hideLocalInstance: localStorage.getItem('qalatra.hideLocalInstance'),
}))
```

In the new one, pasting inside backticks because the blob contains double quotes:

```js
const s = JSON.parse(`<paste>`)
for (const [k, v] of Object.entries({
  'qalatra.instances': s.instances,
  'qalatra.defaultInstanceId': s.defaultInstanceId,
  'qalatra.hideLocalInstance': s.hideLocalInstance,
})) if (v !== null) localStorage.setItem(k, v)
location.reload()
```

That blob is a list of bearer tokens in plaintext. Move it clipboard-to-console and leave
no copy behind. If the list is lost, mint a new token on each server instead: create a
secret locally and insert only its SHA-256 hash into that server's `auth_tokens`, so the
secret never crosses the network.

---

## On the Mac

### 1. Install the server as a login service

Launch the installed app, then Settings → Instances → enable the start-at-login service.
Verify it is loaded and answering:

```bash
launchctl print gui/$(id -u)/com.qalatra.server | head -20
curl -s http://127.0.0.1:3456/health
```

`/health` is unauthenticated by design and reports `ok`, the MCP child's readiness and
whether workers started. If it reports `ok: false`, read
`~/Library/Logs/Qalatra/server-error.log` before going further.

### 2. Mint a token for the phone

Settings → Instances → Create full-access token. Give it a label naming the device and an
expiry; it is shown once. A token per device is what makes revoking one device possible.

(The service also writes `<dataDir>/admin-token.txt` with mode `0600` on first start when no
token file exists — `ensureBootstrapToken` in `server/auth.js`. Prefer the UI: a labelled,
expiring token beats reusing the bootstrap admin secret.)

### 3. Install Tailscale with a real daemon

Use the open-source distribution rather than the sandboxed App Store build, so the daemon
runs independently of a GUI login and the full `serve` CLI is available:

```bash
brew install tailscale
sudo tailscaled install-system-daemon
tailscale up
```

In the tailnet admin console, enable **MagicDNS** and **HTTPS Certificates** (DNS settings).
`tailscale serve` cannot terminate HTTPS without them.

### 4. Serve the API — and only the API

```bash
tailscale serve --bg 3456
tailscale serve status
```

The status output names the public-in-tailnet URL, of the form
`https://<machine>.<tailnet>.ts.net`. That is the phone's instance URL, with **no port** —
serve terminates on 443 and forwards to 3456.

Serve's flag syntax has changed across releases; if `--bg 3456` is rejected, check
`tailscale serve --help` for the installed version (older builds want an explicit
`https:443 / http://127.0.0.1:3456` form).

Two rules:

- **Never serve port 3457.** MCP defaults to `QALATRA_MCP_AUTH=local-bypass`, which skips
  auth for traffic that looks like loopback — and proxied traffic arrives from the local
  daemon at `127.0.0.1`, so the default offers no protection at all once proxied.
- **Never enable Tailscale Funnel** on this. Funnel is the public-internet variant and
  would put a personal laptop's terminals, file access and every checkout on the open web.

### 5. Keep it awake

A sleeping laptop answers nothing. On power:

```bash
caffeinate -dimsu
```

plus "Prevent automatic sleeping on power adapter" in Battery settings. Note the honest
limit: `caffeinate` does not survive closing the lid. Lid shut without an external display
means the machine sleeps and the backend disappears until it wakes. Lid open, plugged in.

---

## On the phone

1. Install Tailscale and sign in to the same tailnet.
2. In Qalatra, add an instance with the `https://<machine>.<tailnet>.ts.net` URL and the
   token from step 2.

The Mac then appears beside the Linux servers. Its agents, chats, questions and terminal
sessions all come from the same `/api/v1` the desktop app uses, because the mobile client
shares that data layer verbatim through `@qalatra/shared`.

---

## What this exposes

A purpose-built agent box holds one workload. A personal laptop holds every repository,
every credential-bearing agent folder, and a terminal endpoint. The tailnet is the
boundary that makes that acceptable: no public hostname, no port reachable from the local
network, device-scoped tokens that can be revoked one at a time, and an audit trail of
terminal and desktop sessions in `<dataDir>/remote-access.log`
(`GET /api/remote-access/log`).

## Verifying

```bash
# On the Mac
curl -s http://127.0.0.1:3456/health
tailscale serve status

# From another tailnet device, with the phone's token
curl -s https://<machine>.<tailnet>.ts.net/health
curl -s -H "Authorization: Bearer <token>" \
  https://<machine>.<tailnet>.ts.net/api/v1/settings/worker
```

`/health` answering over the tailnet proves the proxy; the authenticated call proves the
token. If `/health` answers but the authenticated call returns 401, the token is wrong or
expired, not the transport.
