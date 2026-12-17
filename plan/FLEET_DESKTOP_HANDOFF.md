# Fleet handoff: box desktop on TigerVNC, sized for reading (from the ivy trial, 2026-12-08/09)

> Historical handoff. Host and project names are fictional. Use the current fleet inventory
> and the matching project playbook to identify live targets before running commands.

For the `qalatra-fleet` repo, `roles/desktop` and `roles/chrome`. Ivy has run all of this by hand since
2026-12-08 as drop-ins in `/etc/systemd/system/*.service.d/` plus two settings changes. This note says what to make
permanent in the roles, and how to replace ivy's hand changes so the next fleet run doesn't fight them.

## Why

Qalatra's new **Desktop** view (in the next Qalatra release: `server/desktop.js`) shows a box's desktop in the app.
It talks to whatever VNC server listens on loopback `:5900` and answers the VNC password from `/etc/x11vnc.pass`
itself. **It works with today's x11vnc. TigerVNC is an upgrade, not a requirement.** It gives:

- **Resize to fit:** the desktop takes the size of the Qalatra window (`-AcceptSetDesktopSize`). With x11vnc it stays
  fixed at 1920x1080 and is scaled down, which made everything tiny.
- **Better clipboard:** UTF-8 clipboard in both directions.
- **One process less:** Xtigervnc is the X server and the VNC server in one, so Xvfb and x11vnc go away.

The scaling changes make text readable once the desktop is sized to a laptop window instead of 1920x1080.

## Order

1. Release Qalatra with the Desktop feature. Until then only ivy has the server code.
2. Roll this role change out to one more box and check it (below), then to the rest.

## Changes

### 1. Package

Add `tigervnc-standalone-server` to `desktop_apt_packages` (`group_vars/agent_nodes.yml`). Ivy has
`1.15.0+dfsg-2build1`. Keep `x11vnc` installed while there's any chance of rolling back. Drop it later.

### 2. `xvfb.service.j2`: the X server becomes Xtigervnc

Keep the unit name. `xfce`, `chrome`, `picom` and `x11vnc`/`novnc` hang off it.

```ini
ExecStart=/usr/bin/Xtigervnc {{ agent_display }} -geometry {{ agent_display_resolution }} -depth {{ agent_display_depth }} -ac -localhost -rfbport 5900 -SecurityTypes VncAuth -PasswordFile /etc/x11vnc.pass -AlwaysShared -AcceptSetDesktopSize
```

- `-localhost` keeps VNC on loopback, as x11vnc's `-localhost` does today. Never expose 5900.
- `/etc/x11vnc.pass` is the same password file the role already manages (the `desktop_vnc_password` tasks), in the
  same vncpasswd format, so nothing about passwords changes.
- Gate it behind a variable (e.g. `desktop_vnc_server: tigervnc | x11vnc`), so a box can go back to Xvfb + x11vnc
  by flipping it.

### 3. `x11vnc.service`: no longer serves anything under TigerVNC

Xtigervnc owns port 5900, so x11vnc must not start (it would fail to bind). `novnc.service` has
`Requires=x11vnc.service`, so the cleanest options are:

- **Preferred:** change `novnc.service.j2` to `After=/Requires=xvfb.service`. When TigerVNC is on, stop and disable
  `x11vnc.service` (or don't install it).
- Ivy's stopgap: an `x11vnc.service` whose ExecStart is `/bin/sleep infinity`. It works, but don't copy it into
  the role.

noVNC (websockify 6080 → localhost:5900) keeps working unchanged against Xtigervnc.

### 4. XFCE text scaling: Xft DPI 144 (150%)

Add to the existing "Apply XFCE appearance settings" loop in `roles/desktop/tasks/main.yml`:

```yaml
    - channel: xsettings
      property: /Xft/DPI
      value: "144"
```

`xfconf-query -s` creates the property on first set only with `-n -t int`. If the property is missing on a box,
the loop's plain `-s` fails silently (`failed_when: false`). Check it lands, or set it with `-n -t int -s 144`.
XFCE applies it live. Chrome only picks it up on restart, and mostly ignores it anyway (see 5).
Make the value a variable (`desktop_xft_dpi: 144`).

### 5. Chrome: toolbar at 125%, page content via page zoom

Chrome's `--force-device-scale-factor` scales everything: toolbar, tabs and page. Page zoom scales only the page.
Ivy now runs them separately:

- **`chrome.service.j2`:** add `--force-device-scale-factor={{ chrome_scale_factor }}` (default `1.25`) and
  `--start-maximized` to ExecStart.
- **Default page zoom:** Chrome stores it in the profile, `{{ chrome_user_data_dir }}/Default/Preferences`, as
  `partition.default_zoom_level.x`. The value is log base 1.2 of the zoom factor:

  | page zoom | value |
  |---|---|
  | 90% | -0.5778829311823859 |
  | 100% | 0 |
  | 120% | 1.0 |

  Recommendation: **90% everywhere** (value `-0.5778829311823859`), with no per-site overrides. Combined with the
  1.25 toolbar scale, page text comes out at about 112%, which is what was signed off on ivy for claude.ai.
  The edit is a small idempotent JSON change (python/jq), done **only while Chrome is stopped**. Chrome rewrites
  Preferences on exit and would overwrite a live edit. So: check the value, and only if it differs stop chrome,
  write it, then start chrome. Don't touch `partition.per_host_zoom_levels`: those are the human's own per-site
  choices. I don't know of a Chrome policy for default page zoom. If one exists, prefer it to editing Preferences.

### 6. Window restore size (optional)

A Chrome launched `--start-maximized` on a fresh profile can have a remembered "restored" size almost as big as
the screen. Clicking the maximise/restore button then looks like it does nothing. Ivy was given 1150x740 by hand
(`wmctrl -e`). Not worth automating unless it bothers people on other boxes.

## Undo ivy's hand changes when the role takes over

After the role renders the new templates on ivy, remove the drop-ins, or they override the role's ExecStart:

```
/etc/systemd/system/xvfb.service.d/tigervnc.conf
/etc/systemd/system/x11vnc.service.d/tigervnc.conf
/etc/systemd/system/chrome.service.d/scale.conf
```

then `systemctl daemon-reload` and restart xvfb, xfce, chrome, picom and novnc. Ivy's Chrome profile today has
default page zoom 120% and claude.ai at 90%: the same look on claude.ai, other sites at 150%. Under the
recommendation it moves to 90% everywhere with the claude.ai override removed. claude.ai looks the same and other
sites get smaller.

## Check on a box after rollout

- `systemctl is-active xvfb xfce chrome picom novnc`: all active. `ss -ltn | grep 5900` shows only `127.0.0.1`.
- From the box: `printf '' | timeout 2 nc 127.0.0.1 5900 | head -c 12` prints `RFB 003.008`.
- In the Qalatra app: Desktop on that server connects with no password prompt, the desktop resizes to the window,
  and ⌘V pastes into a box text field.
- The operator noVNC page (port 6080 behind Cloudflare Access) still works.
- Clicking Chrome's maximise/restore toggles the window, and text in Chrome reads comfortably.

## Rollback

Set the variable back to `x11vnc` and rerun the role. The Xvfb + x11vnc units are unchanged, and the password file
is shared.
