# Scoped autonomy

The owner authorized scoped autonomy work on 13 December 2026 and delegated
reviewed release merges and draft cleanup. Final product acceptance and new
external access remain owner decisions. Host experiments and ticket stacking
remain excluded. Lifting the feature freeze is not acceptance of unverified work.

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
