# Peyton stabilization and acceptance

Milestone opened 12 December 2026. On 13 December the owner lifted the feature
freeze for scoped autonomy work and delegated reviewed merges and draft cleanup.
The milestone is not thereby accepted. Gmail approvals/final acceptance, host
experiments and ticket stacking retain their existing boundaries. Tests, merges,
installation and owner acceptance are separate events.

## Attachment permission reuse correction

The owner reported another attachment approval despite existing project grants.
The saved attachment grants were present; they name an owner-selected message,
Save As and a specific older build. The new connector implements automatic test
message selection on a current validated build. Those flows differ. Do not
describe the missing adapter support as absent owner authorization or widen the
saved limits to make the check pass.

Release 0.47.1 reuses an identical existing grant for its original ticket without
another approval or an authority rewrite. It reports the older attachment flow
as approved access with a Peyton-owned technical blocker and removes its repeated
approval prompt. The actual live attachment check remains unverified. Final
acceptance remains with the owner. PR #74 passed macOS Validate and was merged at
`87a17b1`; Build 157 is installed and its real attachment ticket was inspected.

## Delivery states

Current installed runtime: 0.47.4, Build 163, merged in
[PR #80](https://github.com/ross-mulcahy/peyton/pull/80), main `dc1aee6`.
Its source fingerprint, strict signature, live health and native metadata match.
All 4 projects, 44 tickets, 311 existing runs, 4 captures and 4 Trash records and
private configuration hashes compare identically across its recovery-backed
installation. Full gates passed: 430 tests, 29 offline evaluations with no model
calls, native/signature/smoke checks, secret scans and macOS CI.

The authorized synthetic attachment message was prepared as already read. The
real signed Mail Build 112 retry found it but returned a failed receipt before
any output appeared. Both failed attempts and consumed allowances remain intact;
the AI mission stayed stopped and the ticket was not accepted. The same Build 112
normal UI displayed the synthetic message and its attachment metadata.

A temporary signed read-only diagnostic isolated the app defect: declared
encoded size was 98 bytes, but a bounded partial fetch returned 99 bytes before
EOF. The app rejected the mismatch before Save As. Temporary diagnostic code was
removed. The private Mail correction reads to a bounded EOF and accepts only an
exact encoded length or strict base64 with the corresponding CRLF-to-LF length;
truncation, invalid encoding and decoded/wire limits remain checked. Mail 0.8.2
Build 117 passes 77 backend/OAuth tests, blocked-network smoke, signing and linked
native fixture checks. The installed runner retained its immutable signed copy.

**Real Gmail save: passed.** The installed connector launched that actual signed
Mail 0.8.2 Build 117, selected the already-read synthetic test message and saved
one attachment inside the selected ticket folder through the shared Save As
action. The native runner independently verified the created file, and a separate
in-memory comparison matched it byte-for-byte to the known synthetic fixture.
Independent Gmail metadata before/after showed identical read state, labels and
history ID; the app also reported preserving flags, labels and stars. No new
build approval or repeated sign-in was required. The real Peyton UI displays the
successful check and saved-attachment result.

The earlier missing-message and app-failure runs, grants and consumed allowances
remain recorded. The follow-up stayed within the owner's standing instruction to
finish this scoped check after fixing the app: same message rule, destination,
read/save actions and 25 MB limit. No uncertain operation was replayed, no old
counter was reset and no additional messages were sent. The stopped AI mission
and its limits are unchanged; the ticket's queue entry remains paused after the
requested native check. The ticket and stabilization milestone remain unaccepted.
This verifies this live attachment path, not every attachment scenario or the
completion of pending worker phases.

Private evidence under `.cache/attachment-saveas/` includes
`install-confirmed-recovery/post-install-verification.json`,
`fixed-mail-installed-check.json`, `confirmed-live-result.json` and
`gmail-preservation.json`. Public records contain no account IDs, attachment
contents, original filenames or file hashes.

The follow-up Save As connector correction is merged as 0.47.2, Build 160, in
[PR #76](https://github.com/ross-mulcahy/peyton/pull/76), merge `2b952d7`. It routes
the already-selected destination through the app’s shared Save As action and
retains the original operation counter across an explicitly approved target
update. The native Mail 0.8.1 Build 112 fixture passes the linked action, 76
backend/OAuth tests and signing checks. These are isolated results, not a live
Gmail attachment pass.
The owner's later instruction to install the connector and finish the real
attachment check authorizes the corrected validated build for that same bounded
operation. That instruction is recorded privately. The original build-specific
grant remains in history; its replacement retains the selected message rule,
destination, read/save actions, 25 MB limit and shared operation counter. No
additional build approval was requested.

- [x] Finish full release gates and publish/merge the correction: 429 tests, 29
      offline evaluations with zero model calls, native package/signature/smoke,
      source/staged secret scans, configured-credential gate and macOS CI passed.
- [x] Install the validated Peyton runtime with a stopped recovery backup and
      preserved-history comparison.
- [x] Record the corrected Mail build through the installed native runner.
- [x] Execute the authorized live check through the actual signed app; record
      its genuine failure instead of treating isolated fixtures as live proof.
- [x] Complete a real attachment save after an eligible test message is available.
      The stopped AI mission and final acceptance remain unchanged.

The Mac was subsequently unlocked. Build 160 was installed in the original data
directory and its real native UI displays the matching version/build. Before
switching, dispatch was paused and the idle service identity checked; the old
app and a complete stopped workspace clone were retained. SQLite integrity was
`ok`. All 4 projects, 44 tickets, 307 existing runs, 4 captures and 4 Trash records
compared identically across installation, along with private configuration
hashes. The prior dispatch setting was restored before the explicit native check.

The installed runner retained signed Mail 0.8.1 Build 112 after its checks passed.
The real Gmail operation then returned `no-test-message`; no attachment file
appeared. Its read-only lookup found no eligible already-read Inbox message with
the required subject prefix. An independent connected-Gmail search also returned
no Inbox test-message IDs, even without the read restriction; that search alone
does not establish the native app's account identity. No mailbox change, repeated
operation, AI mission restart or ticket acceptance was performed. The failed run
and consumed operation remain recorded. Supplying test data is a separate issue
from approving a build; the attachment grant does not authorize creating mail.

Private source backups, owner instruction, installed-runner check, live result
and recovery evidence are under `.cache/attachment-saveas/`, including
`install-final/post-install-verification.json`, `installed-native-check.json`
and `live-result.json`. No account records or message contents are published.

The owner subsequently authorized creating one synthetic attachment message and
rerunning the bounded save check. That fixture was sent to the connected Gmail
account and prepared as already read; no unrelated messages were changed. The
first missing-message attempt remains recorded. The recovery corrections were
validated, merged and installed, preserving every consumed allowance and
rejecting uncertain-operation replay. The later corrected-app save passed as
recorded above.

| State | Evidence | Current result |
| --- | --- | --- |
| Merged | GitHub main `dc1aee6`, [PR #80](https://github.com/ross-mulcahy/peyton/pull/80); Peyton 0.47.4, Build 163 | Confirmed after reviewed macOS Validate success |
| Installed | Native Info.plist, live `/api/build` and real native UI: Peyton 0.47.4, Build 163; original data directory | History/configuration preserved; signed Peyton Mail Build 100 remains installed separately |
| Verified | 430 tests, 29 offline evaluations, native package/signature/smoke, installed health/history; Mail Build 117 native checks and real Gmail attachment save pass | Saved file independently matches synthetic fixture; Gmail read state, labels and history unchanged; earlier failures retained |
| Accepted | No stabilization acceptance has been given | Final milestone and product acceptance remain owner actions |

Build 157 runtime SHA-256:
`089f7263007fd51e8d6d6247a187f0d43bc1eac78239467144d0005b34a1b4af`.
The portable backup correctly refused the workspace at its existing 96 MiB cap;
the cap was not bypassed. Before switching, preserve a complete stopped workspace
clone and the old app; that clone’s SQLite integrity check returned `ok`.
All 4 projects, 44 tickets, 307 runs, 4 captures and 4 Trash records compared
exactly afterward, as did private configuration hashes. Restore the prior
dispatch setting. The actual native attachment ticket shows approved access,
attributes the technical blocker to Peyton and offers no repeated approval.
No live attachment operation, permission change or final acceptance was made.
Private evidence: `.cache/permission-reuse/install-recovery/`. Release gates:
`.cache/releases/2026-12-13T02-18-07.410Z-9e4eb657-f514-4ff9-8df5-60fcea86102c/`.

Baseline main runtime SHA-256:
`2adfe9f32f278e8ef74acc850be4866227e94d3806ffbcba239caecc862de361`.
The baseline installation matched main. The later screenshot correction and
publisher fix are installed as candidate 0.46.1, Build 134, with runtime SHA-256
`bc77416222aae6feb91b6872826f7302c4ce0c4f020c14171c9b63f188aa770d`.
Its bundle source was independently fingerprinted. The owner authorized merging PR #67; main now contains that correction at
`7d67507`. The app does not expose a Git commit through its
API. Neither correction changes workers, prompts, model defaults or project
permissions.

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
| Installed | Yes: validated candidate 0.46.1, Build 134, installed after an idle check and fresh recovery backup |
| Verified | Full validation passes: 394/394 tests and 29/29 offline evaluations, zero skips or offline model calls. Native smoke/signature and installed screenshot verification pass; publisher repeats its required gates |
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
- [x] Merge the checklist release PR after review/CI (PRs #67 and #68); stabilization acceptance is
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
verification above. The other queued verifier reached Review with synthetic checks
while direct input and live-account behavior remained unverified. Keep observed check results distinct from a
worker's claims and owner acceptance. No host experiments, ticket stacking or
unrelated features were started. Do not begin version 0.47 without explicit owner
acceptance of this milestone. Publish only this sanitized checklist and requirements
link and narrow publisher correction through the required release PR; leave the
real workspace and private evidence local. This candidate is installed for the
screenshot bug fix, but is not merged or owner-accepted. Preserve those distinctions.

## Screenshot relevance correction

The owner reported unrelated smoke-test images under **What Peyton saw**. The
earlier installed check established correct run ownership and successful image
loading, but did not establish relevance to the ticket. A shared smoke suite
produced the same time-zone, preview and final-screen images across different
tickets. Correct run ownership was insufficient evidence of relevant content.

The correction separates current-revision checks explicitly scoped to one ticket
in their saved profile from general app checks. General screenshots are collapsed
and labeled as unrelated to acceptance criteria; older revisions stay in Run
history. No filename or title matching guesses relevance, no private workspace
records are rewritten, and no new check or model call is started by displaying
the section. Regression coverage replays the shared-suite failure pattern and
checks stale/unknown revisions, missing or multi-ticket scope, foreign snapshots,
non-verification runs, ordering, combined limits and escaped labels. Native
`details`/`summary` follows Modern Web Guidance for a keyboard-accessible disclosure.

The screenshot correction and the previously checked publisher-path fix are
combined in one patch candidate, version 0.46.1 with a newly allocated build. The
new release PR supersedes the earlier candidate; source on main remains subject
to owner merge. Installation, verification and acceptance must be recorded
separately after the final gates.

The screenshot patch was verified in the native app on the reported ticket: the
empty-state text is visible, the general disclosure is closed and lists ten
images, and no unrelated images appear by default. Isolated browser replay also
verified Enter-key expansion, ten general images after expansion, and one visible
image for an explicitly scoped synthetic counterpart. The current-revision guard
retains older evidence in history.

Before installation, a fresh 88,150,491-byte portable backup validated. A complete
stopped workspace clone passed SQLite integrity checks, and the previous bundle
was retained. All four projects, 44 tickets, 274 runs, four captures and four
Trash records compare identically across the transition, including the owner's
latest real authorization. Private connection/configuration hashes are unchanged.
Dispatch was restored without reapproving plans or restarting genuine owner waits.
Detailed evidence: `.cache/stabilization/screenshot-browser-qa.json`,
`screenshot-bundle-verification.json` and
`screenshot-recovery/post-install-verification.json`. Acceptance remains pending.


## UI density correction

Owner requested review and simplification of the existing UI. This is a patch
release (0.46.2), not version 0.47 feature development. No worker prompt, model,
permission, approval or acceptance policy changed. Modern Web Guidance informed
native disclosures and removal of competing banners.

- [x] Remove decorative slogans and large summary tiles from the board; move
      project context and imported plans into a closed disclosure. Keep current
      planning actions visible. Compact autopilot status, cards and navigation.
- [x] Lead tickets with the next action. Keep questions and approval controls
      reachable; put working-copy paths/reset, completed progress, run history,
      attachments and execution settings under History, files & settings.
      Reset old section-open preferences once into the compact layout, then
      preserve the owner's new choices. Nested action shortcuts open their parents.
- [x] Review current worker and automated check attempts separately, newest first,
      retaining failed attempts. Collapse earlier attempts, files and review history.
      Acceptance criteria and decision gates remain explicit. Long reports keep
      their complete text in disclosures; evidence and artifacts remain saved.
- [x] Keep current queue entries before closed completed/cancelled history.
      Show twenty newest updates; older updates and alert setup are disclosed.
      Full messages remain available. File Allow retains the full path and limits.
- [x] Isolated browser checks: board, question/permission tickets, deliverable review,
      queue and updates. Enter toggles disclosures; nested phase shortcuts work;
      typed answers survive resizing and typed review feedback survives polling.
      At 390 px the dialog's client/scroll widths both equal 350 px, with Properties
      following the main content. Latest two fixture attempts are visible and ten
      earlier attempts closed. Pending file permission remained unapplied.
- [x] Validate 396 tests, zero skips, and 29 offline contract replays, zero model calls;
      verify bundled runtime fingerprint, deep strict signature and isolated native
      WebKit smoke before replacing the real application.
- [x] Validate a fresh 88,150,513-byte portable backup. Clone the stopped workspace,
      check SQLite integrity, and retain the prior application. Install candidate
      0.46.2, Build 138. All four projects, 44 tickets, 274 runs, four captures and
      four Trash records compare identically across the restart. Private configuration
      hashes and the configured data directory are unchanged; optional `.env`
      remains absent, as before. Restore only prior global dispatch intent.
- [x] Installed native checks show compact board/ticket/review, current queue with
      twenty entries and closed history of 34, twenty recent updates with older
      history closed, and unchanged owner actions in To do. The reported ticket
      still shows no ticket-specific screenshots and ten closed general screenshots.
- [ ] Owner review, merge and acceptance of this UI patch. No owner ticket was
      authorized, accepted or reopened during this verification. The milestone
      remains unaccepted; version 0.47, host experiments and ticket stacking stay paused.

UI runtime SHA-256:
`78a5a0c0e476357f1f3fe223fafe0a0e9ce315cf639d84689c4fc490add45ae9`.
Local evidence is ignored under `.cache/stabilization/`: `ui-final-validate.log`,
`ui-final-static.log`, `ui-bundle-verification.json`, `ui-native-smoke.log`,
`ui-browser-qa.json` and `ui-recovery/post-install-verification.json`.


## Status, evidence and completion stabilization

Owner requested all four follow-ups: truthful status, usable evidence, the Gmail
acceptance loop, and an end-to-end ordinary ticket lifecycle. This is patch
stabilization, not permission to begin version 0.47 or accept owner deliverables.

- [x] Correct “Peyton is working” on an idle, paused technical blocker. Add
      structured activity state so queued, paused, blocked and active work differ.
      Preserve exact blocker details under the disclosure.
- [x] Identify review provenance: worker claims versus saved automated checks,
      reported per-criterion gaps, recorded build, check scope and limitations.
      Compare saved source/build fingerprints and test configuration when opening
      review, without changing any record. Exercise stale files/configuration,
      missing reports, running checks, later failures, foreign Origin and missing IDs.
- [x] Find and fix the permission-context defect in ticket working copies: a valid
      existing one-file grant disappeared because the copy changed project.path.
      Project the active original-folder grants into the copy’s context; retain
      exact resources/actions/limits/fingerprints. Tests exclude revoked, foreign
      and previous-folder grants and prove saved project records are untouched.
- [x] Audit the outstanding Gmail deliverables privately. A current supplied-file
      approval already exists and the bytes still match. Do not request it again
      merely because a worker lost its context. Older Gmail-session approvals are
      bound to a previous project folder and remain unusable.
- [x] Back up the real workspace, then run the existing isolated CD46A project
      checks. Build, backend/OAuth tests, network-blocked smoke, approved signing
      and native smoke all pass on Peyton Mail 0.7.1 Build 98. Verify saved artifact
      hashes, formatted fixture rendering, active-content controls, plaintext
      fallback and an empty resource-request log. This is fixture evidence, not
      a real-account observation. The owner accepted this deliverable after reviewing it.
- [x] Confirm Attachments’ saved checks still match its working copy, Build 103;
      the native report includes the attachment list. Its real Gmail save remains
      unobserved, despite a worker’s “met” label for a partly automated criterion.
      Prepare an owner-only exact-action assessment on that existing ticket.
- [x] Test one complete synthetic lifecycle through actual APIs: clarification,
      assessment/approval, paused and running queue, cancellation, bounded native
      recovery, Build/Verify, requested rework, stale-review rejection, acceptance,
      a validated backup and service restart with history retained. Stub workers
      and a synthetic native report make no claim about live model compliance.
- [x] Validate 402 tests (zero skips), 29 offline evaluations (zero model calls),
      runtime fingerprint, deep strict signature and isolated native smoke for
      candidate 0.46.3, Build 145.
- [x] Install the candidate after the owner finished their review, with a fresh
      idle check, recovery copy and preserved-history comparison. All four projects,
      44 tickets, 276 runs, four captures and four Trash entries compare identically;
      private configuration hashes match. The owner accepted the HTML deliverable
      and requested changes on a separate signing deliverable. Dispatch is held
      during the owner’s signed-build observation so a rebuild cannot replace it.
- [ ] Complete the real Gmail observation and exact-build Keychain observation
      where existing permissions and supported app-owned capabilities allow it.
      No broader host experiment, new session access or synthetic live pass.
- [ ] Owner accepts or requests changes on the deliverables and explicitly
      accepts/rejects the stabilization milestone.

Private evidence is under `.cache/stabilization/trust/`: `acceptance-audit.json`,
`gmail-check-state.json`, `native-report.json`, `native-webkit-resource-requests.json`,
`lifecycle-test.log`, `validate-final.log`, `bundle-verification.json` and `recovery/`.
Project-specific decisions and private file details remain outside public Git.


### Reported Ask Peyton clipping

The owner reported a chat panel cut off by the ticket dialog. The panel was a
fixed aside appended inside the scrolling dialog. Give chat its own native
top-layer dialog outside rendered ticket content, using Modern Web Guidance for
focus, Escape and clipping boundaries. Preserve the unsent draft and isolate
asynchronous project responses. Show reply timestamps and changed-record notices.
Synthetic browser checks sent a question and received a stub response; at 390 px,
the panel fits from x=20 to x=370 with equal client/scroll widths (348 px). Escape
closes chat while leaving the ticket open, and reopening retains an unsent draft.
Installed native WebKit shows the full chat and Ask button, and old saved history
is explicitly marked stale.

A signing delivery gap was also established without reading credentials or
changing Keychain: the running mail app came from the project’s ad hoc build,
while Peyton checked a separate Apple Development-signed copy. Signature checks
identify the exact signed Build 98 for the owner to observe. This does not yet
prove repeated prompt behavior or cross-build account access. The owner performs
any sign-in/Keychain choice and retains final acceptance. No host experiment was
started and no new Gmail permission was applied by the stabilizer.


Final combined validation: 402 tests and 29 offline contract replays passed on
unchanged source, with zero skipped tests. The cancellation scenario initially
exposed a race in its synthetic worker: cancellation could precede installing
its abort listener. The fixture now also handles an already-aborted signal; the
full suite and standalone scenario pass without raising timeouts or bypassing
checks. The final package fingerprint/signature/native smoke match Build 145.

The native chat check returned a real read-only reply acknowledging the accepted
HTML ticket and paused work; it did not claim work was running. Detailed reply
accuracy remains bounded by the records and provider response. A fresh assessment
was requested for the repeated newsletter permission request after installing the
context fix; no new file grant was applied by the stabilizer. The owner’s live
signed-build observation and outstanding exact-action approval remain owner steps.

## Permission approval during active work

The owner encountered “Finish active work before approving a new project
permission” while a different ticket was running. The check was global, even
though the pending ticket's decision and the active worker's saved permissions
were independent. Existing project-folder access already inherits across phases;
this fix does not infer Gmail access or other external permissions from it.

- [x] Permit an explicit additional project grant while another ticket runs.
      Keep the same-ticket active-run, maintenance, stale-assessment and owner
      approval checks. Replacing a file grant and revocation still wait for idle.
- [x] Retain the active worker's saved permission context. Adopt the added grant
      only into future queue plans that matched the unchanged project beforehand.
      Keep manual pauses, changed plans and other projects untouched; discard
      old paid estimates so the ordinary spending approval gate runs again.
- [x] Synthetic API checks hold an actual worker open during approval, prove its
      context is unchanged, and verify later phases inherit the exact grant.
      Negative cases cover replay, stale context, missing consent, same-ticket
      activity, cross-project scope and replacement/revocation adoption.
- [x] Full validation passes: 405 tests, no failures or skips, and 29 offline
      evaluations with no model calls. The packaged runtime fingerprint, deep
      strict signature and isolated native smoke all pass for 0.46.4, Build 146.
- [x] Validate a 91,310,025-byte portable backup and retain the stopped workspace
      clone and previous application. Install after an idle check; compare all
      four projects, 44 tickets, 282 runs, four captures and four Trash records
      identically across restart. Configuration hashes match; dispatch intent is
      restored. Native UI and live API show 0.46.4, Build 146, with the owner's
      attachment permission request still pending. No new access was granted.
- [ ] Publish the combined update for owner review and merge. It includes the
      prior chat/status/evidence fixes so only one release needs to be merged.
- [ ] Owner decides the outstanding attachment access request and acceptance.
      The stabilizer does not approve it on the owner's behalf.

The owner reported no repeated prompts when reopening the same approved signed
mail Build 98. That observation is recorded on the original local ticket; it is
not cross-build Keychain evidence or acceptance. The prior dispatch setting was
restored after the owner completed that observation. No Keychain settings changed.

Ignored local evidence: `.cache/stabilization/permission-validate.log`,
`permission-native-smoke/bundle-verification.json` and
`permission-recovery/post-install-verification.json` (the latter two directories
are also under `.cache/stabilization/`). Full private records stay outside Git.

## Autonomous continuation: dispatch contention

- [x] Review and merge PR #70 after macOS validation under the owner's delegated
      merge authority. Main is `43d69fc`; close superseded #69 and defer #55 without
      deleting its design branch. Neither merge authority nor the lifted feature
      freeze implies acceptance or broader account access.
- [x] Audit the installed L3 project privately. It had stopped the whole project
      after “Work is already active,” with many independent entries paused by that
      stop. Permission inheritance was already enabled; this was a scheduling race.
- [x] Reserve the execution slot before asynchronous authentication, working-copy
      setup and file checks. Treat typed contention as a deferred launch in queue,
      decision and recovery pumps, then wake automatically. Keep actual failures
      and all spending/scope/owner gates. Recheck owner edits, provider policy and
      queue pause/cancel after file fingerprinting, before executing.
- [x] Full validation: 408 tests and 29 offline evaluations pass, no skipped tests
      or offline model calls. The complete suite exposed an overstrict initial
      reservation gate on unstarted-ticket edits; retain those owner edits and
      reject stale launches instead of disabling that contract.
- [x] Package, fingerprint, strict-signature check and isolated native smoke pass
      for 0.46.5, Build 148. Validate a 93,831,915-byte portable backup and retain
      the prior app plus stopped workspace clone (SQLite integrity `ok`). All four
      projects, 44 tickets, 290 runs, four captures and four Trash entries compare
      identically across restart; private configuration hashes match.
- [x] Recover only the confirmed false scheduling stop after checking its plan is
      unchanged. Resume the existing L3 mission after subtracting previous usage:
      162 minutes and 20,299,675 tokens remain. Preserve manual/owner gates and
      restore original global dispatch. This is not a new allowance.
- [ ] Publish and merge the dispatch fix after the required release and macOS gates.
- [ ] Implement and independently verify a narrowly scoped app/session connector.
      Permission approval does not provide missing signed-in application control.
      Do not label live account tests passed based on offline recovery checks.
- [ ] Owner accepts remaining deliverables and the stabilization milestone.

Direction and completion criteria: [AUTONOMY.md](AUTONOMY.md). Private evidence:
`.cache/stabilization/autonomy-audit.json`, `dispatch-validate-final.log`,
`dispatch-native-smoke/bundle-verification.json`,
`dispatch-recovery/post-install-verification.json` and
`dispatch-recovery/autonomy-resume.json` (all under `.cache/stabilization/`).


## Scoped connector release — 13 December

- [x] Preserve the existing attachment ticket copy and source hashes before
  integration; pause its blocked job only. No account grant or final acceptance
  was made on the owner’s behalf.
- [x] Native private-pipe transport passes bounded write/hash, sign-in readiness,
  scope/identity mismatch, revocation, altered mailbox, cancellation and linked
  output negative cases.
- [x] The linked Mail adapter passes its isolated build, 76 backend/OAuth tests,
  network-blocked backend smoke, approved signing and native connector smoke.
- [x] Synthetic server recovery hands successful evidence back to the worker,
  preserves owner acceptance, rejects forged/stale approvals and does not replay
  a persisted consumed operation. These are fixture results, not live Gmail proof.
- [x] Finish full release gates, publish/review/merge PR #72 and install Build 154.
- [x] Record an immutable validated Mail 0.8.0 Build 107 snapshot through the installed runner; its native connector fixture passes.
- [ ] Resolve the adapter’s mismatch with the saved attachment limits. The older
  build-specific, owner-selected-message/Save As grants remain approved. Do not
  present Peyton’s missing support as another owner approval task. The different
  prefix-based selection/shared-writer flow has not been authorized.
- [ ] Observe the approved live check and worker continuation; retain any genuine
  sign-in, account, budget or product gate. Final ticket acceptance remains open.

Private integration evidence and recoverable original project files live under
`.cache/app-connector/`; project source, account records and attachments are not
published with Peyton. New capability release: 0.47.0; build metadata is generated
by the release tooling after final source changes. The milestone remains
unaccepted until the owner explicitly accepts it.


## Installed delivery and real-app send check

Peyton Build 154 runtime SHA-256:
`897d984f4eb0a9fd8aa481c7b87394d0b417e5b0e6c0beeb6f50b78e3dd233e1`.
The packaged source was independently fingerprinted and its deep strict signature
verified. Before switching, dispatch was paused, the idle workspace identity was
checked and a 99,092,870-byte portable backup validated. A stopped full workspace
clone and the old app were retained. All 4 projects, 44 tickets, 303 existing
runs, 4 captures and 4 Trash records compared exactly across installation;
configuration/credential-file hashes were unchanged. Dispatch was restored to
its previous setting after isolated connector preparation. Evidence:
`.cache/app-connector/install-recovery/` and `installed-native-check.json`.

A real GUI test then reproduced the reported delivery placeholder in the running
Mail Build 98. The Send implementation was present in the separately checked
Build 100; it had never reached that running copy. The exact current Build 100
source/build fingerprints still matched its saved verification. An approved
signed copy was prepared without rebuilding it, then exercised in the actual
native app with explicit owner authorization for exactly one synthetic new
message and one reply to the owner's chosen address. Both composers completed;
both messages appeared in real Gmail Sent. Independent Gmail metadata confirmed
one thread and correct In-Reply-To/References links. The receiving Inbox in Apple
Mail showed the same two synthetic bodies as one conversation; the owner also
confirmed receipt. Actual app and recipient screenshots were captured in chat.

The identical signed Build 100 is now installed at `/Applications/Peyton Mail.app`;
its About window showed 0.7.1 (100), and reopening loaded the real Inbox without
a repeated Keychain prompt. The original Build 98 and its open draft were
preserved. These observations establish this live send/reply path; they do not
waive independent review findings, establish every failure path or accept the
ticket. Private receipts, identities and recovery records are under
`.cache/real-mail-send/`, excluded from Git. No private message/account records
are published. The manual send check does not establish that the separate live
attachment connector operation has run.
