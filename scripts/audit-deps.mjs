import { spawnSync } from 'node:child_process'

// One audit gate for every workspace that needs more than a plain `npm audit`, so the root and
// mobile gates cannot drift apart. Narrow, temporary allowlists: every entry names the package it
// was reasoned about, so an advisory id cannot silently start covering a different dependency
// later; everything else still fails. A scope with an empty allowlist still belongs here — it keeps
// its severity floor and the stale-exception report, and it is the state every scope should reach.
//
// `minSeverity` preserves each scope's historical gate. Root was `npm audit --audit-level=moderate`,
// so a `low` advisory there is reported but not fatal. The mobile gate has always failed on any
// advisory, so it keeps a floor of `low`. The ui gate needs no exceptions and stays a plain
// `npm audit --audit-level=moderate` in CI.

const SEVERITY_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 }

const SCOPES = {
  root: {
    prefix: null,
    minSeverity: 'moderate',
    allowed: new Map([
      // Every copy of minimatch in the tree comes from electron-builder, a devDependency used only
      // to package the app. The fix is minimatch >= 11.0.1, whose CommonJS export is an object
      // rather than a callable function, and four consumers still call the default export as a
      // function: glob@7 and @electron/asar@3 (asar packing), dir-compare@4 (under
      // @electron/universal@2) and filelist@1 (via jake/ejs). Forcing v11 crashes them — verified
      // directly: glob@7 throws a TypeError mid-walk with minimatch@11 installed. Upstream cannot
      // be upgraded past it either: app-builder-lib pins @electron/asar and @electron/universal to
      // exact versions, and dir-compare@5 still depends on minimatch ^3. The patterns these tools
      // match are the repository's own globs from electron-builder.yml, never remote input. Remove
      // when the electron-builder chain moves to minimatch >= 11.0.1.
      ['GHSA-g3hv-75wg-m249', { package: 'minimatch', why: 'glob amplification in electron-builder packaging tooling' }],
      // Same chain and same fix (minimatch >= 11), same reasoning: only electron-builder's packaging
      // tools call it, on this repository's own globs. escape() is never fed remote input.
      ['GHSA-c859-jr93-m5j4', { package: 'minimatch', why: 'escape() mismatch in electron-builder packaging tooling' }],
      // tar <= 8.0.1 (symlink escapes, PAX header parsing, DoS). Every copy is tar@7 under
      // electron-builder and node-gyp (via @electron/rebuild), devDependencies that are not in the
      // shipped app. They extract Node/Electron headers and binaries downloaded over HTTPS from
      // nodejs.org / GitHub, and pack this repo's own build output: never an untrusted archive.
      // The fix exists only in tar 8, and forcing it breaks node-gyp: its streaming
      // `tar.extract({ cwd, ... })` throws "extract needs input or file" under 8.x (seen in the
      // v1.9.75 release check). Remove when node-gyp and app-builder-lib move to tar 8.
      ['GHSA-25mm-r35j-6hgm', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-3wwj-8j6r-q339', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-4pf9-5fpx-xmr6', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-6wwr-g865-f46r', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-72fp-85cc-g945', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-7c32-79xj-j3jp', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-98v3-7xjr-fg83', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-ffhw-4r4q-5cwv', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-gvrf-jx37-rjv5', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-hqgx-p3r3-2cfg', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-jmj2-9c5q-vw73', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-mhqm-9wj8-w7r4', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-mpg7-vg3p-wc3m', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-p96f-8xj2-g85p', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-qv2w-fc3h-pm27', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-rgjp-p5j7-w36x', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-wpwg-r92p-fjjh', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-9hmx-4f52-v64x', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-xm6h-2993-3ch9', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-9239-v992-p74f', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-5qxq-cgm8-6j7r', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-343g-5v7x-x325', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      // Published after 2026-12-27, against the same two copies (tar@7.5.24 under app-builder-lib
      // and node-gyp), all fixed only in tar 8: parser differentials that hide or smuggle entries
      // in a crafted archive, and quadratic CPU on crafted paths. Same reasoning as above: these
      // copies only unpack Node/Electron headers and binaries fetched over HTTPS from their
      // publishers and pack this repo's own build output. Checked 2026-12-30: app-builder-lib
      // still asks for tar ^7.5.7 and @electron/rebuild for node-gyp ^12 (node-gyp 13 is the
      // first on tar 8), so there is no compatible upgrade yet.
      ['GHSA-5mp5-f8vr-fwgg', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-5vw7-xqq4-x9hg', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-8282-h5g3-523j', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-844h-fxvq-x544', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-fv35-hr65-fh5c', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-p4w4-63wp-74wq', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      ['GHSA-qm2x-gh7j-rqqf', { package: 'tar', why: 'tar@7 in electron-builder/node-gyp build tooling; tar 8 breaks node-gyp' }],
      // glob@7 under @electron/asar (asar packing) and electron-winstaller's temp/rimraf. The fix
      // (glob > 14.0.5) changes the export the way minimatch 11 did, and those callers use the v7
      // API. The `ignore` patterns and roots are this repository's own build paths, never remote
      // input. Remove when the electron-builder chain moves off glob 7.
      ['GHSA-c6wh-w8c3-cv3g', { package: 'glob', why: 'glob@7 in electron-builder packaging tooling, on this repo\'s own paths' }],
    ]),
  },
  mobile: {
    prefix: 'mobile',
    minSeverity: 'low',
    // No exceptions: the mobile gate is blind to nothing. Expo 58 closed all six it used to carry.
    // Four went when the SDK dropped the packages — `zod` and `deepmerge` (@expo/cli replaced zod
    // with @expo/schema-utils; @expo/config no longer merges with deepmerge) and both `image-size`
    // advisories (@expo/metro's metro@0.87 has no image-size dependency). The other two, `glob`
    // (GHSA-3g3m-2fjr-6pw4) and `minimatch` (GHSA-g3hv-75wg-m249), survived the upgrade —
    // @expo/cli and @expo/fingerprint still ask for glob ^13 / minimatch ^10 — and are closed by
    // the `glob` and `minimatch` entries in mobile/package.json's `overrides` instead. Those
    // overrides are permanent, not a staging post: @expo/fingerprint is not SDK-versioned
    // (expo@58 pulls it as ^0.21.9), so a patch install could otherwise reintroduce glob@13 with
    // no SDK bump to notice.
    allowed: new Map(),
  },
}

const scopeName = process.argv[2]
const scope = SCOPES[scopeName]

if (!scope) {
  process.stderr.write(`usage: node scripts/audit-deps.mjs <${Object.keys(SCOPES).join('|')}>\n`)
  process.exit(2)
}

const audit = spawnSync('npm', ['audit', '--json', ...(scope.prefix ? ['--prefix', scope.prefix] : [])], {
  cwd: new URL('..', import.meta.url),
  encoding: 'utf8',
})

let report
try {
  report = JSON.parse(audit.stdout)
} catch {
  process.stderr.write(audit.stderr || audit.stdout || 'npm audit returned no report\n')
  process.exit(audit.status || 1)
}

const floor = SEVERITY_RANK[scope.minSeverity]
const vulnerabilities = Object.values(report.vulnerabilities || {})
const advisories = new Map()
const belowFloor = new Map()
for (const vulnerability of vulnerabilities) {
  for (const item of vulnerability.via || []) {
    if (typeof item !== 'object' || !item.url) continue
    const id = item.url.split('/').pop()
    // Fail closed on a severity this gate does not recognise. Defaulting an absent or unknown
    // `severity` to 0 ranked it below every floor, including mobile's `low`, so npm inventing a
    // new severity name — or omitting the field — would silently demote the advisory to the
    // reported-only list where it could never fail the gate. `critical` is the safe default: a
    // severity we cannot rank is treated as the worst, so it surfaces as unexpected and has to be
    // reasoned about before it can pass.
    if ((SEVERITY_RANK[item.severity] ?? SEVERITY_RANK.critical) < floor) {
      if (!advisories.has(id)) belowFloor.set(id, item)
      continue
    }
    advisories.set(id, item)
    belowFloor.delete(id)
  }
}

const unexpected = [...advisories.entries()].filter(([id]) => !scope.allowed.has(id))
const invalidExceptions = [...advisories.entries()].filter(
  ([id, advisory]) => scope.allowed.has(id) && advisory.name !== scope.allowed.get(id).package,
)

if (unexpected.length || invalidExceptions.length || (vulnerabilities.length && !advisories.size && !belowFloor.size)) {
  process.stderr.write(audit.stdout)
  process.exit(1)
}

if (advisories.size) {
  console.log(`${scopeName} audit passed with ${advisories.size} temporary exception(s) — see scripts/audit-deps.mjs for why each is allowed:`)
  for (const [id] of advisories) console.log(`- ${id} (${scope.allowed.get(id).package}): ${scope.allowed.get(id).why}`)
} else {
  console.log(`${scopeName} audit passed with 0 vulnerabilities at or above ${scope.minSeverity}`)
}

// Informational: an exception whose advisory no longer appears has been fixed upstream and should be
// deleted. Not fatal, so a dependency bump never fails the gate for being too good.
const stale = [...scope.allowed.keys()].filter(id => !advisories.has(id))
if (stale.length) {
  console.log(`\n${stale.length} exception(s) no longer needed — remove from scripts/audit-deps.mjs: ${stale.join(', ')}`)
}

if (belowFloor.size) {
  console.log(`\n${belowFloor.size} advisory/advisories below the ${scope.minSeverity} floor, reported only: ${[...belowFloor.keys()].join(', ')}`)
}
