# Proposal: owner-approved host experiments

Status: **proposal, not built.** Nothing here is implemented. It needs the owner's approval before any code is written.

## Problem

Some acceptance criteria can only be shown on the owner's own Mac, with real signed builds, outside the check sandbox. The case that found this gap (a Keychain ticket in the macOS mail client test project, learning L43) needed two Apple Development signed builds and a probe that runs build A, stores an item, then runs build B and confirms it can or cannot read it. Peyton today can:

- run checks and the native smoke test inside `sandbox-exec` (`lib/verification.mjs`, `sandboxPolicy`), which denies `~/Library/Keychains`, gives a throwaway `HOME` and denies network;
- sign **one** approved `.app` bundle after the checks pass (`lib/code-signing.mjs`, `docs/design/post-check-signing.md`), and re-run the native smoke test against that one signed copy.

So the ticket had no path to evidence. The worker saw that and stopped before writing any probe code, which left the ticket with nothing to show even for the parts it could have built.

Two separate fixes follow: (A) a narrow, owner-approved way to run such a probe and keep its output as evidence, and (B) workers build everything they can before declaring a capability blocker. B is a prompt change and is useful on its own; A is the security-sensitive part.

## A. Host experiment step

### In one paragraph

A host experiment is a script in the project, named by the owner, that Peyton runs after the checks and signing have passed, against the signed copies Peyton itself produced. The owner approves the exact script content (pinned by SHA-256), what it may reach, and which tickets it applies to. It runs under its own sandbox profile that is looser than the check sandbox only in the ways the owner approved (by default: the login keychain through the Security framework). It is not run in the project folder, cannot read the project folder, has no network, and is never started by a worker. Its exit code, a small structured result file and its logs are kept on the verification run as Peyton-observed evidence.

### Where it sits in a verification run

1. Checks (sandboxed, unchanged).
2. Code signing: extended from one bundle to **up to three approved bundles**, each signed with the same approved identity, each copied, hashed, signed and verified exactly as today. The probe in L43 needs two differently identified builds (for example the app and a second "probe" target with another bundle id or access group).
3. Native smoke test (sandboxed, unchanged).
4. **Host experiment** (new): runs only if 1 to 3 passed on this exact build and the script still matches its approved hash.

If any earlier step fails, the experiment does not run. The experiment's result is a check like the others: pass, fail, or "needs owner review" when its approval lapsed.

### Approval model

- **Per project and per script.** The approval stores the project id, the project folder (`realpath`), the script's project-relative path, its SHA-256, its size, an owner-written one-line purpose, the allowed reach (see below), the signed bundles it may use, a time limit (at most 300 seconds) and the tickets it applies to (one ticket by default, as `testProfile.ticketIds` does).
- **Exact content.** The approval card shows the whole script, not a summary. If the script changes by one byte, the approval lapses and the next run stops with "review the changed experiment", showing a diff against the approved version. Re-approval is one click after reading the diff.
- **Self-contained scripts only.** The script is copied into a fresh experiment folder and run from there; the project folder is not readable (below), so it cannot source other project files whose content was not approved. Allowed interpreters are fixed: `/bin/zsh`, `/bin/bash`, `/usr/bin/python3`, `/usr/bin/swift` (script mode). No `npm`, `make`, `xcodebuild` or package downloads.
- **What the script runs.** It gets the signed copies as `PEYTON_SIGNED_1..3` (paths in the experiment folder) and an output folder as `PEYTON_EXPERIMENT_OUTPUT`. These are the only project-built binaries it can reach: Peyton built, hashed and signed them after the checks passed, and their cdhashes are recorded. It cannot run binaries straight from the project folder.
- **No new permissions without the owner.** Workers may only *propose* an experiment (below). Peyton never auto-approves one, at any autonomy level, including L3 autopilot. Autopilot treats an unapproved or lapsed experiment as an owner wait (`job.waitingOn`) and moves on to other tickets.
- **Execution authority.** Like signing, L2/L3 and folder grants, an experiment approval is dropped when a backup is restored, and it applies only to the project folder it was approved for.
- **Revocable.** Edit project → Checks lists approved experiments with Revoke. Revoking applies from the next run.

### What stays sandboxed

The experiment runs under a dedicated `sandbox-exec` profile built from the check profile, not unsandboxed:

| | Checks / native smoke | Host experiment |
| --- | --- | --- |
| Network | denied | denied |
| Project folder | read/write | **not readable** |
| Peyton data folder, `.env`, private home paths | denied | denied |
| `HOME` | throwaway | throwaway |
| Experiment folder (script copy, signed copies, output) | n/a | read/write |
| Login keychain via the Security framework | denied | **allowed only if approved** ("keychain" reach) |
| Signing identity / private key export | n/a | never: the script does not sign; Peyton already did |
| Environment | credentials stripped (`withoutCredentials`) | same, plus `PATH=/usr/bin:/bin` only |

Reach in v1 is one optional flag: **keychain**. Other reaches (loopback network, Accessibility, Apple Events, a named folder) are out of scope and would each need a separate proposal. Running fully unsandboxed is not offered by default; see the decision below.

To verify on the Mac before building: whether `SecItem*` calls from a signed binary work under a profile that still denies `file-read*` of `~/Library/Keychains` (the data protection keychain is served by `secd` over XPC; the file-based login keychain may be read in-process). The "keychain" reach will open exactly what that test shows is needed, and the design doc will be updated with the result.

### Keychain hygiene

The approval card warns that the experiment can create and read items in the owner's login keychain under the signed builds' access groups. Experiments are expected to use items whose label or service starts with `peyton-experiment-` and delete them at the end. Peyton records the script's own report of what it created and deleted, but cannot verify it without reading the keychain itself, which it does not do. A test keychain (`security create-keychain`) is not used in v1 because data protection keychain items and access groups do not go through a custom file keychain.

### Evidence recorded

On the verification run, next to the signing record:

- script path, SHA-256, approval id and approval time;
- each signed copy used: bundle path, bundle tree SHA-256 before signing, cdhash, identity name and SHA-1;
- the exact argv, the environment variable names (not values), the sandbox profile text, start time, duration, exit code;
- stdout and stderr, last 40 KB each, through the same secret redaction as check logs;
- `experiment-result.json` written by the script into `PEYTON_EXPERIMENT_OUTPUT`, validated against a schema: `{ passed: boolean, observations: [{ name, expected, actual, passed }], cleanup: string }`, at most 64 KB;
- other files the script writes there, up to 5 MB total, kept as run artifacts.

The experiment passes only when the exit code is 0 **and** the result file says `passed: true` with every observation passing. The claim check and the independent reviewer see this as evidence Peyton ran itself, not as a worker report. A worker cannot write the result: it runs after the worker's turn, in a folder the worker never sees.

### How a worker proposes an experiment

A worker that needs host evidence writes the script in the project (for example `scripts/host-experiments/keychain-access-group.sh`) and returns `needs_input` with a new `experimentRequest`: script path, purpose, which signed bundles it needs, the reach it needs, and what a pass shows. Peyton turns that into an approval card with the full script, the reach and the bundles. That request is a proposal, the same way `permissionRequest` is today.

### Non-goals

- No Developer ID, notarization, upload or anything that publishes a build.
- No unsandboxed `xcodebuild`, `npm` or other build tools; building stays in the sandboxed checks.
- No experiment on Linux or Windows; the step is macOS-only, like signing.
- Not a general "run this outside the sandbox" escape hatch. Each new reach is its own proposal.

## B. Build everything before declaring a capability blocker

Change to the Build skill (`skills/peyton-build`) and the `capability_unavailable` blocker text in `lib/workers.mjs`:

- Before reporting a capability blocker, the worker builds every part that does not need the missing capability: the feature itself, a probe or test mode in the app, the host experiment script and its expected result, and any audit (for example a list of every credential read and write site).
- The blocker must list what was built and what single step is missing (`prepared: [...]`, `missing: "..."`). Peyton rejects a `capability_unavailable` blocker with an empty `prepared` list once per phase and asks the worker to continue.

This is a prompt change, so it goes through the live benchmark gate (no pass^3 drop, 0 false completions, tokens within about +15% of the current baseline) before merging.

## Decisions for the owner

1. **Sandbox level.** Recommended: the dedicated profile above (keychain reach only, network and project folder still denied). Alternative: fully unsandboxed, as first suggested in L43; simpler and certain to work for any probe, but it gives worker-built code the owner's full user rights for up to five minutes per run.
2. **Number of signed bundles.** Recommended: up to three per project, same identity.
3. **Order of work.** Recommended: B first (prompt only, benchmark-gated), then A in two PRs (multi-bundle signing; experiment step and approval card), with the keychain sandbox test on the Mac before the second.
