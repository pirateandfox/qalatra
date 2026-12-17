---
name: publish-qalatra
description: Cut a full Qalatra release end-to-end — commit code with good notes, bump version, tag, publish a GitHub release, move the cloud fleet's Qalatra pin, and sync the changelog + docs in ../qalatra.com. Use whenever the user says "publish", "release", "deploy", "cut a release", or /publish-qalatra.
---

# Publish Qalatra

Run the complete release process. The user does **not** do any of these steps manually — you own all of them, on whatever box you're running on. Do the work, then report what shipped. Don't explain the process back to the user first — just run it.

This skill is path-portable: it uses **relative paths only**. The qalatra repo and the website repo are always siblings, so the website is always at `../qalatra.com` regardless of the absolute checkout location (Mac, Linux, etc.).

## Preconditions

- Run from the repo root (the directory containing `package.json` and `electron-builder.yml`).
- Confirm the website sibling exists before relying on it: `ls ../qalatra.com >/dev/null` — if it's missing, do the qalatra release steps and the fleet pin (step 7), then tell the user the website couldn't be synced and stop short of step 8.
- Both repos are on the `develop` branch.

## Steps

### 1. Review what's changed since the last release
- `git -C . log "$(git describe --tags --abbrev=0)"..HEAD --oneline` to see commits since the last tag.
- `git status` and `git diff` to see uncommitted work.
- Synthesize this into a human-readable summary of everything since the last tag — this feeds the commit message, the GitHub release notes, and the changelog entry.

### 2. Decide the new version
- Read current version: `node -p "require('./package.json').version"`.
- Pick the next version (patch unless the changes are clearly feature/breaking). When in doubt, bump patch.

### 3. Commit all code changes
- `git add -A`
- Commit with a descriptive message covering everything since the last tag.
- End the commit message with the `Co-Authored-By:` trailer your harness specifies for the model
  you are running as (Claude Code and Codex each supply their own; don't hardcode one here).

### 4. Bump version, write curated release notes, commit both (MUST come before the tag)
- Edit `package.json` `version` to the new version.
- Write `plan/releases/vX.Y.Z.md` — the curated notes CI publishes as the GitHub release body. Match the shape of the previous file there (`## Highlights` with bolded lead sentences and bullets, then `## Verification`). The workflow's `verify-release` job **fails the build** when this file is missing from the tagged commit, so it has to land before the tag.
- `git add package.json plan/releases/vX.Y.Z.md && git commit -m "Bump version to X.Y.Z"`
- **Verify before tagging:** `git show HEAD:package.json | grep '"version"'` must match the tag you're about to create, and `git show HEAD:plan/releases/vX.Y.Z.md` must succeed.
  - Why this ordering matters: electron-builder reads `package.json` for the release name. If the tag points at a commit with the *old* version, CI publishes a release with the wrong number and the workflow's `gh release edit <tag>` fails with "release not found". This is what broke the 1.3.1 publish.

### 5. Tag and push (this triggers the CI release build)
```
git push origin develop
git tag vX.Y.Z
git push origin vX.Y.Z
```
- The tag must equal the `package.json` version (with a `v` prefix).
- Tagging triggers `.github/workflows/release.yml`: builds the macOS DMG + ZIP (arm64 + x64), code-signs, notarizes, and publishes to GitHub Releases. The in-app auto-updater picks it up from there.

### 6. Confirm the GitHub release
- CI creates the release and sets its body from `plan/releases/vX.Y.Z.md` — no manual `gh release edit` is needed. Watch the run: `gh run list --workflow=release.yml --limit 1`; a failure within seconds is the `verify-release` job (tag/version mismatch or missing notes file).
- If the notes file was forgotten and no release exists yet, add it, commit, then move the tag: `git tag -f vX.Y.Z && git push --force origin vX.Y.Z`. Never move a tag that already has a published release.

### 7. Move the cloud fleet's Qalatra pin (every release, no exceptions)
The qalatra.com `fleet-worker` (Railway project `qalatra.com`, environment `production`) installs
Qalatra on customer cloud nodes from `QALATRA_REF`, and the portal shows `QALATRA_VERSION` as the
node's version. A stale pin means new nodes start on an old release and the portal reports the wrong
version, so moving it is part of the release, not a follow-up.

- Do it only after step 6 shows the GitHub release published.
- **Never list the fleet-worker's variables** (`railway variable list`, the Railway MCP
  `list-variables`): that prints its secrets. Only set.
- **Only restart an idle worker.** A variable change restarts it, and a restart interrupts a
  running provision or deploy. Check for open jobs (read-only) inside the Postgres service; it has
  no public TCP proxy, so `psql "$DATABASE_PUBLIC_URL"` from this box fails, and this way no
  connection string is ever echoed:
  ```
  railway ssh -p 24e9c7be-aa56-4af5-8763-5d2ff4f6d1a1 -e production -s Postgres -- \
    psql -U postgres -d railway -X -A -t -c \
    "select status, kind, count(*) from \"FleetJob\" where status::text in ('QUEUED','RUNNING') group by 1,2;"
  ```
  No rows means idle. Otherwise wait for those jobs to finish, then check again. No output at all
  is ambiguous, so if in doubt run the same query without the `where` and confirm it returns the
  `SUCCEEDED`/`FAILED` counts. The qalatra.com admin MCP (`admin:data` token) can't do this check:
  `FleetJob` is `@skipCrud`, so its data tools never see it.
- Set both, the first without a deploy so the worker restarts once:
  ```
  printf 'vX.Y.Z' | railway variable set QALATRA_REF --stdin --skip-deploys -p 24e9c7be-aa56-4af5-8763-5d2ff4f6d1a1 -e production -s fleet-worker
  printf 'X.Y.Z'  | railway variable set QALATRA_VERSION --stdin -p 24e9c7be-aa56-4af5-8763-5d2ff4f6d1a1 -e production -s fleet-worker
  ```
  Pin the release tag (or a full 40-character SHA), never a short SHA or a branch.
- Confirm the fleet-worker's new deployment reaches SUCCESS.
- Record the new values under "Current pins" in `../qalatra.com/docs/operations/fleet-v1-runbook.md`
  (committed with step 8).
- `QALATRA_REF` is a minimum: nodes run Qalatra's own updater and are never downgraded, so this
  only affects new nodes and the displayed version. `FLEET_PLAYBOOKS_REF` is not moved here; it
  moves when a `fleet-*` tag is cut in qalatra-fleet.
- If the Railway CLI isn't available or logged in on this box, finish the release and tell the user
  the pin still needs moving. Never leave it unmentioned.

### 8. Sync the website (../qalatra.com, also on develop)
The website is a pnpm + Nx monorepo. Update these, then commit + push to `origin/develop` (no separate version/tag needed for the website):
- **Changelog** — `../qalatra.com/apps/web/app/routes/_marketing/changelog.tsx`: add a new entry at the top of the `RELEASES` array, move `current: true` to the new version (remove it from the previous entry), and include all changes since the previous release.
- **Docs** — check `../qalatra.com/apps/web/app/routes/_marketing/docs/` for anything that new features in this release make stale, especially:
  - `docs/mcp.tsx`
  - `docs/remote-instances.tsx`
- **A changelog/docs push does not restart the fleet-worker.** Its Railway watch paths
  (set on the service; listed in qalatra.com's `docs/operations/fleet-v1-runbook.md`) limit rebuilds
  to `apps/fleet-worker`, `libs/api` and the root build files. If this push touches any of those, run the idle check from step 7 first.
- Commit and push:
  ```
  git -C ../qalatra.com add -A
  git -C ../qalatra.com commit -m "Changelog + docs for Qalatra vX.Y.Z"
  git -C ../qalatra.com push origin develop
  ```

### 9. Report
Report the version shipped, the tag, the GitHub release URL, the fleet pin (moved, or why not), and which website pages were updated.

## Gotchas
- **Commit signing is per-box, not part of this skill** — each box configures its own git identity + signing:
  - **Interactive Mac (developer laptop):** signs via 1Password (`gpg.ssh.program = op-ssh-sign`). If a commit fails because the 1Password / GPG / SSH signer can't sign (e.g. the desktop prompt didn't appear), STOP immediately and ask the user to signal when ready. Do **not** retry in a loop or disable signing as a workaround.
  - **Headless box (agent account):** signs non-interactively with an on-disk SSH key under its own git identity (e.g. `agent@example.com`); there is no prompt, so signing should just succeed. If `git commit` fails with a signing error here, report the exact error and stop — it means the box's git signing config is broken; do not silently fall back to unsigned commits.
- Verify `package.json` version == tag before pushing the tag (step 4).
- Never publish the website without the changelog entry — the changelog page is the public record of the release.
