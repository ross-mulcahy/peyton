# Peyton stabilization and acceptance

Milestone opened 12 December 2026. New feature development is paused. Version
0.47 work requires the owner's explicit acceptance of this milestone. Tests,
merges, installation and owner acceptance are separate events.

## Delivery states

| State | Evidence | Current result |
| --- | --- | --- |
| Merged | GitHub main `dac9667`, PR #65 merged; package version 0.46.0 | Confirmed |
| Installed | Native Info.plist, window title and live `/api/build`: 0.46.0, Build 132 | Confirmed |
| Verified | 390 tests, 29 offline evaluations, native smoke, installed UI/API observations and isolated boundary checks below | Component evidence collected; live account and owner acceptance gaps remain |
| Accepted | No stabilization acceptance has been given | Owner action required |

Installed runtime SHA-256:
`2adfe9f32f278e8ef74acc850be4866227e94d3806ffbcba239caecc862de361`.
The installed source was independently fingerprinted and matches main. This is
source identity evidence; the app does not expose a Git commit through its API.
The installed main build has no local runtime changes. A separate narrow release
publisher fix was needed below; it does not change workers, prompts, model defaults
or project permissions. Its candidate version is 0.46.1, Build 133. Keep that
unmerged candidate distinct from installed main, version 0.46.0, Build 132.

## Release blocker found and fixed

The required publisher initially refused existing tracked repository tooling.
Its exact root-file policy predated five files added on main:
`.git-blame-ignore-revs`, `.prettierignore`, `.prettierrc.json`,
`eslint.config.mjs` and `tsconfig.json`. Each was reviewed as plaintext tooling
configuration. Add only those exact names to the policy; do not broaden root-file
extensions or exempt them from manifests, secret scans, binary, size or symlink
guards. Regression coverage verifies they remain hashed in the manifest, binary
content remains refused, and unknown root files, `.npmrc` and `.gitconfig` stay
refused. The targeted release tests pass (10/10).

| Candidate state | Result |
| --- | --- |
| Merged | Pending owner review/merge of the release PR |
| Installed | No; installation remains on validated main |
| Verified | Full validation passes: 391/391 tests and 29/29 offline evaluations, zero skips or model calls. Native gates run again in `release:publish`; retain its local report |
| Accepted | No owner acceptance given |

## Phase 1 — Baseline

- [x] Read repository instructions, README, requirements, user guide, release and
      native packaging code. `server.mjs` wires SQLite, provider registry, queue,
      autopilot, decision/recovery pump and grouped HTTP routes. Browser views are
      plain ES modules; native AppKit/WebKit shell launches the bundled service.
- [x] Fetch recent commits and pull requests. PRs #57–65 implement the requested
      existing capabilities. PR #55 is an unapproved, open design draft; exclude
      host experiments from this milestone.
- [x] Preserve pre-existing edits to `build-info.json` and `build-history.json`
      in the named Git stash `Preserved pre-stabilization build metadata 2026-12-12`
      and ignored recovery patch before fast-forwarding main from `9589db4` to
      `dac9667`. Do not reapply stale metadata over main.
- [x] Identify the original installed app at `/Applications/Peyton.app`, version
      0.42.1, Build 124, ad hoc signature; deep strict verification passed.
- [x] Confirm the service uses the original external checkout `data/` directory.
      No desktop override was present. Bundle defaults also select that directory.
      Database and credentials remain outside application bundles.
- [x] Confirm project autopilot and a worker were active. The worker subsequently
      finished naturally; no active worker was killed for the controlled reinstall.
- [x] Identify unfinished owner approvals, acceptance reviews, questions and
      prerequisite waits from the live snapshot. Project details stay in local
      workspace records and ignored evidence, not this public checklist.
- [x] Check remaining work: only open PR is draft #55; the separate existing
      documentation worktree is clean. Existing benchmark worktrees were left intact.
- [x] Complete `npm run validate` on merged main: syntax, ESLint, TypeScript,
      formatting, 390/390 tests (zero skips), 29/29 offline contract evaluations.
      Offline model calls: zero. Log: `.cache/stabilization/validate-main.log`.

## Phase 2 — Installation

- [x] Recheck build metadata: 0.46.0, Build 132, unchanged fingerprint.
- [x] Run `npm run desktop:package`; verify bundled source fingerprint, official
      runtime provenance/checksum, deep strict signature and isolated native smoke.
      Native smoke rendered its synthetic ticket successfully; it used no real
      workspace or AI worker. See `desktop-package.log`, `bundle-integrity.json`,
      `native-smoke.log` and `smoke-support/smoke.png` under local evidence.
- [x] Pause new dispatch, let existing work finish and verify exact idle service
      identity before the controlled transition.
- [x] Create and validate full portable recovery backup (84,498,405 bytes), plus
      a complete stopped-machine data/configuration copy. Recovery database
      `PRAGMA integrity_check` returned `ok`. Retain original app bundles locally.
- [x] Reinstall only the validated app bundle and launch the native app with the
      existing workspace location. Deep strict signature verification passes.
      Existing native entitlements remain absent, as in the original app; no
      Keychain settings, identity trust or project signing approvals were changed.
- [x] Compare complete records across the controlled restart: all four projects,
      44 tickets, 268 runs, four captures and four Trash records, including archived
      data, are identical. Connection/configuration hashes are unchanged. Expected
      queue restart pauses and notifications are operational state, not lost history.
- [x] Restore only the unchanged jobs paused by installation and the prior dispatch
      intent. Restore existing autopilot with the **remaining** original caps,
      without increasing its original time/token allowance or granting permissions.
      Its first resumed installed check run passed build, backend/OAuth tests,
      offline backend smoke, signing and native smoke, then handed off to Verify.

An external installation/restart occurred during initial backup preparation. Work
was held until the owner confirmed other Peyton work was stopped. Its earlier
backup procedure was not established. The recovery-backed controlled reinstall
and exact history comparison above were then performed independently.

## Phase 3 — Functional verification

Deterministic tests are evidence about the checked contracts. UI observations
below use the installed runtime; isolated fixtures use stub workers and synthetic
files. Neither establishes live model compliance or real account acceptance.

| Capability | Positive evidence | Negative / boundary evidence | Result |
| --- | --- | --- | --- |
| What Peyton saw | Installed ticket and review show newest check/build labels; all 12 displayed images loaded at nonzero dimensions | Failed checks retain Failed labels; `check-screenshots` tests bound/filter runs and escape names; installed non-image inline request returns 404 | Verified component |
| To do | Installed owner list orders steps by dependent count and offers the requested review/file actions | `next-step` tests exclude active, prerequisite and done work and respect scope; fixture Work Space contains no Personal tickets | Verified component |
| What you need to do | Installed ticket shows one owner step and dependency count; original details remain available | Pause/reason and owner classification tests pass; fixture warning leaves Start available | Verified component |
| Ask Peyton | One installed question returned the recorded supporting build and review action; read-only chat run succeeded within the existing daily allowance (under 1 cent) | Ticket/project records and permissions unchanged; tests filter invented links and disallow approval actions | Verified component; answer correctness remains bounded by saved records |
| Signing help | Native project view retains existing approved identity/bundle; real identity lookup succeeds; isolated installed UI prefills native bundle and explains an untrusted identity | Tests refuse escaped bundle links, changed entitlements and identity kind; fixture identity metadata is explicitly synthetic | Verified component; real cross-build Keychain behavior still needs owner observation |
| Peyton-owned blocker recovery | `capability-recovery` tests recover eligible blockers in separate working copies; resumed installed pending checks passed all five gates and handed off to Verify | One live unchanged-source recovery ran; its repeated unsupported request did not trigger a second recovery. Tests also honor pause/manual/permission/dependency gates | Contract verified; unsupported host verification remains blocked |
| Approved revision requeue | `decision-review` test requeues the existing entry and wakes waiting autopilot | Tests preserve manual phases, dependencies, provider and fresh paid approvals; never accept final deliverables | Deterministic contract verified; no real owner revision approved for testing |
| Guessed acceptance values | Isolated installed UI warns that unobserved exit code 4711 may be guessed | Tests suppress notice for same-ticket observations, ignore unrelated evidence and never auto-start guidance or gate execution | Verified component |
| Malformed output retry | `output-retry` tests record a single corrected subscription retry and usage | Second malformed result fails; phase/revision budget caps retries; paid calls never retry | Deterministic contract verified; no live malformed response manufactured |
| One-file read authorization | Isolated installed UI click saves one exact hashed `file-read` grant and continues to Review, without accepting | Hidden paths lack shortcut; wrong-file request returns 409; protected data refused; tests cover links, directories, credentials, limits, replay, restore revocation and no L3 auto-approval | Verified synthetic path; real file authorization remains owner-only |
| Gmail autopilot | Observed real existing dispatch, check/review history, owner waits and post-install signed/native checks | Permission requests and final review remain unresolved; original caps retained; no account changes or acceptance performed by the stabilizer | Installed operation observed; current run and owner acceptance remain separate |

Installed HTTP negative checks also return 403 for foreign Origin, cross-site
requests and missing CSRF, and 404 for a missing screenshot. No guard was bypassed.
Browser-extension navigation was refused as cross-site; ordinary address-bar
navigation loaded the app with its guards intact.

Historical diagnostic command claim failures were inspected. The most recent
reported process-list command had no matching finished command in the retained
ledger, so a false positive was **not established**. Do not weaken claim checking
or mark the historical claim verified. A later successful build is separate evidence.

## Phase 4 — Owner actions and decisions

- [x] Surface the three requested Gmail actions privately with current state:
      one supplied-email authorization and two deliverable acceptance reviews.
      The real authorization and acceptances remain untouched.
- [x] Record additional genuine owner questions and review gaps privately in
      `.cache/stabilization/owner-actions.json`; do not infer answers.
- [ ] Owner verifies remaining real-account and cross-build Keychain behavior on
      the exact relevant app builds. Signing checks and fixture smoke cannot prove
      absence of a real macOS permission prompt.
- [ ] Owner accepts or requests changes on the outstanding deliverables.
- [ ] Owner explicitly accepts or rejects this stabilization milestone.
- [ ] Merge the checklist release PR after review/CI; stabilization acceptance is
      a separate decision and is not implied by that merge.

## Evidence, blockers and next steps

Detailed snapshots, validation logs, synthetic UI results, portable backup
metadata, configuration hashes and history comparison are under ignored
`.cache/stabilization/`. Full recovery data and retained app bundles are under
`.cache/stabilization/recovery/`; the portable backup remains in the workspace's
existing backups folder. These contain private data and must never be published.
Relevant reports include `controlled-restart-verification.json`,
`synthetic-ui-verification.json`, `dispatch-restored.json`, `functional-state.json`
and `owner-actions.json`.

The completed Keychain verifier still lacks current-build cross-build evidence
and a host logs/preferences audit; saved older evidence cannot verify the current
build. The one-per-source recovery guard prevented another identical check run,
and autopilot moved to the other previously queued ticket. Host experiments and
broader host access remain excluded; no new grant was saved to clear this blocker.
Actual absence of repeated Keychain prompts remains unverified.

Remaining blockers are owner authorization/acceptance, the unsupported host
verification above and the other verifier's eventual result. Keep observed check results distinct from a
worker's claims and owner acceptance. No host experiments, ticket stacking or
unrelated features were started. Do not begin version 0.47 without explicit owner
acceptance of this milestone. Publish only this sanitized checklist and requirements
link and narrow publisher correction through the required release PR; leave the
real workspace and private evidence local. The candidate must be merged before
it becomes the next main build to install; do not describe it as installed now.
