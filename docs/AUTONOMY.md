# Scoped autonomy

The owner authorized scoped autonomy work on 13 December 2026 and delegated
reviewed release merges and draft cleanup. Final product acceptance and new
external access remain owner decisions. Host experiments and ticket stacking
remain excluded. Lifting the feature freeze is not acceptance of unverified work.

## Goal builds

Home delegates planning through delivery for a new product. The planner can specify a list of prerequisite numbers for every ticket. Numbering follows plan order. Every edge points to an earlier ticket and every ticket contributes to the final delivery. Older plans without these lists retain sequential or paired scheduling. Ordinary scoping still creates drafts for review.

The queue serializes launch preparation, then permits up to sixteen independent tickets from one graph to run concurrently. Each uses a private working copy. A freed slot can start a ready successor while unrelated branches are still running. All calls share the deadline and token budget. The host reserves the unused portion of active turns. It leaves one logical CPU and one GiB of available memory for other work and allows at most one slot per two GiB of installed RAM. Each additional model share needs 32,000 unreserved tokens. If readings are unavailable, one eligible worker can still run. Provider accounting can arrive late.

Peyton reconstructs each ticket’s inputs from verified ancestors. Optional file assignments restrict additions to declared paths. For unrestricted tickets, the host tracks each branch’s writes and deletions relative to its own input. Newer writes supersede ancestors. Disjoint line edits and compatible changes to separate JSON properties merge in the host. A bounded text conflict can go to the integration worker with the verified variants and common base. Unresolved markers block host execution. A disputed binary, deleted file, permission change, ownership conflict or ambiguous base stops integration. A join preserves the common test suite once and adds the test increases across unique ancestors. The host independently reconstructs these inputs at delivery.

On legacy plans, a planner can separate a new module with an explicit interface from its callers. On the first build attempt with at least one million reported tokens left, the host reserves 100,000 of them for a second subscription session. That session receives only its task and ticket context and returns proposed file contents. Both calls share one queue entry and deadline. Peyton waits for both to exit and verifies new paths, contents and ownership before integrating. If a proposal fails validation, one programmer can complete the contract within the existing correction and budget limits. Ambiguous cleanup or missing usage holds the build. Older plans without these assignments continue with one programmer.

A successful process exit alone cannot release work. The verified revision must have matching source, checks and review, including evidence for every criterion. A clean final check and a fresh copy of the exact tracked files produce the delivery. A Personal goal must explicitly choose a hosted target before Peyton publishes a new site or updates an existing one. Payment, new permissions and customer acceptance remain separate. The [user guide](USER_GUIDE.md) covers limits and feedback.

For a delegated plan, the host accepts up to 64 tickets and retries an invalid plan once within the same budget. Regular scoping retains its existing limit. A verified boundary allows one restart after the host validates the plan, prior receipts and remaining budget. A partially completed turn or final export cannot authorize new work. The queue stays locked for that goal during the check.

Peyton copies only the tracked manifest into each successor and each clean check. It compares bytes and modes before accepting a copy. Goal checks require a runner summary and preserve a floor on passing tests across tickets and feedback. That floor catches disappearing tests, though equally numerous weak tests can still miss a regression. The independent review remains mandatory.

A static web goal serves web/index.html from a disposable copy. The top-level peyton.browser.json contains only a steps array, limited to 96 entries and 64 KiB. Automatic roadmap changes must retain every original browser step in sequence. New checks may be inserted. Use additional offline tests when the journey is full. Use the existing declarative browser actions, including reload to check saved data. Supply a meaningful assertion after interacting. Peyton supplies the local origin, 1280 × 800 and 390 × 844 viewports, and fresh browser contexts. Neither application-specified URLs nor response mocks are available in this mode. This verifies the paths exercised by the recipe.

After successful delivery, a static product runs at a dedicated loopback address. The browser test server uses the same content and response policy. On restart only registered, enabled products with matching verification evidence return to their saved ports. The browser origin holds user data. An occupied port is retried without substituting a different origin. Previously delivered apps remain offline until explicitly started.

Public demo deployment runs only after local verification. The host scans an isolated copy of the supported web assets, then packages them as inert data in a fixed server module. The signed-in Spacefast CLI must resolve a fresh public target. Peyton checks the activated site without a login and tests persistence and write conflicts on a disposable workspace. A failed or interrupted deployment may already have created a site. Never create a replacement automatically. Recheck the provider before retrying.

For persistent releases Peyton stores a random owner credential in a local file restricted to the current account. The generated server holds its digest. An authenticated request creates a single-use grant valid for one minute. The browser clears its fragment and exchanges the grant for a host-only HttpOnly session cookie. SQL stores hashes of grants and sessions. The service keeps up to 16 sessions for 30 days. The browser client still uses a per-browser workspace header for temporary local checks.

Hosted protocol 2 adds an invite-only shared workspace. The owner uses the authenticated Mac service to manage members. A single-use invitation enrolls one browser for up to 30 days. The Worker looks up the session on every request and checks editor authority again after reading write bodies. A member can see all current shared data including archived rows. Owner history, health probes and grant management require stronger authority. Applications receive the current role through `GET /api/access`.

The Worker provisions versioned SQL tables on demand. It records the schema version after checking the new projection and refuses unsupported future versions. The existing document stays at `/api/state`. Collections at `/api/records` have independent record revisions, an 8 KiB write limit and 1,024 IDs including archives. Updates are atomic per record. There are no cross-record transactions. Older Workers leave these tables intact.

Peyton checks eligible protocol 2 sites in the background, at most one at a time. Checks verify the live channel, owner-only probe, HTML, release identity, rejected anonymous access and last observed revision and record count. Interrupted checks cannot overwrite a newer release. A failure only affects health reporting. Three consecutive failures trigger an alert and the next success clears it. The site keeps serving when Peyton is closed, but background checks pause.

An update must match the original team, site, owner, saved release and active version. A verified previous release remains the rollback target. Spacefast version switching restores the exact files with their saved rewrites. The host checks the active pointer before and after the operation and checks the matching HTML, release and isolated database probe. External channel changes can race the provider call. Ambiguous failures require inspection. A release switch never rewinds the database. Applications must keep data compatible across versions.

## Operating target

Give Peyton a project outcome, constraints, authorized resources/actions and a
bounded budget once. Peyton plans, builds, tests, repairs, continues independent
work and assembles current evidence. Interrupt the owner for a product decision
the records cannot answer, sign-in or genuinely additional access, an exhausted
budget/recovery limit, an irreversible action, or final acceptance. Routine Start,
Resume, permission lookup and technical coordination should not be owner jobs.

## Evidence from the audit

The current L3 workflow can stop a whole project because a launch races another
operation and receives “Work is already active.” A dispatch slot must cover the
asynchronous preparation before a run is recorded, not only the active worker.
This is the first fix; it does not require more model intelligence or permissions.

Project-folder access and additional project grants already inherit across
tickets, including their working copies. A permission records authorization;
it does not create an app/session control capability. Current workers can build
and inspect project files; Peyton's checks can exercise isolated native/browser
fixtures. They cannot generally operate a real signed-in desktop application.
An approved account check can therefore still stop with a missing adapter.
Offline success and worker claims must never conceal that gap.

Private interruption counts and ticket-level reasons are retained locally under
`.cache/stabilization/autonomy-audit.json`, not exported into public source.

## Delivery order

1. **Reliable continuation.** Reserve launches through authentication, folder
   preparation and evidence checks. Automatically defer contention, wake pending
   work and assessments after release, and retain every pause, scope and spending
   gate. Distinguish a real failure from waiting for the executor.
2. **Executable project capabilities.** Add a narrowly scoped app/session
   connector, with one real supported operation implemented end to end before
   advertising support. Prefer an instrumented application API over arbitrary
   host scripts. Bind requests to the approved project, app identity/build,
   resource/action, output folder and limits. Keep sign-in and secrets inside
   the application; give workers redacted operation results and evidence receipts,
   not credentials or private account contents. Missing or changed identity,
   unavailable connection, timeout, cancellation and prohibited actions must fail
   closed. Any additional permission is reviewed after the implementation and
   synthetic checks are concrete, before enabling a live operation.
3. **Recovery with a useful stopping rule.** Repair supported local failures
   within the existing attempt and spending limits. Preserve other eligible
   work when a failure is demonstrably confined to one ticket. Stop for uncertain
   shared-state/security failures. Do not repeat offline checks to claim that a
   missing live-session connector was recovered.
4. **Outcome review.** Present one project delivery summary with current build,
   tested behaviors, gaps and decisions, retaining the per-ticket trail and
   owner-controlled acceptance. Approval of an intermediate plan is not product
   acceptance. This does not authorize stacking work on unaccepted tickets.

## Acceptance evidence

An isolated project must complete Build, checks, revision/retry and Review without
manual Start/Resume coordination, while respecting explicit pause/cancel and
negative permission/spending cases. One supported app operation must then execute
through its actual connector and retain independent observed evidence. Live
account behavior requires a separately authorized exact operation; synthetic
fixtures do not establish it. Record every unavoidable owner interruption and its
reason so future changes demonstrate reduced supervision rather than more labels.

Prompt/model/skill changes require the separately configured, budgeted live
before/after evaluations in AGENTS.md. No live evaluation budget is inferred from
this autonomy direction.

## Scoped connector implementation

The v0.47 candidate implements the first native operation described in
REQUIREMENTS: one bounded attachment save through the project’s signed app. The
app SDK is `scripts/connectors/PeytonAppConnector.swift`. It uses inherited private
pipes (FD 3 requests, FD 4 redacted replies), not a network listener or a worker
command tool. Supported apps must include `PeytonAppConnectorVersion=1` in their
Info.plist and exercise their linked adapter in their isolated native smoke test,
recording the exact check name exported as `appConnectorCheck`. The demo fixture
must use isolated data and must never authenticate. Production hello identifies
mode `live`; a fixture hello cannot satisfy a real check.

Peyton retains signed builds by project and verification run. Scope previews bind
the current validated app, ticket revision, source and targets. Approval is an
owner action, may occur during unrelated work, and adopts only the saved ticket
plan. A private native runner reserves the normal dispatch slot, records one
operation before writing to the pipe, validates receipts and saved bytes, then
returns evidence to the assigned worker. Sign-in readiness wakes the recovery
pump. Two persisted connection attempts are allowed before any operation; a sent
operation is never replayed automatically, including after a service restart.

This is scoped operation support, not general desktop autonomy. Projects without
the adapter still report the missing capability. Existing account grants are not
silently converted. Owner sign-in, a genuinely new scope, budget exhaustion and
final acceptance remain explicit boundaries.

Connector execution metadata is not additional authorization. An exact saved
scope for its original ticket can acquire that local binding automatically;
its permission record and one-operation consumption remain unchanged. Legacy
owner-selected-message/build-specific grants stay approved but cannot authorize
the different automatic-selection flow. The UI attributes that adapter mismatch
to Peyton and does not ask the owner to repeat the approval.

The corrected Save As path passes the owner’s fixed destination to the same
app action used after interactive destination selection. It does not pretend to
press the OS chooser’s Save button. A build-specific old grant still needs an
explicit corrected-target decision; preserve it in history and share its durable
operation counter with the replacement. Native-only checks requested after an
AI mission stops do not renew that mission’s time/token allowance or dispatch a
worker. Their queue entry remains paused after the check. A native fixture pass
does not establish the real account operation.

## L4 mission evidence and next steps

### Choosing a mission

Open mission readiness and expand **Run selected tickets only**. Selecting a ticket limits the mission to the checked entries. A selected **Resume hold** starts with evidence recovery and can continue into worker phases. **Check eligibility only** reports a technical hold and leaves the queue entry untouched. For a single local check without AI work, use the separate local-check option. Leave all checkboxes empty for the default scope.

A build number is local to a ticket copy. Peyton checks the source, targets, worker provenance and approved profile before executing a new candidate. Replaying a known build also requires the retained identity. Matching saved images can go straight to the worker. Owner sign-off stays separate. Earlier missions appear in readiness after the next start. History begins with the last mission available at upgrade.

### Offline desktop verification

An app can link [PeytonDesktopProbe.swift](../scripts/desktop/PeytonDesktopProbe.swift) into a macOS smoke target. Only enable it in the existing offline smoke path with synthetic fixtures and an in-memory account store. Use the actual build identifier, wait for the fixture to settle and use window coordinates from the rendered view. The runner denies network access. The probe posts events to its own app and uses the enabled menu item's action. It never posts system-wide events or requests Accessibility access.

For example, include this plan in the project's approved native test profile.

```json
{
  "native": {
    "executable": "build/Demo.app/Contents/MacOS/Demo",
    "desktop": [{ "action": "click", "target": "details", "expect": "panel-open" }]
  }
}
```

In the app's main-actor smoke handler, add the trace before saving the native report.

```swift
let probe = try PeytonDesktopProbe(window: window, build: build, offline: usingOfflineFixture)
try await probe.step(.click(buttonCenter), target: "details") {
    detailsPanel.isVisible ? "panel-open" : nil
}
report["desktop"] = probe.report
```

The observation must initially be absent and become available within five seconds. A plan accepts 1–12 steps using `click`, `double-click`, `menu` or `shortcut`. Keep each PNG under 2 MiB and the entire verification evidence under 6 MiB. The runner checks the order, targets, observed values, build and each frame. The trace is app-reported evidence of the specified interactions. It cannot certify physical input, an original binary built without the probe, a recording or a comparison of two builds.

### Replanning and decisions

Open **Review mission** to inspect a repair before selecting a held ticket. Peyton separates the failing observation, an alternative approach and the remaining acceptance checks. A failed native check from an earlier mission can qualify if the latest run has one named assertion, a normal failure exit, verified build provenance and the same isolated inputs. Peyton compares the source and output fingerprints at selection and again before dispatch. A repair uses the mission’s existing allowance. If verification needs a recording or a comparison the runner cannot produce, the plan explains what evidence is missing and keeps the ticket paused.

The work stays within the approved ticket. Guidance shows a breakdown after repeated rejection or exhausted checks or review. Creating separate tickets, changing requirements and accepting the result remain owner actions.

On Home, **Review & answer** lists matching questions and the next phase for each ticket. Presentation questions can share an answer across different wording. Other shared choices require identical project-wide wording. Prior owner answers and explicit project decisions such as `Theme: Dark` can suggest a response. Conflicting sources require a fresh choice. Related decisions are context only. A changed group requires a refresh.

Select **Remember** to reuse a short display value in future L4 work for the same project. Peyton checks the source, mission scope, holds and budget each time, records the source on the answer and schedules the usual decision review. Correcting or deleting the source prevents reuse. Choose **Stop reusing** in **Project knowledge** to remove a default. Approval, spending, access and visual sign-off stay separate.

In an isolated L4 project, a normal selected mission also checks questions already on hold. To check only decisions, select up to 20 paused question or recording tickets and choose **Resolve selected decisions locally**. Peyton verifies recordings, records the source of each reused answer and lists remaining choices on Home. It preserves the previous preview and starts no workers. When the last question is answered locally, choose a worker for assessment. An unchanged selection with unchanged inputs reuses its last result. Repeat only when the evidence or available answers change.

### Recording a desktop comparison

In Home, open **Desktop recordings** for a project with an enabled native test profile and an isolated, paused ticket. Choose the ticket, app bundle path relative to its working copy, expected build number and a duration from 5 to 120 seconds. Use a test app designed for offline demo data. The recorder needs macOS 15 or later, the Swift toolchain and macOS screen recording permission. It does not request Accessibility privileges.

**Launch & record** checks the signature and bundle metadata, copies the app into a temporary directory, and runs that copy with a temporary home and a network restriction. ScreenCaptureKit includes only the launched app’s windows on its initial display. It excludes audio and the system cursor. The app closes when recording ends. Use the controls during capture, or select automatic steps for a smoke target implementing the configured desktop plan. The probe supports click, double-click, right-click menu, Control-click menu (`control-menu`) and shortcut actions. An automated clip needs the expected observation and a frame digest for every step in order.

Record each requested build separately. The local MP4 files stay in the workspace recordings directory. Review clips from Home. On explicit ticket selection L4 rechecks the recording digests, app bundles, ticket revision, blocker and source/target fingerprints. Matching clips move the mission item to human review. They do not prove a negative control, grant access, or change the ticket’s acceptance criteria. A mismatch leaves verification unresolved. The single-build smoke runner cannot satisfy a recording request by itself.

### Continuous integration

Enable integration in Project context. With two or more eligible completed copies in Review, L4 checks the combined changes on a temporary copy of the current project. **Check ready copies** also runs this from Home. A scoped mission only considers selected copies and skips the separate project-wide delivery check. A read-only overlap check for selections of 2–20 active copies can flag shared paths before ticket completion, even when integration is disabled.

Peyton orders up to 20 copies whose prerequisites are accepted or included in the group. It coalesces identical edits and deletions. For independent text edits it uses Git’s three-way file merge on verified temporary copies. If the project moved on, it can recover the exact starting file by digest from the saved history of an accepted ticket in this project. Missing ancestors, competing edits, incompatible permissions, unsafe files and exceeded limits block the combined check. Home distinguishes the read-only mission comparison from actual combined tests and lists the competing tickets. When two tickets compete, Peyton can also compare the remaining groups by leaving out one of the pair at a time. Home lists conflict-free combinations without running held work. A resolved file alone conveys no approval.

Peyton compares up to 30 affected paths, with a 2 MiB limit per text file and a budget of 64 merge calls within ten seconds. Group checks use the approved local profile. A local assertion failure can trigger two smaller checks when the halves have their prerequisites. Both halves passing leaves the original failure visible. No candidate is applied. Individual acceptance still checks the current shared project.

### Semantic conflict resolution

When a three-way merge encounters overlapping lines, Peyton can match independent edits to JSON object keys, Python dictionary entries and named functions, and simple Swift properties and initializer arguments. Arrays stay atomic. Python checks can detect a literal key colliding with an uppercase string constant. Uncertain changes, missing parsers, duplicate identities and competing values stay unresolved. The local comparison uses isolated Python 3 parsing and Swift compiler parsing as appropriate. It does not import the project, invoke a model or execute the candidate.

Home lists the matching rules, the number of disputed sections matched and the remaining conflicts. Partial results are diagnostic only. A complete merge must still pass the approved project checks, including observed test execution, on a disposable candidate. A command that exits successfully without recognizable test results is insufficient. This verifies the configured suite, which may not cover every acceptance criterion. Source fingerprints are rechecked before a pass or preview. Owner decisions, access and individual acceptance remain separate. Existing projects need no migration.

Home shows the last group result, members, checks and any smaller check results. If the combined run supplies a PNG, the successful result includes a preview. Peyton rechecks the candidate fingerprint and image checksum when opening it. Saved results describe the snapshot that ran. A later change calls for another check.

### Local dependency repair

On a scoped L4 mission, choose **Check test expectations, repair fixture IDs and link functions locally** to compare without contacting a model. Model-assisted repair also runs this step first. When a new numbered sample record collides with a named ID in the same Python mapping, Peyton can move the literal ID to a free number. It checks up to 32 references in the affected copies, including Swift smoke selectors, then repeats the comparison. Home shows which original lines moved and how many sections remain.

This first pass handles one unambiguous collision in demo, sample or fixture data. It considers changed Python and Swift files from the selection. It cannot infer dynamic IDs, migrate real records or rewrite tests. Unsupported references, conflicting ownership or changed inputs stop the proposal. A partial comparison never produces a usable draft. Local-only mode can produce a complete draft without a model if the remaining changes merge cleanly.

### Function-aware repair

The local comparison also checks for linked definitions and callers in a disputed file. It can combine independent Python parameters with their positional arguments or match a conversion moved into a caller with an argument added by a second ticket. It requires a unique plain module function and one direct use. Decorators, aliases, defaults, unpacking and ambiguous calls prevent this automatic rewrite.

For Swift, Peyton uses parser ranges to link a changed helper to a disputed caller. If model repair is enabled, the caller section can extend from the dispute to the end of that function body, up to 4,608 characters per version. This lets the proposal coordinate callback arguments and evidence filenames with the helper. It cannot reach into the next function. A link marked for review remains unresolved.

For a sequential Swift dispatcher with a duplicated run of integer cases, Peyton can move the appended cases together with one direct callback and a matching stage label. It checks case bodies and rejects ambiguous jumps.

Home names the caller and helper and counts local resolutions separately. Before saving a draft, Peyton parses the full candidate and rechecks the linked Python arguments or Swift labels and evidence paths. Static checks do not prove runtime behaviour. Integrated builds still require an eligible group and enabled integration.

Peyton also compares independent edits to multiline HTML literals, lists of markers and Python module constants. It can preserve a separate Swift guard clause or stylesheet insertion alongside an adjacent edit. Home counts these local matches before grouping the remaining disputes into function bodies.

### Test-aware repair

Peyton reads up to four companion Python test files per disputed Python module. It looks for `test_<module>.py` and `<module>_test.py` beside the module, in its tests folder or in the root test or tests folder. Each file is limited to 512,000 bytes. It parses the actual merged tests locally without importing the project. Detected test deletions, new skips, lost assertions and changes to recognised negative controls stop the comparison. Drafts record the companion file hashes and check them again after eligible integration tests.

A simple single-argument function returning a literal dictionary lookup can combine independent new entries when both sides retain the original mapping and fallback and one companion suite checks every new key. The values come from the source copies. Conflicting literal assertions stop before the model call. A candidate that breaks those cases or loses the verified lookup shape cannot produce a draft.

For changed Python tests with literal HTML fixtures, Home compares exact output checks to neighbouring examples that preserve table spacing or simple inline dimensions. Review the indicated test locations and any related implementation keys. An explicit style restriction in the acceptance criteria calls for reviewing its scope before changing the implementation. These hints cannot prove that a test is outdated or that it would fail. Test files remain read-only. This static comparison does not run held copies.

### Model-assisted conflict repair

To request a repair, select 2–20 isolated tickets in an L4 mission and enable **Include local repair and try one model-assisted conflict repair**. The option starts off. All tickets must have the same first-phase subscription assignment allowed for this workspace. The project needs its current read/write grant. Manual pauses and live connector work stay outside this flow.

If conflicts remain after local comparison, Peyton can send the selected titles and acceptance criteria, disputed Python or Swift source including eligible complete function bodies, linked caller sections and signatures, and up to 800 characters of context on each side to that subscription provider. The model can also receive a fixed set of formatting categories and flags indicating differing fixture expectations or a style restriction. Test source, test values and sensitive paths are excluded. Review the selection before enabling this option. Source excerpts can contain private project information. The worker runs without tools in an empty temporary directory. There is no metered fallback. A mission reserves at most one call, with at most four disputed files, 24 sections, 96,000 prompt bytes and five minutes within the mission deadline. Reported usage counts toward the mission token limit. As with other workers, the token cap applies between calls.

Peyton compares three versions after applying the local repairs. It can group multiple disputed sections or a substantial single edit into one complete Python or Swift function body. The signature and surrounding declarations stay read-only. Each input body is limited to 8,192 bytes and its replacement to 12,288 bytes. Ambiguous, oversized or unsupported functions retain their narrower sections. Home shows which functions were included and the total number of replacements requested. Grouping sections does not resolve them.

Peyton checks common control lines in order and reparses the composed file to verify that the replacement fills exactly the intended body. These checks cannot establish behavioural equivalence. A linked helper can retain one version if displaced evidence paths move to the caller and the linked checks pass.

The model can decline or return one replacement for each requested body or section. Peyton reconstructs the candidate independently, preserving the deterministic edits and checking syntax, source identities and input hashes. Home links to a local JSON draft of the replacements. The draft stays outside project folders and is bound to the exact inputs. The source and response stay out of mission summaries.

Held copies participate in the static comparison by default. A complete, eligible group with integration enabled still needs the configured checks, observed test execution and a matching candidate fingerprint. A successful check only covers that snapshot. Peyton never applies a draft, accepts a ticket, resolves an owner decision or grants live access through this option. There is no automatic model retry on failure or interruption.

### Verify a held draft

Select the same held tickets in L4 and choose **Verify offline** under **Previous held draft**. Peyton verifies the saved proposal, selection, companion tests and recomposed fingerprint before running project code. It uses a fresh macOS sandbox copy for each check with restricted reads, scratch and build writes, no inherited credentials and network access denied. The enabled profile must include one `/usr/bin/python3 -B -m unittest` suite (optional `-v`) and may include up to three Python `--demo-smoke` checks. Other test commands block verification. Verification alone excludes build, browser, signing and desktop actions.

The default is verification only. With model repair also selected, a single failed assertion in a bound companion with one disputed function can trigger one correction. The request includes the previous function body and a failure category, with allowlisted element and style names for a matching HTML difference. Logs and expected values stay local. Other edits stay fixed. A correction must pass the static checks and the same offline tests with an unchanged positive test count before it can replace the draft. Home reports both results. No ticket resumes, no change is applied and no acceptance is inferred.

### Desktop review builds

Choose **Verify and build a desktop preview** to follow successful offline tests with a fresh build. The current macOS adapter supports one configured `/bin/bash build.sh` command, a tracked build script and targets in one `build/*.app` bundle. The app must support an offline `--smoke-test` and supply versioned checks and at least one PNG. A configured desktop interaction plan must also pass. Peyton denies network and Keychain access, verifies an ad hoc signature and checks that sources and bundle bytes stay unchanged. No installation or release signing takes place.

Home shows the checked snapshot, native check count, screenshots and a silent recording of the test app’s own windows when capture is available. App-reported checks and recorded windows do not certify every manual interaction. **Replay offline demo** rechecks the selected inputs and saved app before launching a temporary copy. It closes automatically. Changed inputs require a new check. The build remains local and separate from acceptance. Questions, recording reviews and live permissions stay with the owner.

### Remaining proposals

| Priority | Current support | Next increment | How to judge it |
| --- | --- | --- | --- |
| P3 · Outcomes | Outcome tracking measures ticket flow. Project goals, ticket acceptance and build evidence are available separately. | Map original goals to criteria and combined-build evidence. Report met, partial, missing and unverified goals. Propose follow-up work for uncovered goals with links to the gaps. | A finished board cannot conceal an unmet goal or a stale test. |

## L4 mission controls and evidence

**Stop** records the owner's choice before cancelling the mission's active work. A check interrupted during integration cannot publish a later success or failure. Other projects and separately started work retain their own controls. A workspace backup or restore keeps its exclusive lock.

**Continue the previous budget** keeps the original deadline, project and ticket limits, and worker restrictions. Select at most the original tickets. Waiting counts toward the deadline. Costs from omitted tickets and late usage reports still count. A new mission with that box cleared starts a fresh allowance. An L4 builder reserves room for independent review based on remaining capacity and recent reviews. Subscription counters arrive asynchronously, so the limit cannot guarantee an exact cutoff.

### Matching checks to acceptance

A project owner can add a field like this to a version 1 test profile with a named test command.

```json
{
  "acceptanceChecks": [
    { "criterion": "AC1. Show all visible list items", "checks": ["List regression"] }
  ]
}
```

Match the full trimmed acceptance line and use unique names of test commands in the same profile. Only passing tests with observed execution count for this mapping. For an eligible L4 ticket, complete host coverage and an independent approval of the tested edit can settle a following automated verification phase. Peyton compares the profile, ticket revision, source and target fingerprints again when reusing saved checks. A failed, stale or partial record keeps the remaining work visible. A previous observation from a different build cannot satisfy a new build requirement. Explicit confirmation and final acceptance remain with the owner.

### Host operations

A worker may include a structured `request` in a capability blocker. The allowed operations are `project_checks`, `native_smoke`, `signed_native` and `desktop_trace`. Each specifies a native build number as a string or `null`, named assertions, and `effects` set to `isolated_outputs`. Peyton selects the approved commands, working copy, credentials and signing authority. Requests cannot supply commands or paths. Older reports without a request retain the existing recovery path.

When a blocked worker left a verifiable edit, successful host checks can go directly to independent review after any required regression checks. A rejection supplies the next repair with the failed assertion, location and suggested correction. Changed files require fresh checks.

## Project recovery

Open New mission and choose Reconcile project while the queue is idle. Peyton checkpoints source and active copies, retries previously connected private sync unless paused, and rebuilds the managed stable branch in a disposable folder. This step uses no model or mailbox. It stops on divergent history or changing inputs. Existing working copies remain in place. New independent work on a recovered project can start from the verified stable branch before final acceptance. The original workspace still owns uncommitted changes.

Peyton runs the same local cases twice, adds a rotating variant and records missing observations separately. Related failures get a shared repair ticket. Earlier passing cases have to stay green. The ticket list retains original questions and manual stops. Reopening the report shows which technical holds have fresh evidence. Clearing one never spends a new budget or grants access.

To run a local repair, select the single ready repair ticket, enable offline recovery and choose a fresh time and token budget. The mission uses local-only subscription workers and skips authenticated checks. A regular authorised mission still needs its own signed-in observations. A passing local build alone does not demonstrate account behaviour or accept a ticket.

Existing workspaces need no migration. A numeric build/build-number counter activates project-wide reservations for new managed native builds. Skipped numbers are expected after failed attempts. Other profiles keep their version scheme and receive a separate candidate identifier.

### Resuming a partial repair

In New mission, select one ready recovery ticket and choose offline recovery. When a smaller set of failures is reproducible on the same Git copy, the worker receives the remaining assertions, the changed files and the number of cases to protect. The full suite still runs after each edit. A separate reviewer sees the cumulative Git diff, including interrupted edits. Missing or unstable evidence, a new regression or stalled progress holds the retry.

Incremental edits can use at most 60% of the smaller remaining ticket or mission balance. Peyton leaves at least 48,000 tokens each for useful repair and review turns. It factors in the upper quartile of the last ten successful project reviews while retaining a viable edit allowance. Higher ticket-specific review costs remain protected. Local tests consume no model tokens. Reported tokens include cached input, uncached input and output. Provider reporting can lag, so the local monitor also stops early based on recent usage. A fresh mission requires a new budget. Prior runs remain in history.

### Corrections after independent review

Peyton estimates uncached input and output per remaining case from up to eight recent subscription edits with source changes. It prefers the same ticket and falls back to the project. Cached input is estimated once per turn. The edit estimate includes a 25% margin and remains subject to the 60% ceiling. The mission report shows each allowance, actual usage and the input breakdown. Input without cache telemetry counts as other input.

When room remains after a useful edit and estimated review, Peyton holds at least 96,000 tokens for one correction and a second review. A correction can use that reserve while keeping room for its review. These are planning estimates. A budget can still run out before the review finishes.

Before a correction, Peyton replays local checks on the reviewed Git checkpoint. An unambiguous major or blocking finding can make an existing host check permanent when it fails consistently on both fixed samples and the rotating variant. The project keeps the case identifier and evidence references. A missing protected check blocks verification. Unmatched findings remain instructions for correction and independent review, without an automatic claim of coverage. No reviewer-supplied code runs as a test. Existing projects need no migration.

### Testing reviewed prerequisites together

When L4 integration is enabled, Peyton can test a reviewed ticket with up to 19 verified prerequisites before you accept them. Each prerequisite is a read-only input. The mission only edits selected tickets. Peyton checks review history and Git checkpoints, then applies each change to a disposable folder in dependency order. When two tickets edit the same file, the later edit must start with the exact contents and permissions left by the earlier one. Conflicting changes stay separate.

The candidate goes through the project checks and any required independent regression checks. Its build stays local. Neither ticket acceptance nor the stable Git branches change as a result of this check. On the project screen, use Show Build in Finder to locate a retained native app. Peyton checks the source and app again before revealing it. A pass here provides local evidence only.

To retest an existing verified recovery ticket, select it alone in New mission and enable offline recovery. This checks its reviewed prerequisite chain without a model turn or signed-in testing. Older workspaces need no migration. A missing Git checkpoint requires fresh verification.

### Running a single ticket with local checks

Select one ready ticket in New mission and choose Test one selected ticket locally. This option requires L4 integration, a separate working copy, local checks and a fresh budget. It also works for an ordinary follow-up to a reviewed ticket. The project keeps its signed-in testing preference. For this mission, Peyton withholds external worker permissions and skips authenticated account checks. Implementation and review still use the subscription. Existing private source sync is unchanged. Local results cannot satisfy live acceptance criteria. No migration is required.

### Reconciling an older working copy

When a local build runs out of budget without editing files, Peyton looks for a newer reviewed candidate. Start that ticket alone in New mission. If it is the only runnable ticket, a fresh L4 mission can also run this check automatically. Peyton reconstructs the exact common Git base, combines managed files in a temporary directory, runs the local profile and repeats independent checks. It holds ambiguous histories, unresolved conflicts, changed inputs and missing test coverage.

Passing checks save a separate Git branch ending in `-reconciled` and preserve the original ticket folder and stable branches. The evidence panel can reveal a retained native build. No previous signed-in check transfers to this copy. To include one independent subscription review, select local testing and the review option. The reviewer gets the ticket, checked diff and check results without tools. Its limit is the smaller of the remaining mission budget and 10 minutes or 200,000 reported tokens. Reopening the same result cannot spend another review. The ticket stays paused for any remaining corrections, live evidence and acceptance.

### Routing verification after review

Peyton distinguishes an implementation defect from a request for proof. The reviewer sees the applicable host checks, the tested build and whether an earlier signed operation used its permission. The evidence summary omits paths, credentials, grant identifiers, filenames and private content. A launcher check describes only the operation Peyton controls. A concern about another entry point remains open.

For isolated L4 work, the queue can reuse checks bound to the same edit or run a missing local check once before independent review. Reviews that still require live evidence pause without using a repair attempt. A separate code defect keeps the ordinary repair path available.

A reconciled build gets a local check of the reviewed Git inputs, retained app and applicable signing identity. For a review saved before this update, select the ticket in a local mission to perform that check once without a new model call. The ticket explains the missing evidence and who acts next. If the reviewed copy needs a signed build, an L4 mission can use existing owner approval for that project, folder, identity, entitlements and native target. Peyton rebuilds the exact Git checkpoint in a disposable folder, checks project test coverage, signs a separate copy and smoke-tests it offline. It verifies the signature, applicable connector fixtures and independent checks before offering the signed build alongside the original in Finder.

The same inputs get one attempt. A failed or interrupted attempt stays on hold. Changing the review, source, profile or signing approval invalidates the signed result. A previous live check cannot cover the new app. Preparation never spends a live permission, accesses an account, replaces a working copy or accepts a ticket.

### Testing a signed attachment connector

For an isolated L4 ticket with an approved connector, Peyton can test a retained signed candidate without another rebuild. It verifies the reviewed Git inputs, signature and bundle digest, replays the native smoke test on a disposable copy with networking blocked, then checks the retained app again. It validates one allowed request and eight changes to the outbound fields locally. No connector request is sent during this test.

The ticket distinguishes checks performed by Peyton from the signed app’s own smoke assertions. The app must report the matching version and build, the existing connector fixture, Save As where applicable, and each named refusal in `boundaryChecks` in `lib/connector-boundary.mjs` exactly once. These cover an untrusted caller, an unapproved destination, a repeated operation and a changed account before account access. These assertions are app-reported evidence, not independent proof against a malicious app. Missing evidence leaves the work with Peyton. An older demo pass, a signed-in check on another build and a successful sign-in do not substitute for these checks.

After a pass, **Review signed-in testing access** is available on the ticket. An explicit approval allows up to three distinct signed builds over 24 hours. Select the ticket alone in an online L4 mission. Only the newest already-read Inbox message starting with [Peyton test] qualifies. The app may save one attachment up to 25 MB per build in the displayed ticket destination and must preserve flags, labels and stars. Approval covers the account connected at first use. Revoke the permission from the ticket at any time. A local-only mission never uses this authority.

The scoped connector starts with `--peyton-connector --scoped-testing`. Its live hello must include a stable opaque per-account `accountBinding` of 64 lowercase hexadecimal characters. Never send an email address, credential or token. The host checks a permission-specific digest on reuse. The app must compare the echoed binding in the execute frame with its current account before reading anything. Legacy one-shot connectors keep their original protocol and allowances.

Peyton reserves a build before launching the connector and records the operation before sending it. A failed launch, interruption, account change or ambiguous result prevents automatic reuse. A new review or build requires fresh boundary evidence. The ticket stays open for review after a successful live receipt. No model budget, mailbox edits or ticket acceptance are granted.

### Recovering a launch that stopped before dispatch

When the app cannot establish the signed-in connection, first open the verified signed app normally and confirm that the intended account is connected. Older saved accounts can acquire their binding during ordinary startup. Revoke the previous testing permission on the ticket. If Peyton can prove that the last completed mission never sent the operation, choose **Review one fresh launch**. Approving it gives the same signed build one launch within ten minutes. Select that ticket alone in a signed-in L4 mission.

Peyton keeps the original launch record and requires a fresh account-bound exchange. It checks the original operation again before dispatch. A prior dispatch, stopped mission, missing evidence, output file, consumed operation marker or second launch blocks recovery. The signed-in receipt still requires a separate acceptance decision.

### Correcting missing app checks

An isolated L4 ticket is eligible when its approved signed candidate passed the attachment fixture and all host controls, but the app omitted one or more required refusal checks. A failed launch, stale copy, unavailable account, missing permission or interrupted check stays on hold.

Select the ticket alone with local testing and a subscription budget. The mission starts with one implementation turn and a separate read-only review. Repetitive exploration can yield once to a focused implementation worker within the same budget and 20-minute ceiling. It reserves review capacity before editing. A worker allowance stop and an actionable review can each qualify for the bounded recovery described below.

Peyton gives the worker a disposable checkout of the exact failed source. Only existing implementation and test files in the test profile can change. Peyton checks the changes, records a separate Git checkpoint, then rebuilds from that checkpoint without the worker’s generated files. The app must report all four checks and retain its existing test coverage. The independent reviewer sees the correction diff and offline criteria. Any missing criterion or major finding keeps the previous build current.

Only after approval of the correction does Peyton sign a separate build and repeat the sandboxed checks. The previous builds remain available. This process never runs a signed-in operation or accepts the ticket. Any required live observation still needs its own evidence.

### Resuming a verification edit

Peyton ranks functions in the configured project sources using the missing checks, review locations, previous source ranges and changed files. It supplies up to 12 KB of non-overlapping excerpts and locations. A redirected verification worker receives up to 32 KB of contiguous source excerpts covering related checks. The code comes from the current checkout. Saved commands are never executed. Only location metadata carries over to the next attempt.

During verification repair, Peyton saves eligible edits after file changes and checks again on interruption. These private Git checkpoints stay outside the branches used for synchronisation. A checkpoint is unfinished work and has no test or approval status.

When the implementation token monitor stops a turn, select that ticket alone in a new local L4 mission to continue once. Peyton checks the original project, ticket, signed build and saved Git references before dispatch. If no edit was saved, it uses the original source with the earlier read locations. It reruns the full checks and independent review against the combined changes. A changed checkpoint or unsafe edit stays on hold.

### Diagnosing a stalled verification repair

Before dispatch Peyton records the missing checks, nearby code locations and observed read patterns for the exact Git source and signed check. The diagnosis contains no file bodies or shell commands. Repeated reads in saved history route the next worker straight to implementation. During initial exploration, two repeated reads in at least three successful read commands can trigger one redirect after the provider reports usage. Both workers share the original clock and token limits. The second worker receives contiguous excerpts, and Peyton owns the clean test run.

A test-only change can be saved and restored from a private ref. It never counts as a completed implementation. The provider monitor initially releases 55% of the implementation allocation during exploration, 80% after a test-only checkpoint and the full allocation after an implementation change or direct routing. Peyton reserves the highest of the last three successful tool-free reviews of this ticket plus 30%, with a 48,000 minimum, a 200,000 ceiling and room for one edit. Without a sample it targets 100,000. The reviewer can use remaining capacity up to its own cap. Cached input is always counted.

For an older budget stop that discarded a partial copy after a repeated read loop, a fresh, explicitly selected mission may use the original verified source once. It cannot restore discarded bytes or repeat this migration. On a separately authorised scoped launch the app receives the canonical ticket workspace in PEYTON_TEST_ROOT. The caller must be authenticated independently before any launch input is trusted. Offline repair never launches a signed-in session.

### When the implementation allowance runs out

The worker stops first. Peyton waits for pending checkpoint writes, restores the exact private Git ref into a new directory and checks its contents against the pinned source. Only an implementation change with intact tests and enough remaining time and review budget can advance. The worker stays recorded as cancelled. The mission charges its reported usage and can spend the remaining allowance on one independent review after the local checks pass. The original signed candidate remains available until the new signed retest passes.

For a saved implementation from an earlier allowance stop, select the ticket alone with local testing and a fresh subscription budget of at least 48,000 tokens. This path can verify the draft once, including a draft from a resumed edit. It cannot dispatch an editor. Test-only drafts still need implementation. A manual stop, changed ref or failed check cannot trigger a verification retry. No account access or ticket acceptance is included.

### Correcting independent review findings

When the first local build passes and independent review requests specific changes in approved files, Peyton can address the blocking findings together once. It checks the ticket revision, review, Git references, source fingerprint and local results before dispatch. The editor starts from the rejected checkpoint in a separate directory. A new private draft and correction branch preserve the earlier work.

The original mission clock and token limits still apply. The editor needs at least 96,000 remaining tokens for implementation and review together. If the previous mission ended or allowed verification only, select the ticket alone with a fresh offline budget. A verification-only mission never launches an editor.

Peyton checks the edit against both the rejected checkpoint and the original source. It rebuilds and reruns the local checks. A fresh read-only reviewer receives the cumulative diff and previous blockers. A second rejection, unchanged implementation, unapproved file or missing evidence stops the correction. Signing and a local retest still require a passing review. Account access and ticket acceptance remain separate.

### Recovering a failed local check

During a selected offline L4 correction, Peyton can respond to a failed build, test or connector handshake. It retains the failing step, exit code, detected test names, source locations, counts and failure category where available. It keeps raw command output out of the follow-up worker context. The ticket shows the failure details when the correction is held.

The editor starts from the exact failed Git copy. For an older hold that recorded only a step name, Peyton first replays the saved implementation in a separate directory. A missing or changed checkpoint, a failure that does not reproduce, a manual stop or a timeout cannot start a repair. An isolated fixture correction may change just tests, provided the cumulative change includes the implementation and passes integrity and coverage checks. Peyton saves the ordered Git checkpoints and compares host results after each change.

Another local correction requires a later check with prior coverage preserved, completed compilation followed by failing tests, fewer compiler diagnostics or a smaller set of failing tests without new errors. Changed wording or line numbers alone do not qualify. A recurring failure, regression or inconclusive result stops recovery. A newly selected mission may start at a distinct compiler failure in a changed file saved by an older release. An interrupted or repeated failure stays on hold.

Local corrections can run before or after a single response to independent review. They share the original clock and tokens, with capacity reserved for a fresh independent review. A verification-only mission always stops before another edit. Insufficient budget leaves an eligible checkpoint available for a new selection.

### Offline connector compatibility

The service supplies the workspace through `PEYTON_TEST_ROOT` for one-shot and scoped launches. The app must authenticate the caller before trusting that input. Its working directory may be the retained bundle.

For new connector corrections, the sandboxed native smoke test receives `PEYTON_CONNECTOR_FIXTURES`, a JSON array containing a one-shot execute frame and a scoped execute frame with a synthetic account binding. The fixture workspace is distinct from the process working directory. Exercise the production decoder and permission checks with synthetic inputs. Include a `connectorCompatibility` array in the smoke report with the request ID, a passing result and the app’s fixture hello frame for each mode. The host checks both replies with its normal decoder and fresh request IDs. Only the scoped hello includes the binding. The same check applies to the signed smoke and retained copy. These fixtures never open an authenticated session or authorize ticket acceptance.

### Comparing local test environments

When one named assertion fails in a counted suite during an offline L4 correction, Peyton can replay the configured test command on two fresh checkouts of the same Git checkpoint. The first uses temporary output. The second uses a separate disposable directory under the user's home. Both keep network access blocked. The test receives a temporary home and scratch space in each output directory.

Peyton records the exception type or case when available, the observed path layout and the two outcomes. A passing comparison needs the same test count. A change in outcome points to an environmental difference. The original checks, independent review and signed retest still have to pass.

For a focused repair Peyton selects screened excerpts around the exception and relevant path handling, limits tool output and reserves review capacity. The worker has at most 220,000 reported tokens within the remaining mission budget. A safe edit goes back to the host at the next usage update. If an earlier editor exhausted its allowance without saving a change, select the ticket with a fresh budget. Peyton checks the archived Git parent and requires new diagnostic evidence before dispatching a focused editor. A user stop or unsafe draft cannot trigger this recovery.

### Reconciling signed evidence

When a signed check passes, L4 compares it with the current independent approval, Git checkpoint and local checks. A saved pass from an earlier mission can also appear in **New mission** as a local check. Select that ticket to reconcile it without launching the app, using account access or calling a model. A revoked permission still leaves the evidence of a completed operation. An incomplete attempt or a request for changes remains on hold.

Peyton keeps the old ticket folder in a private sibling directory and records its location in the local working copy receipt. The active ticket folder contains the reviewed Git files. Its comparison starts at the reviewed prerequisite, keeping private output and the prerequisite's changes out of the ticket diff. If the handoff fails, Peyton restores the previous folder, base and Git reference.

The ticket moves to **Review**. Dependent work can use the verified copy once its other prerequisites pass. The evidence panel distinguishes a cleared dependency from all prerequisites being met. Other permissions, review decisions and mission limits still apply. The owner accepts the reviewed prerequisites and ticket separately. Stable source stays unchanged until acceptance.

### Reusing earlier verification

A worker may reach its allowance after Peyton already checked the build and reviewed its changes. L4 can close the redundant automated verification phase when that worker left the reviewed Git checkpoint untouched. Peyton checks the Git diff, local source and output fingerprints, test results, current plan and independent review again. It preserves any historical recovery report with its original build references.

A project-wide mission respects a manual pause. To resume only the evidence check, open **New mission**, select **Resume for saved checks only** for that ticket alone and enable local testing. The queue entry closes only on success. No app launches, model calls, mailbox requests or ticket acceptance are part of this check.

The ticket can move to review and support dependent work while a final owner observation remains open. A reported comparison applies to the two builds originally identified by the owner. It cannot certify a newer build or prove which system dialogs appeared. The ticket links to the passing checks and independent review.

## Local implementation steps

For an offline L4 subscription build with a private ticket copy, a Git checkpoint and three to forty acceptance items, Peyton plans one small implementation and check per item. Each step stays inside the original ticket. A sequential numbered list can occupy one line. An exact owner mapping takes precedence. Risk probes, existing recovery groups and other specialised verification paths keep their own rules.

The worker starts with a short index of relevant declarations from configured source files. A previous investigation can guide selection when its project, ticket, revision, phase, requirements, folder and Git checkpoint still match. Peyton regenerates locations from the current source snapshot. It does not replay saved commands or include old output bodies. For a budget hold without edits, choose the ticket alone in **New mission** with local testing and a fresh budget. Manual pauses and edited drafts retain their separate recovery rules.

Outside the single-ticket step workflow, the initial guidance allows six short lookups, reduced to four when the estimated edit exceeds the available allowance or cached input dominated the previous attempt. The host tracks repeated whole reads and overlap between literal line ranges. During initial exploration, a repeated whole read, 120 repeated requested lines, 32 KB of output at the lookup limit, or twice the lookup limit can trigger a redirect at the next local usage report. Tool measurements can miss scripts, failed reads, dynamic paths and other indirect access. A requested range can extend beyond the end of a file.

Peyton can redirect once before an observed edit, with an unchanged source snapshot, an active mission and at least 48,000 implementation tokens left. For a single implementation step, the recovery worker receives the saved source context and has no shell access. The forecast separates cached input from new input and output. Both calls consume the original allowance, including all reported cached tokens. Review capacity stays reserved. Local checks and a separate review with evidence for every step still govern verification. The plan itself cannot satisfy an acceptance item or authorise live access.

### How Peyton advances a step

On a single-ticket mission with automatic local checks enabled, Peyton gives a fresh worker one acceptance item. The worker starts from the saved private Git checkpoint. Peyton removes generated module caches from new copies and archives known stale caches outside an existing ticket tree before its first offline edit. The original project stays untouched.

Repeated reads remain subject to limits after an edit. When a worker stops with a safe change, Peyton can save it and run local checks. A step needs a changed checkpoint, passing checks and either a changed test with an increase in observed tests or passing checks explicitly mapped to that item. Counts from previously verified steps must hold. The next worker receives the updated checkpoint. Changed requirements, missing evidence or a different checkout stop automatic continuation.

Each later item reserves 48,000 reported tokens. Independent review retains a separate reserve of up to 100,000. A step can use up to 40% of the implementation budget, subject to a 48,000 minimum and the remaining reserves. Redirects share the step allowance.

In a single-ticket offline L4 mission, one repairable compiler or test failure on a changed, locally checked Git checkpoint can unlock a correction of 32,000 to 96,000 tokens. Peyton can borrow up to half of each later reservation. It charges actual usage including cached input and leaves independent review funds untouched. Another correction requires evidence of progress. This includes fewer failures without a drop in observed tests, compilation succeeding and exposing a specific test failure, or a new named failure replacing a prior one in the same complete suite. A return to a cleared failure or missing evidence stops that recovery. No change of failure identity is a passing check.

On macOS, Peyton can replay a single assertion from a system Python unittest suite on two fresh sandboxed Git exports. It checks the source statement against the saved traceback. If a distinct later assertion fails in the same test, the earlier statement must still run successfully before a worker can spend up to 144,000 tokens on a correction. For a read after a write on the same object with one differing scalar argument, the second run tries the written value in memory. Otherwise it repeats the test. The run record shows line numbers and results. Neither run counts as verification. A failure at the identical statement and line after a confirmed diagnosis allows one different approach with at least 48,000 available tokens and a ceiling of 96,000. Repetition after that, cycles and ambiguous evidence stop recovery.

When the original ticket specifies startup behaviour, independent review of a stepped local build also checks the production caller, visible state and refresh ordering. The reviewer must cite a production source location. A missing or unresolved startup check returns the draft for correction. The citation check validates the file and line range. The reviewer assesses behaviour.

Normally a step can use up to three corrections sharing half the implementation budget, capped at 240,000 tokens. With a 500,000-token mission, the correction limit is 200,000 and the independent review reserve is 100,000. Corrections can use less when other work needs the remaining funds. A runtime exception inside a test prompts an investigation of the test against the contract. The worker can correct a faulty draft assertion while preserving coverage. The host checks changed tests against the previous draft for removed assertions and lost regressions. A source-only correction can use a regression test added earlier in the same step. Once checks pass, later steps can share the remaining implementation balance. The run record shows the allocation and borrowing.

### Confirmed production repairs

Peyton can run two controlled comparisons for system Python unittest suites on macOS. If only one application source changed after a passing step, it reruns the same test on the parent and the candidate. When one repeatedly reproduced assertion splits into several failures after a test-only edit, Peyton can isolate extra fields added by a single dictionary expansion in the test. It runs the fixture with and without those fields in separate sandboxed exports. Only the assertions that clear in the control share that diagnosis. Other failures remain visible. Missing, stale or ambiguous evidence stops this repair.

After confirmation, the worker gets a disposable export with shell access disabled. The host accepts a patch to one traced application file and checks that all managed tests and other files are unchanged. The regression file remains pinned in subsequent steps. Add new tests in a separate file. A successful experiment never substitutes for the unmodified suite or independent review.

The repair can use up to 60% of the original implementation budget in one attempt, limited by the actual remaining balance after reserving review and one full turn per later step. For a fresh 500,000-token mission with no later steps that is up to 240,000 tokens, with 100,000 protected for review. The higher limit applies only to this confirmed repair and preserves the three-correction limit. A completed read-only guidance run between a build and its linked check does not break the chain. Its usage still counts.

Read-only guidance triggered by L4 work runs within the remaining mission deadline and budget. It can use up to 48,000 tokens while preserving review funds. The report includes actual guidance usage even when diagnosis finishes after the queue stops. A manual stop or expiry prevents automatic diagnosis.

An explicit offline resume can pick up a step held for budget or exhausted check attempts with proven progress when the queue, plan, working copy, project settings and failure evidence still match. When the remaining budget cannot support the next worker, Peyton holds the draft. After the last step, an independent reviewer assesses the complete change against all acceptance items. Step counts describe local progress only.

### Reconciling conflicting checks

When a confirmed production fix exposes different failures, a single-ticket offline L4 mission can compare the current checkout with its Git parent. This comparison currently supports a specific, testable pattern in macOS system Python unittest suites. The earlier control must separate a residual equality from protected assertions. Two or more failing round trips must independently identify the same missing public record field. Peyton checks the original requirement, an existing literal assertion and the draft fixture. The supported projection is a single explicit list or tuple of field names. The supported fixture value is a short decimal string or integer. Ambiguous fields, sensitive names, unsupported expressions and changing coverage hold the draft.

Peyton first restores the missing field on a disposable copy and runs the configured test command. If the sole remaining failure is the isolated equality and the records differ only in that field, Peyton can extend the original expected records with the independently supported literal. The comparison and actual operand stay intact. The corrected test must still fail at the protected assertions on the earlier faulty code. Only a passing candidate with the full observed test count can be applied. The run records each strategy and re-pins the file. Normal build, project checks and independent review remain mandatory.

The comparison uses local time and no subscription model calls. The host checks cancellation and source identity before promotion and restores partial writes on a handled interruption. A new review of a changed checkpoint can fund a correction from remaining implementation funds. Peyton carries the blocking findings into that worker's assignment and guards against spending twice on the same review. Existing review retry limits, mission deadlines, owner stops and review reserves continue to apply.

### When a worker keeps reading

Before each eligible step, Peyton supplies relevant source and test excerpts from the private checkpoint. A changed test can be present in that checkpoint even if the project's own Git index omitted it. Only configured source paths and paths in the verified draft are eligible. Matching check failures supply test identifiers and file locations. Earlier shell output and commands are never replayed. The run record stores locations and content hashes for the excerpts.

The worker can look up one missing fact before editing. A whole file, a range over 80 lines, output over 6,000 bytes or a second tool call triggers a redirect at the next reported usage boundary. A completed file event must correspond to changed source on disk before normal exploration resumes. The host checks the original Git snapshot, project settings, queue and mission again before redirecting. A redirected worker gets the updated read locations, relevant source and the remaining allowance. It can submit a patch without repeating shell discovery. Peyton runs the configured checks itself.

A stop for repetitive reading is reported separately from a token stop. A changed checkpoint can proceed to local verification. An unchanged copy can receive one automatic patch attempt while at least 48,000 step tokens remain. If the attempt produces no change, the step stays open. No automatic retry resets the mission or review budget.

### Inherited failures during a local mission

If project tests pass but a required independent check repeatedly fails, Peyton looks for an independently reviewed fix in the same project. An active offline L4 mission on a single ticket can investigate automatically. The same option appears when resuming an eligible ticket held after repeated failed checks. Peyton replays the original samples on the Git snapshot from before the first implementation step. A failure introduced by the draft, a missing observation or disagreement between samples stops the update.

Peyton requires one reviewed copy that covers all failed cases. If several copies qualify, one must depend on every other matching fix. Peyton checks the Git heads, source fingerprints and review records, combines the copies in a temporary directory, then runs the project and independent checks there. Only compatible changes can proceed. For Python imports this includes simple additive top-level imports with unambiguous names.

A successful update creates a two-parent checkpoint on the isolated ticket branch. The previous working copy stays available for recovery, and acceptance requires the reviewed prerequisite. Peyton repeats normal verification on the installed draft before advancing the step. The original step must already have its own test coverage. The update runs once per failed checkpoint under the current time and token limits. The shared project, other tickets and account permissions stay unchanged.

### Checking several criteria on one build

After an isolated implementation step, Peyton checks the same build for evidence covering subsequent items in order. A mapped check must report executed tests. A native smoke criterion can match a named passing assertion. For a smoke criterion requiring a working mode and no cache or database file, Peyton also checks the sandbox output, including its temporary home, for filenames containing cache or common database suffixes at exit. Only a presence flag is recorded. This observation covers the sandbox output at exit. Transient writes, other locations and files with unrelated names remain outside that observation.

The first unsupported item goes to the next worker. Later builds must reproduce earlier grouped observations, and a held investigation with matching prior results goes through fresh checks before continuing. These observations count toward local progress. Independent review still needs separate evidence for each item, and owner acceptance stays separate.

### Worker capacity during offline missions

Peyton estimates a worker’s context from the prepared prompt and the reported cost of earlier interrupted attempts on the same step. A large context can draw additional capacity from later steps, within the current mission and ticket balances. A worker that reaches its predicted limit before editing can receive a single patch-only handoff on an unchanged, verified checkpoint. The host checks both Git and current files before the handoff. The combined allowance retains the independent review reserve and the original deadline. A changed checkpoint goes to verification. A correction still has its own cumulative limit.
