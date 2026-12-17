# L4 local recovery

Open New mission and select **Investigate the highest-impact blocker only**. Peyton uses the local queue and ticket graph to choose the first eligible technical hold. A local pass leaves the queue paused. A normal L4 mission also investigates supported holds within the chosen scope. It can return a successful check to the ordinary queue when the plan still matches and no human observation is required. Workers, review, payment and acceptance keep their existing gates.

Peyton checks the current isolated copy against its latest passing verification. It can inspect existing signed evidence and validated recordings. The planner builds a list of prerequisite checks and chooses among available methods. It can switch methods when one is unavailable. A failed assertion stays failed. Unknown requirements without a registered check stay open. The next check is bounded by the mission deadline. A restart cannot replay an interrupted operation.

## Host authority

No host script is enabled by default. A host operator can register reviewed checks when starting the local service. The desktop form can request a missing capability but cannot grant itself access. Never start a second writer on the same workspace.

Use `node server.mjs --recovery-grant /absolute/path/to/permit.json SHA256` with an operator-owned private file outside projects and backups. Supply the digest of the exact reviewed permit independently. Embedders can pass the result of `localVerifiers(path, sha256)` as `recoveryGrants` to `createApp`. No project discovery, ticket text, HTTP body or environment variable can register a program.

**A permit authorises real host execution.** The temporary copy isolates file changes but does not sandbox a verifier. Review the script and every input it can execute, its access to host data and its external effects before issuing a permit. Never supply a permit from a worker. Prefer synthetic fixtures. Every method defaults to a single use. An operator can explicitly set `maxUses` on a tool to an integer from 1 to 8. This allows another mission to use the same reviewed check if a previous investigation only partly succeeded. Each method expires within 24 hours and remains pinned to the same ticket, build and input hashes. A new approval is required for changed code or a new candidate.

Peyton claims each use on disk before staging inputs. A failed, interrupted or unverified invocation locks any remaining uses of that method. Keep the claim and success files beside the permit. Removing the permit revokes further executions. Existing permits retain their original limits.

The JSON permit binds `projectId`, `ticketId`, `revision`, the blocked worker's `runId`, the canonical ticket-copy path `root`, `expiresAt` in ISO format, the verified `build` string, and the `source` and `targets` SHA-256 fingerprints of the passing check. The `files` object maps each relative input path to its SHA-256, including every configured source, target, tool script and dependency. Only these files are staged. For signing, include the approved `identitySha1`. No secret belongs in this file.

The `tools` array takes up to eight objects. Each has a short generic `method` identifier, a relative `script` ending in `.sh` and one `fact`. A successful script exits zero. Failed or malformed results remain on hold.

- `transition` receives the approved identity and a temporary output directory. Its `evidence.json` must include `passed`, `first` and `successor` objects with successive build strings and distinct 40-character lowercase hex cdhashes, plus `probes` keyed by control ID. The operator specifies `controls` as objects containing `id`, `op`, `exit` and `allowed` pairs of status label and OS status number. Each probe must contain `passed`, `exitCode` and `output` with `op`, `status` and `osstatus`. Require two successful probes and at least one denied control.
- `audit` takes no arguments. Its JSON stdout maps the exact names in `locations` to counts. Each location must contain at least one file and zero candidates, read errors, missing paths or skipped symlinks. Only counts are retained.
- `investigation` is an option for other technical holds. Specify the exact numeric or boolean `expected` observations. The script takes no arguments and returns a JSON object with `observations` on stdout. A pass flag alone cannot satisfy this check. Only the match count is retained.

Methods from successful plans influence ordering within the same workspace. They confer no access or historical proof. Logs, raw output, file contents and identity secrets stay out of the recovery report.

## Persistent native verification on macOS

An operator can register a reviewed, project-independent protocol with `node scripts/register-native-check.mjs <workspace-directory> <project-id> <ticket-id> <reviewed-json> <sha256>`. Keep the JSON outside source control. The desktop reads the private file in `~/Library/Application Support/Peyton/Native Checks` on each plan and during recovery. Remove that registration to revoke it. Registration refuses overwrites. No restart or new mission permission is needed for an unchanged registration.

Use version 1. Pin `contract` from `contractKey(project,ticket)`, the isolated `tree` from `compose`, and `source`, `targets`, `runId` and `build` from current passing verification. Review the pinned app's probe and build commands first. Set `appName`, bundle `identifier`, a named Python lifecycle test in `unit` and `edit` with a tracked source `file`, unique quoted diagnostic string `from` and unique compiled `marker`. The app must support noninteractive synthetic write and read through `--keychain-probe` with an explicit throwaway keychain and service, returning JSON with op, status and osstatus. A missing test, unexpected control result or unchanged executable holds verification.

The read-only scanner covers the ticket build folder, the app's Library/Logs folder and its preferences plist. Put only reviewed UI labels and synthetic fixtures in `audit.exceptions`, keyed by relative build path, filename or extension. Values are arrays of SHA-256 hashes of the lowercase credential field, a zero byte and the literal without quotes. Token patterns always count. No exceptions apply to logs or preferences. Missing locations, skipped links, unreadable files and findings prevent success.

By default the evidence goes to the pending phase. Only set `finishVerification` to true for explicitly delegated final verification with `reported` equal to the reviewed successful `observationKey(pair,ticket)`. Ordinary smoke tests still follow the project's phase policy. The signed test copies are removed. The retained owner pair stays available. This check uses no account session and never acts on a system permission dialog.

## Signed-in Inbox comparison on macOS

After the registered Mail check reaches review, open **Signed-in Gmail check** on the ticket. **Allow one pair and test Gmail** authorizes two temporary instrumented builds at the current project path. The permission covers this pair only and is never added to worker permissions. An older folder permission, a smoke pass or an owner observation cannot start a live check. The same request cannot be replayed after its receipt has been reserved.

Peyton stages the pinned source twice, instruments the app entry point with the bundled Inbox adapter and compiles a diagnostic change into the second build. It runs local tests, checks signatures and performs an offline handshake before either app accesses its account. The app disables and checks Keychain interaction before calling its own account store. An interaction-required result means macOS refused silent access. It does not show or dismiss a system dialog. The test uses the saved Gmail connection, selects the Inbox read-only, loads and refreshes headers, then fetches read-only previews for up to six recent entries. It renders two distinct HTML messages using the app’s sanitized document and isolated WebKit at 360 and 900 pixels. It checks visible text, overflow, basic accessible names and blocked active elements, then fetches the first preview again and compares it before disconnecting. No remote images, link clicks, read-flag changes or screenshots are needed. A temporary keyed comparison checks that both builds used the same account. Only build evidence and fixed outcome codes persist.

These are new test builds. Earlier bundles, owner observations, project files and final acceptance are unchanged. This verifies the signed-in preview path. It cannot certify visual fidelity, VoiceOver behavior, a physical click, or another ticket’s unregistered build. If login fails or an interrupted run leaves a pending result, inspect that outcome before initiating another comparison.

### Automatic Inbox testing in L4

On the project board, choose **Allow automatic read-only checks in L4**. This optional setting is local to the project. It covers read-only Inbox and message preview checks by the signed app for registered review copies. Older header-only permissions expire on upgrade. It grants no permissions to workers. The one-pair ticket action is still available for manual checks. Moving the folder or changing the approved signer, profile or adapter invalidates the setting.

Regular L4 missions check eligible tickets in their scope before dispatch and as they reach review. A new authorization starts with a fresh pair. An identical passing automatic result under the same authorization is reusable for 24 hours after source and target checks. Older results, individual trials and repair-only missions never grant live access. A failed or interrupted live result stays held for inspection. **Turn off automatic checks** revokes permission and cancels an active comparison. Revocation does not discard evidence, remove earlier manual observations or stop unrelated project work.

### Verifying a stopped edit

A local subscription L4 builder reserves 40% of the remaining allowance, up to 100,000 tokens, for review. The local monitor estimates the next usage batch from growth in the current turn. Counters can arrive late. When the worker yields, Peyton verifies its changed Git checkpoint before dispatching more implementation. The checkpoint must still match the active ticket branch and copy. A reviewer sees the full diff and current checks. An interrupted or rejected review grants no verification stamp.

### Testing each new Mail build

A private runtime registration associates a project path and signer with reviewed runtime SHA-256 digests. Generate each digest with runtimeFiles from lib/inbox-runtime.mjs after reviewing the runtime files. Use the local native registration command with the special key inbox-runtime, a private JSON file containing version 1, projectId, path, signer and runtimes, and its SHA-256. Enable automatic read-only checks again after upgrading. The setting binds the registration and adapter to the permission.

Each passing native build in a regular mission gets its own signed diagnostic copy. This covers ticket checks and final integration candidates. Offline trials, diagnostic subsets and held drafts remain offline. Test-only edits or new build numbers can reuse a registered runtime. If executable inputs change to an unknown digest, the check holds before account access. No earlier content pass is reused for a new build. The check reports rendering and basic navigation, without certifying the original executable, physical UI clicks or visual fidelity.
