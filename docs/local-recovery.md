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
