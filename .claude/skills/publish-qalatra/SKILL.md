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

### 5. Publish the tag and automatically update the cloud worker
Use the operator laptop with the sibling qalatra-fleet checkout and authenticated `gh` and
`railway` CLIs. The last command covers steps 5–7. Keep it running through verification.
A direct tag push runs the build alone.
```
git push origin develop
git tag vX.Y.Z
python3 ../qalatra-fleet/scripts/release_pin.py --push vX.Y.Z
```
- The tag must equal the `package.json` version (with a `v` prefix).
- Tagging triggers `.github/workflows/release.yml`: builds the macOS DMG + ZIP (arm64 + x64), code-signs, notarizes, and publishes to GitHub Releases. The in-app auto-updater picks it up from there.

### 6. Confirm the GitHub release
- CI creates the release and sets its body from `plan/releases/vX.Y.Z.md` — no manual `gh release edit` is needed. Watch the run: `gh run list --workflow=release.yml --limit 1`; a failure within seconds is the `verify-release` job (tag/version mismatch or missing notes file).
- If the notes file was forgotten and no release exists yet, add it, commit, then move the tag: `git tag -f vX.Y.Z && git push --force origin vX.Y.Z`. Never move a tag that already has a published release.

### 7. Verify the automatic cloud fleet update
- The release command waits for successful release CI including all assets, then for zero
  queued or running fleet jobs. The worker pauses between jobs and the command checks again.
  It sets `QALATRA_REF` and `QALATRA_VERSION` together, waits for the replacement deployment
  and checks the expected pair. Existing matching pins skip the restart.
- For a published tag, retry or resume with
  `python3 ../qalatra-fleet/scripts/release_pin.py vX.Y.Z`. Append `--check` for read-only verification.
  Never list worker variables. Report any unverified update, including a missing operator checkout
  or CLI login. If needed, finish publishing the app separately and resume the pin step on the laptop.
- Record the verified values under "Current pins" in `../qalatra.com/docs/operations/fleet-v1-runbook.md`
  with step 8. A Qalatra release leaves `FLEET_PLAYBOOKS_REF` alone. A fleet release changes that
  setting only after its commit has passed a canary.

### 8. Sync the website (../qalatra.com, also on develop)
The website is a pnpm + Nx monorepo. Update these, then commit + push to `origin/develop` (no separate version/tag needed for the website):
- **Changelog** — `../qalatra.com/apps/web/app/content/releases.ts`: add a new entry at the top of the `RELEASES` array, move `current: true` to the new version (remove it from the previous entry), and include all changes since the previous release.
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
