# Peyton

[REQUIREMENTS.md](REQUIREMENTS.md) is the product baseline. This guide covers operating detail; where the two disagree, the requirements win and this guide should be corrected.

A local, single-user project board for Work and Personal. Tickets keep requirements, acceptance criteria, ordered phases, clarifications, decisions, and worker outputs together.

## Build from a goal

On **Home**, choose **Build from goal**, describe what the product should do, then choose **Start build**. Include any behaviour that must stay unchanged. Peyton creates a new local project, plans tickets, builds each on verified prerequisites and routes failures back for repair. You can follow the plan or stop the work on Home. Ticket acceptance is unnecessary.

Use an idle, unpaused Space with an available subscription coding worker and independent review enabled. The default limits are twelve hours and 30 million reported tokens including planning. **Build options** lets you change them before starting, up to 24 hours and 90 million tokens for the entire goal. A model turn may exceed the remaining token allowance before reporting usage. Execution stops if evidence, access or budget is insufficient.

Peyton plans up to 64 tickets. Peyton adjusts the number of workers as tickets become ready and resources change. Up to sixteen independent tickets can run at once. Each ticket starts as soon as its prerequisites pass checks and review and a worker is available. Peyton combines all branches into one checked delivery. Peyton merges separate edits to the same file and gives overlapping text edits to the integration worker for repair. Unsafe or ambiguous changes can still hold a build. Each ticket runs its tests in a fresh copy of the files that can ship. A drop in the passing test count triggers repair. A goal can include up to 5,000 tracked files and 64 MiB of tracked content. Keep changes small enough for a reviewer to read in full. Generated caches and installed dependencies stay outside the delivery.

On older plans Peyton can assign two programmers to one ticket. For example, one can implement a pricing module and its tests while the other builds the checkout. The programmers share the budget. The second programmer returns up to three new files with a combined limit of 32,000 UTF-8 bytes. Peyton checks and reviews the integrated product. Existing files, tightly coupled work, repairs, risk probes and small remaining budgets can keep a ticket on one programmer. Related tickets still run in order.

You can leave **Product** on automatic or choose an option before starting. Python goals use the Mac’s Python 3 and standard-library unittest. Static web apps use Node tests plus Chrome at desktop and mobile widths. Other products default to Node tests. For example, try “Build an offline web app for managing a reading list, with saved progress, a filter and a mobile layout.” Feedback keeps the original build’s test profile. The local toolchain must already be available. Automatic selection always stays local. Account provisioning, dependency downloads and payment are outside this workflow.

For a **public full-stack demo**, start a new Personal goal, choose the public Spacefast option under **Product**, enter your team slug and choose **Build and publish publicly**. You need a signed-in Spacefast CLI and Gitleaks on the Mac. Use fictional, non-sensitive data. Anyone can open the site. Peyton scans up to 512 KiB of supported web assets and creates a new site after local checks. The public link appears after activation and live checks. A failed check can leave a public site. Check Spacefast for its status and manage public access there. Stopping the local app leaves the public site online. Feedback creates a local build and never republishes.

The demo API stores a separate JSON document for each browser. Keep each save within 24 KiB. A private browser key grants access to the data. Clearing it loses access. The public database has room for 256 workspaces, including checks. Each expires seven days after its last write. Expired records are cleared on new workspace creation. Local checks and the local app use temporary memory. Stopping the local app clears that data.

For a longer-lived project choose **Hosted web app · public files and private SQL data** in a new Personal goal and enter a Spacefast team slug. The interface and assets are public. Keep credentials and personal information out of source files. Stored data belongs to one owner and has no automatic expiry. Choose **Open hosted app** in Peyton to sign in on this Mac. Your browser session lasts up to 30 days. Keep the original Mac workspace and a protected full backup. A portable project export excludes the owner credential.

A hosted workspace accepts a JSON document up to 24 KiB per save. It keeps the three previous revisions. The owner can read an earlier state with `GET /api/state?revision=N` and restore it through a new save against the current revision. Keep separate backups for longer retention.

For growing lists, Peyton can use SQL collections alongside that document. Each hosted workspace can hold 1,024 records across collections, with an 8 KiB request limit per record. Archived items can be restored and still count toward capacity. The three-revision history applies only to the document. For independent backups, include an export feature in your goal.

**Manage members** lets you invite up to 16 people. Choose Viewer for read access or Editor for shared changes. Copy the invitation link to the intended recipient privately. Peyton sends nothing. Anyone with the link can redeem it once within ten minutes. The resulting session works in that browser for up to 30 days. Both roles can read the entire current workspace including archived records. Revoking a slot ends further access and cancels an unused link. Revoke and reinvite to change permissions or renew access. An application must handle read-only access in its interface. The server always enforces the role.

New hosted releases include health checks. While this workspace is open, Peyton checks each site roughly every five minutes and alerts you after three consecutive failures and on recovery. Checks are staggered and may be delayed during publication or maintenance. An alert can indicate a local connection or account problem. It does not by itself trigger rollback. If the current app cannot pass checks after three failures, an explicit rollback uses the last verified revision and record count as minimums. Peyton still verifies the active site and checks the restored version.

Earlier hosted releases keep their existing behavior. Publish a hosted feedback update to add member access and the records service. Ask for the app to use collections or adapt to viewers if needed. The upgrade keeps existing state in place. Rolling back to an earlier app can hide newer records and member controls. Stored records and grants remain, so existing unexpired access can resume when the newer version returns.

**Give feedback** starts a local build by default. Choose **Update the existing hosted app** to replace the current release at the same address. Peyton checks the site, writes a separate test record and confirms the owner data revision has not gone backwards. It attempts automatic rollback if a known replacement fails those checks. Use **Roll back to previous version** or **Restore next version** to switch between verified versions. Saved data stays in place. Keep data formats compatible. An interrupted or unconfirmed publish may already be live, so inspect the existing site before trying again.

After a restart, Peyton rechecks the saved plan, working copies and budget before continuing between tickets. The clock keeps running. It will hold work if it cannot establish where an interrupted edit, review or final export stopped. A manual stop stays stopped.

For web goals Peyton includes browser dimensions, step counts, page overflow and column heading measurements from sampled assertions in its review evidence. A journey only covers the states it visits.

After a new static web build passes final checks, choose **Open app** on Home. Peyton hosts the app automatically on this Mac while Peyton is open. The local URL stays the same on restart. **Stop local app** takes the site offline. **Start local app** brings it back or starts an older verified delivery. If another program uses that address, Peyton retries automatically and keeps the original port. If you see a warning, use Home to confirm the site is online before visiting.

A locally hosted app opens in your browser and can save records there. Other local programs can request the static assets. Keep private information out of source files. Feedback builds use a new address, so use the product’s data export before moving records. This does not publish an internet site.

For a delivered static web app, choose **Preview app** to try the checked build in a temporary offline Chrome session. It closes after ten minutes. Preview data disappears on close and downloads are disabled. Use sample data here.

When **Delivered** appears, choose **Show in Finder** and open README.md for launch instructions. The files are in the Build folder under ~/Peyton Builds. **Give feedback** starts a separate build using the delivered files. Keep those files unchanged to preserve their verification record. Back up this folder separately from Peyton's workspace.

### Recover a private app or its saves

On the project board or in **Your deliveries**, expand **Restore a previous version** to see the date of the previous app and its saves. Save any edits first. Restoring closes the app and keeps the newer version and saves for undo until the next update.

If Peyton switches back automatically after a failed update, the saved data stays as it was. Use **Restore saved data** to bring back the earlier saves on the working app. This option stays available while a repair is pending.

After a successful repair, **Recover saves from before the failed update** lets you restore the older saves while keeping the repaired app. The separate **Restore a previous version** option brings back both the previous app and its saves. Each choice shows a date. Restoring the extra copy exchanges it with your current saves so you can undo the change.

Peyton keeps one extra copy on this Mac. Later updates and repairs leave that copy in place. To free the slot, open **Delete extra copy**, check its date and confirm. This removes that recovery option permanently. Your current app, current saves and ordinary restore option stay available. You can see when each action happened in **Project history**. Portable site exports leave these recovery copies out.

## Start

Requirements for running from source: Node.js 24.11 or newer (Node 26 LTS is what CI runs and the Mac app bundles). Run `npm ci --ignore-scripts` once to install the lightweight Playwright driver. Browser tests reuse installed Google Chrome; no browser binary download is needed. The packaged Mac app already includes its runtime and driver.

```sh
cd /path/to/peyton
npm start
```

Open http://127.0.0.1:4310. Stop with Ctrl+C. `npm run dev` restarts the server after server changes; reload the browser after UI changes. Avoid restarting during a run.

1. Create a Work or Personal project. Add its goals, conventions, and constraints to the project brief.
2. Optionally set an existing absolute local folder for Codex to inspect or edit.
3. Use **Scope with Peyton** to propose draft tickets. Review/edit them before importing into Inbox. Alternatively create tickets yourself, without an AI call.
4. Open a ticket, fill its requirements and acceptance criteria, and save it.
5. Start its next phase. Each run has an explicit worker, optional model override, and Codex effort setting. Read-only is the default. Execution inherits the project’s saved folder-access setting; a per-run override is available.
6. Answer questions in the ticket, then explicitly run the same phase again. Answers, decisions, and recent outputs are included in the new run.
   While a phase is running, **Live progress** at the top of its ticket or run shows the worker, elapsed time, last update, reported actions and steps, and the phase timeline. Codex commands appear when they start and update when they finish. After a minute of silence, Peyton reports no recent activity without claiming the worker is stuck. DeepSeek currently reports request/response activity only. A lost connection to Peyton is shown separately. Progress is saved locally and survives closing or reloading the page; Cancel run is beside the activity panel.
7. When all phases finish, open **Review deliverables**, inspect the outputs, and accept them or request changes.

You can complete a phase manually with evidence. No model is needed for board operations, saving records, or manual completion.

## Codex / ChatGPT subscription

Install the official Codex CLI if it is not already available, then authenticate:

```sh
codex login
codex login status
```

Choose ChatGPT sign-in. Peyton only starts Codex when `codex login status` reports ChatGPT authentication. It invokes `codex exec --json --output-schema ...`, passes prompts on stdin, and records the final structured JSON and selected activity events. It removes credential-like variables (API keys, tokens, passwords, and GitHub, AWS, SSH and Git settings) from the child environment, ignores custom user model/provider configuration, and forces the ChatGPT/OpenAI route. There is no API-key fallback. Subscription usage limits still apply.

This first adapter uses bounded noninteractive CLI runs, **not** App Server sessions. Clarifications pause a run and are answered on the ticket before a fresh run receives the updated context. Interactive mid-run approvals and native session resume are not implemented. Approved Resume assessments continue through the local task queue using a fresh worker with saved context. If an operation needs permission unavailable to the CLI run, the worker should return a question or fail. Never bypass the sandbox to resolve that.

The Codex binary and authentication remain managed by Codex. Project instruction files may still influence its behavior. Use trusted project folders. Peyton does not fetch existing ChatGPT conversations, project files, or chat memory.

### Provider availability and choosing another model

When Codex reports a capacity or connection error, its run record shows the exact message in a visible status panel. During an active attempt you can:

- **Keep waiting:** leave the existing attempt running within its original 15-minute limit. Codex may reconnect internally. This does not start another attempt or extend the deadline.
- **Cancel run:** stop this attempt and preserve its record.
- **Stop & change model:** stop the old attempt and open a review screen. Choose a model and supported reasoning effort, then explicitly select **Start new attempt**. Previously allowed edits are unchecked again. The old attempt remains linked in history through `retryOf`.

Stopped attempts that reported provider errors also offer **Choose another model**. Model choices come from the catalog shipped with the installed Codex CLI, read through its App Server `model/list` metadata endpoint using your existing login. Peyton isolates this catalog from custom local-provider catalogs so it matches the ChatGPT execution route. Reading the catalog starts no thread or model inference, and the catalog is cached for five minutes. Catalog membership does not guarantee current capacity. Peyton does not automatically switch providers or start an API fallback.

The model retry checks that the original ticket revision and phase are still current. If the requirements or phase changed, open and review the ticket before starting its next run normally.

## Optional DeepSeek

```sh
cp .env.example .env
```

Prefer **Connections → Set up DeepSeek** for the step-by-step walkthrough:

1. Sign in to DeepSeek Platform and obtain an API key.
2. Enter it in Peyton’s local password field, choose a default model, and save.
3. Optionally select **Check key** to authenticate against DeepSeek’s account-balance endpoint. It sends no ticket context and requests no model inference. This verifies the key and reported credit availability, not model availability.
4. Finish setup and explicitly select DeepSeek for a text-only task.

Keys entered through the walkthrough are saved in `data/connections.private.json` with owner-only permissions (0600), not OS keychain integration. Saved keys are never returned by the settings API and are excluded from backups. Saving a connection takes effect without restarting. The local form necessarily handles the key you enter; no analytics or third-party scripts are loaded. Do not put keys in tickets or chat.

The `.env` method remains supported: set `DEEPSEEK_API_KEY` and restart. Walkthrough settings take precedence, and disabling the connection in Peyton overrides an environment-provided key. Codex has its own sign-in walkthrough. Claude and direct OpenAI APIs have setup notes with official links; their execution adapters are not implemented.

`DEEPSEEK_MODEL` defaults to `deepseek-flash`, with a per-run model override available. The adapter uses JSON output, a 6,000 output-token ceiling, and thinking disabled. The Codex effort selector does not apply to DeepSeek. Requests are paid API calls and include the selected project brief and ticket context.

DeepSeek is **text-only** here: it has no repository, filesystem, command, or web tools. Use it for scoping and supplied-context drafting. Use Codex for repository inspection, implementation, and real code verification. No API call occurs merely because a key is configured.

## Inbox capture

Use **Capture idea** in the top bar to save a thought to Work or Personal. Only the idea is required; the project can be decided later. This saves a local Inbox record without calling a model, including in manual-only workspaces.

Open **Inbox**, choose **Turn into ticket**, and select a project in the same workspace. The idea becomes the ticket requirements, the worker stays unassigned, and the original capture links to its ticket. Acceptance criteria can be added afterward. Conversion is atomic and cannot create duplicate tickets. Captures and their conversion links are included in full backups; older backups without captures remain restorable.

## Deliverable review

Open a ticket and choose **Review deliverables**, or use that action from **Needs me** when a ticket reaches Review. The review shows acceptance criteria, phase evidence, structured worker text, saved files/diffs, and previous human decisions. Text outputs can be downloaded even for older runs.

- **Accept deliverables** requires all phases complete, status Review, no active run, and the same ticket revision/update timestamp that you inspected. It records acceptance and moves the ticket to Done.
- **Request changes & restart Build** saves required feedback, reopens Build and all later phases, and queues the saved assignments in the same transaction. An optional phase selector supports targeted rework; projects without Build default to their first completed phase. No extra assessment or Start click is required. New queue entries continue through assigned phases; an existing queue retains its mode and access restrictions. Global pause, manual phases, prerequisites, provider permissions and fresh paid-call approval still gate execution. Earlier outputs and review history remain intact. Final deliverables still require acceptance.
- File snapshots are captured for new Codex runs that explicitly allow project edits. A bounded before-run Git baseline supports per-file unified diffs, including pre-existing dirty edits as the true starting point. For non-Git projects only files reported by the worker can be snapshotted, with an explicit limitation notice when before-run contents are unavailable.
- Captured output is immutable with respect to later project-file edits. Review endpoints serve saved bytes by run/artifact ID and verify their checksum; they never accept arbitrary filesystem paths. Text and code are shown as escaped text, images can be previewed, and other formats are downloadable. HTML/SVG are never executed as a preview. Snapshot access rejects symlink escapes, outside-project files, and common sensitive configuration/key paths.
- Each file is limited to 4 MiB; captured artifacts total at most 6 MiB / 40 entries per run. Git baselines are limited to 16 MiB / 2,000 files. Larger files, missing baselines, and capture errors produce review limitations instead of fabricated diffs. Old runs are not retrospectively scanned. These snapshots are for reviewing agent changes, not a complete project backup.
- Saved review files/diffs and decision history are included in full backups. External project files are not changed by restore, acceptance, or a request for changes. Rejecting work does not undo its file edits.

## Work and Personal provider permissions

Open **Connections → Providers allowed by workspace**. Select Codex and/or DeepSeek separately for Work and Personal, then save. Providers still need a working connection. Uncheck both for manual-only work; tickets can be captured without an assigned worker and phases completed manually.

New and upgraded workspaces initially allow both currently supported providers, preserving existing behavior. Provider choices in ticket assignment, scoping, and execution reflect the selected workspace. Existing assignments/history are retained when a provider is disabled, but the backend rejects runs and retries through that provider. There is no automatic provider fallback. A permission change is rechecked immediately before dispatch, and changing permissions requires any active run to finish or be cancelled first.

Permissions are stored locally in SQLite separately from workspace records. Portable workspace backups do not replace these permissions; restore keeps the current Mac’s rules, even if an old backup contains assignments to a now-blocked provider. On a new Mac, review these rules before starting AI work. A full stopped-machine copy of the database includes them.

## Data, boundaries, and recovery

- The HTTP server binds to `127.0.0.1` only and rejects requests whose Host is not `127.0.0.1` or `localhost`, so a Tailscale or LAN address cannot reach it directly. Use an SSH tunnel (`ssh -L 4310:127.0.0.1:4310 your-mac`) if you need it from another device. It has no multi-user authentication or remote hosting support. Requests have host/origin checks, a CSRF token for writes, bounded request bodies, and a restrictive Content Security Policy.
- SQLite records live in `data/peyton.sqlite` (WAL enabled). Run schemas and final JSON outputs live in `data/runs/<run-id>/`. Text-only Codex projects use `data/scratch/<project-id>/` as their working folder. All `data/` is gitignored.
- **Work and Personal are organizational boundaries, not independent security environments.** They share a database and process. Only the chosen project's context is assembled into a worker prompt, but Codex is not restricted from reading every other file on your Mac merely by a workspace label. The Codex sandbox controls execution; a Git worktree alone would not provide read isolation.
- Outputs and questions render as escaped plain text, not executable HTML or Markdown. Review files are served only from Peyton's saved snapshots, by run and artifact ID (see Deliverable review); arbitrary local paths are never served.
- One run can be active globally. Work starts automatically only in these cases: the queue continuing an approved plan through its phases, a read-only Peyton assessment after you save an answer or decision (using permitted Codex), and one app-owned recovery check for a Peyton-owned blocker. There is no app-level retry of failures, provider fallback, model escalation, or paid call without fresh approval. Codex CLI may perform its own connection retries; reported provider errors appear in the run. A run times out after 15 minutes unless the project sets its own run time limit (5 to 240 minutes) in Project context. DeepSeek output tokens are bounded, but this is not a monetary budget system. Token usage is recorded if supplied; exact cost and subscription allowance are not calculated.
- Cancellation terminates the worker process group (or aborts the API request). Cancellation does not undo actions or guarantee that a provider will not bill work already performed.
- Closing the tab does not stop a run while the Node server is alive. Stopping the server or sleeping the Mac interrupts progress. Incomplete runs are marked interrupted on startup and are never automatically retried. Inspect file changes before retrying.
- A server lock prevents two Peyton servers from sharing the same data folder. Normal shutdown cancels its workers. Force-killing the server can leave a detached Codex worker running; inspect and stop any orphaned worker before retrying interrupted work. This prototype does not provide crash-proof process supervision.
- Editing requirements, acceptance criteria, or phases resets phase progress and increments the ticket revision. Previous runs keep their original context snapshots. Editing specifications while a ticket is running is blocked.
- Open **Backups → Create backup**, then download the resulting `.peyton-backup.json` to an external drive or your backup service. Local copies alone do not protect against losing this Mac. Backups are plain JSON, not encrypted. Optional iCloud backup copies and daily backups are available under iCloud while Peyton is running.
- Full backups include both workspaces, projects, Inbox captures, tickets, decisions, questions/answers, phases, review history, run history, the saved `schema.json`/`result.json` files, and review artifact snapshots inside `data/runs`. Connection credentials, workspace provider permissions, Codex authentication, previews, scratch folders, and external project/repository files are excluded. Back up your repositories separately. The legacy `/api/export` endpoint remains a records-only archive and is not accepted as a full backup.
- To restore, choose **Backups → Restore a backup**, upload a full backup (256 MiB maximum), review its date/counts, and explicitly confirm replacement of Work and Personal. Restore turns off each restored project's folder write access, automated test profile and project permissions, because a backup file shows its contents are intact but not who wrote it. An Update lists what was turned off; approve each again in Edit project if you still want it. Checksums, record relationships, and artifact paths are validated first. An automatic recovery backup of the current workspace is saved before replacement. Old run-artifact directories are also retained locally beside that recovery backup. Credentials and workspace provider permissions remain untouched; reconnect vendors and review permissions separately on a new Mac. Restored unfinished runs are marked interrupted and never automatically launched.
- Backup and restore operations require idle workers and serialize other workspace writes. SQLite record replacement is transactional; normal restore failures roll back records and artifact moves. A power loss between filesystem and database operations can still require restoring the latest pre-restore recovery backup after restart. Keep the downloaded backup until you have checked the restored workspace.
- For a complete machine-level backup including secrets and files outside the portable backup, stop Peyton and securely copy the entire `data/` folder and any `.env`, plus your external project folders. Do not share that machine-level copy as a portable workspace backup.

## Learning and safer AI work

Ticket forms and scoping drafts offer **Check a risky assumption first**. For uncertain capabilities, name the assumption and a small probe that could disprove it. The worker must report a successful probe before completing an editing phase; unavailable capabilities remain technical blockers. This adds no permission or allowance. Started tickets need **Revise this ticket** to change the assumption. Run history distinguishes the worker's conclusion from Peyton's recorded command evidence.

Peyton flags new focused tests, skipped/deleted tests and removed assertions in run history. New focused tests stop the run. A test command that explicitly reports zero tests also fails, even when it exits successfully. Unknown counts are labelled unknown. For bug fixes, a saved project test profile can optionally include `"regression": { "argv": ["node", "--test", "test/example.test.js"], "timeoutSeconds": 60 }`. Peyton compares delivered tests on two disposable implementation copies during post-build checks and reports **proven** or **unproven** red-on-base evidence. It does not reset your files, and a missing proof is a warning rather than a blanket requirement for every change.

Under **Spending controls → Is Peyton getting better?**, repeated patterns from separate tickets produce up to three proposed regression checks. Expand a proposal to review its sources and exact draft requirements/criteria, then create an unassigned Inbox draft or dismiss it. Creating a draft starts nothing. History distinguishes drafts from accepted regression work; proposed checks never silently rewrite prompts or select models. Proposal decisions are local Mac settings; draft tickets and their source receipts are included in workspace backups.

The same view shows measured tool-output sizes and frequently read whole files for new worker runs. These are bounded observations, not token counts or a complete record of every read. Use them to identify focused references or modules worth splitting. Older runs have no measurements.

Project autopilot may continue independent tickets after a confirmed local test/integrity failure in a separate ticket copy. The failed ticket and its dependants still wait. Shared, unknown, infrastructure/security failures and cancellation still stop the project; pauses and spending limits retain their normal effect.

## Validation

```sh
npm run check
npm test
```

The tests use temporary SQLite databases and injected test workers. They make **no AI calls**. They exercise phase progression, human acceptance, persistence, clarification/answer handoff, editable draft imports, duplicate/concurrent start prevention, cancellation, invalid outputs, origin/CSRF/host guards, project context selection, restart recovery, local credential handling, metadata-only connection checks, backup integrity, round-trip restore, recovery copies, and failed-restore rollback.

UI verification and any actual provider smoke tests are separate from these deterministic tests.

## Not yet implemented

See **Explicit limitations and deferred scope** in [REQUIREMENTS.md](REQUIREMENTS.md). In short: Codex App Server sessions with in-ticket approvals, isolated coding worktrees, Keychain-backed secrets, Claude and direct OpenAI adapters, and remote synchronization are not implemented. Context7 is the only documentation connector.

## Ticket dependencies and phase assignments

Open a ticket and choose **Edit plan** under **Dependencies & assignments**. Choose prerequisite tickets from the same project. Prerequisites must be accepted (Done), rather than merely in Review, before AI execution, manual completion, or acceptance is permitted. Cycles, missing tickets, and cross-project links are rejected. The board and Needs me show waiting work. Reopening an upstream ticket blocks future work again; it does not automatically erase completed downstream work or start a run. Prerequisites cannot be changed while a dependent run is active.

Each phase can inherit the ticket default, use Codex or DeepSeek, or be assigned to **You · manual**. Save an optional model ID and Codex reasoning effort per phase. These prefill the next run; explicit per-run overrides apply to that attempt only. Work/Personal provider permissions apply to assignment and execution. Manual phases cannot dispatch AI. File-edit permission is a separate choice for each direct run or queue entry. Model IDs must be available to the selected provider; availability is checked when the run starts. Queued continuation uses the saved assignments; no new vendor adapters are introduced.

Requirements changes reset phase progress while keeping assignments. Replacing phase names resets progress and assignments; review **Edit plan** afterward. Completed phase assignments are locked until that work is reopened.

## Shared project context and decisions

Select a project, choose **Edit project**, and expand **Goals, constraints & reference notes**. The brief, goals, constraints, and reference notes are passed to both scoping and ticket workers. URLs are context, not automatically fetched attachments. Keep context suitable for every provider permitted in that workspace.

Record project-wide decisions with an optional rationale. Use **Replaces** to supersede a current decision; the original stays visible as history. Only current decisions guide future worker prompts. Existing ticket decisions remain local to their ticket. Each run retains an immutable snapshot of the project, ticket, and accepted prerequisite evidence used for that run. Saving context or decisions never executes work.

Full backups preserve dependency links, phase assignments, shared context, and project decision history. Older backups without these fields still restore.

## iCloud Inbox and backup copies

Open **iCloud** in the sidebar. The default dedicated folder is `iCloud Drive/Peyton` on this Mac. Enable Inbox import and/or backup copies, then save. Peyton creates **Inbox**, **Processed**, and **Backups**. The chosen folder must stay inside this Mac's iCloud Drive; symlinks are rejected. The SQLite database, connection credentials, provider permissions, and machine-specific iCloud settings stay local.

The importer checks at startup and roughly every 30 seconds while Peyton is running and idle. It reads stable, downloaded `.txt` and versioned `.json` files from Inbox, creates Work/Personal new-project ideas, then moves the source files to Processed. Import never starts AI, creates executable commands, or converts captures to tickets. Invalid, oversized, incomplete, or conflicting files stay in Inbox with an error shown in iCloud settings. A failed archive move can be retried without duplicating the capture. The first run may defer a newly saved file for two seconds to let writing finish. Files stored only in iCloud need time to download; in Finder, use **Keep Downloaded** on the Peyton folder where available.

Text format (UTF-8, max 64 KiB; idea text max 8,000 characters):

```text
PEYTON-INBOX 1
workspace: Personal
project:

Your idea goes here, including quotes or multiple lines.
```

Workspace must be Work or Personal (case-insensitive). The optional `project:` header suggests a name for a new project; it never routes an idea to an existing project. In Inbox, choose **Create project** to review its name and scope. Choose a permitted, connected planning worker and **Create project & draft plan**. This creates a new project, keeps the original idea linked, and starts read-only planning. Codex uses the ChatGPT allowance; DeepSeek requires the existing estimated-cost approval. Peyton produces a project map and draft tickets for review, with requirements, acceptance criteria, phases, assumptions, and ordering. Edit the drafts before importing them; ticket execution is never automatic. The project board links back to planning progress and review. If planning cannot start, the project stays saved and the scoping form lets you retry without duplicating it. Pending older iCloud captures are upgraded to project ideas; captures already converted to tickets stay unchanged. Identical no-ID payloads import once even if copied or renamed. To deliberately capture identical ideas separately, add an `id: <UUID>` header, or supply an ID in JSON. Reusing an ID with different content is an error. Import receipts are included in backups and survive restore. Processed files are not automatically reimported after a restore.

Equivalent JSON:

```json
{"format":"peyton-inbox","version":1,"workspace":"personal","project":"","text":"Your idea"}
```

Optional JSON field: `id`, a UUID. The importer accepts ideas only; any task execution remains an explicit action inside Peyton.

When backup copying is enabled, every completed local backup (including recovery backups before restore) is copied as a dated, standalone `.peyton-backup.json` file to Backups. An automatic backup is due after 24 hours without a successful copy and is created when Peyton is running and idle. There is no separate OS background service. Failed automatic attempts retry no more often than every 15 minutes. A failed cloud copy does not invalidate the local backup. Use **Back up to iCloud now** to retry immediately. Copies are never automatically deleted; manage space as needed. Backups contain both Work and Personal and are plain JSON. Restore through **Backups → Restore a backup**, selecting the iCloud copy and reviewing the preview.

**Saved to iCloud Drive** means the local copy was written, not that Apple has finished uploading it. Check Finder's iCloud Status for upload and storage problems. iCloud sync can propagate deletions; dated copies help, but another independent backup provides additional recovery options.

### Set up Send to Peyton on iPhone

The full walkthrough is also available in **iCloud → iPhone Shortcut walkthrough**.

1. Confirm Files → iCloud Drive → Peyton → Inbox is visible on the iPhone, using the same Apple Account as this Mac.
2. In Shortcuts, create a shortcut named **Send to Peyton**.
3. Add **Ask for Input**, type Text, prompt “What's the idea?”. The keyboard microphone can dictate the idea.
4. Add **List** with Work and Personal. Add **Choose from List**, using that List, prompt “Workspace”, multiple selection off.
5. Add **Text**, using the text template above. Insert the **Chosen Item** variable after `workspace:` and the **Provided Input** variable from Ask for Input below the blank line. Leave `project:` empty to name the new project later. Insert real variable tokens, not the words in brackets.
6. Add **Current Date**, then **Format Date**, custom format `yyyyMMdd-HHmmss-SSS`.
7. Add **Set Name**. Explicitly select the earlier Text as its input, and set its filename to `Peyton-[Formatted Date].txt`, inserting Formatted Date as a variable token.
8. Add **Save File** using the renamed Text, choose iCloud Drive → Peyton → Inbox, turn Ask Where to Save off, and leave overwrite off.
9. Optionally add **Show Notification**: “Saved to Peyton's iCloud queue”. This indicates a saved file, not confirmed import.
10. Run it with a small Personal test idea. In Peyton choose **iCloud → Check Inbox now**, then **Personal → Inbox** after allowing time for sync. Test a new idea on the second run to confirm separate files are created.

For an optional new project name, add another Ask for Input action and insert its result after `project:`. You can later add the shortcut to the Home Screen or Share Sheet through Shortcuts. No Tailscale endpoint, email connection, or AI API call is involved.

Apple references: [Shortcuts file actions](https://support.apple.com/en-asia/guide/shortcuts/apdaf74d75a5/ios), [iCloud Drive downloads](https://support.apple.com/en-gb/guide/mac-help/-mchl1a02d711/mac), [checking upload status](https://support.apple.com/en-gb/guide/mac-help/mchlc994344b/mac).

## Delete and restore items

Ideas have **Delete idea** in Inbox, tickets have **Delete ticket**, projects have **Delete project** in Edit project, and run dialogs have **Delete run record**. Each opens a confirmation showing the affected item counts. **Move to Trash** hides records from normal views; **Trash → Restore** restores the original records and IDs. There is no permanent purge or automatic expiry in this build. Trash remains in local storage and full backups, so this is reversible cleanup rather than secure erasure or disk-space reclamation.

Deleting a project groups its active tickets, associated ideas, and run history. Deleting a ticket groups its linked active ideas and runs. An idea can be deleted independently of an already-created ticket. Deleting a run record hides its output from history without changing completed phases, questions, or review decisions. Saved run files stay available for restoration. Project/repository files, iCloud Inbox/Processed files, and existing backup files are never deleted by these controls.

Finish or cancel active work before deletion or restoration. Tickets that depend on the work must have their dependency links removed first; project-wide deletion handles dependencies inside that project together. A stale deletion preview is rejected if its affected work changes. Restore a separately deleted parent project or prerequisite ticket before its children. Deleted iCloud ideas retain their import receipt, so replayed source files do not recreate them. Trash survives full backup restoration; restoring an older backup without Trash restores that older workspace state.

The iCloud importer checks on startup and roughly every **30 seconds** while Peyton is running and idle. Apple’s sync/download delay is separate. **iCloud → Check Inbox now** requests a manual check. It waits during AI runs or backup/restore operations, and a newly written source file may be deferred for about two seconds to let writing finish.

### Task queue, spending and Updates

Open a ticket → **Add to task queue**. Choose the next phase only, or continue through saved phase assignments. The queue dispatches one phase at a time across Work and Personal. It skips tickets waiting for accepted prerequisites so other ready work can proceed. It pauses a ticket for unanswered questions, manual phases, failures, cancellation, changed requirements/project context, disallowed providers, and each paid DeepSeek phase. Final human review is never automatic. Use Queue to pause dispatch globally, pause after the current phase, remove a ticket, or explicitly resume using its current plan. File-edit permission applies only to the queued Codex phases of that entry; no provider fallback is used.

Queues continue while the server is alive, including with the browser closed. Restarting Peyton and restoring backups pause every unfinished queue entry and clear pending paid approvals. They never replay work automatically. Deleting a queued ticket/project removes its queue entry; restoring it does not restart work.

Set a ticket’s **estimated API budget** from **Queue & spending → Set API budget**. Budgets start at USD 0. Under **Spending controls**, confirm current model prices in USD per million tokens, using the highest applicable cache-miss input and output prices; confirmations expire after 30 days. Before a DeepSeek call, Peyton estimates a conservative input allowance from the request’s UTF-8 bytes plus formatting headroom and up to 6,000 output tokens. The available budget must cover that reservation and you must approve the current request. A changed request, price, or budget invalidates approval. Scoping calls have their own per-call budget. Codex consumes the ChatGPT subscription allowance rather than paid API budget.

Usage and estimated cost are saved per run and aggregated per ticket, including attempts in Trash. Reported usage replaces a reservation using the confirmed rate snapshot. Missing usage keeps the full reservation; failures and cancellations never silently refund it. Unpriced older runs are flagged separately. These are local dispatch controls and estimates, **not an enforceable provider billing cap**. Actual prices, tokenization and billing are controlled by the vendor; confirm costs in its dashboard. Backups retain ticket budgets, run usage/cost snapshots, queue history and Updates, but local price confirmations remain on this Mac and restored queue approvals are revoked.

**Updates** persistently records finished phases, deliverables awaiting review, questions, stopped runs, and queue approval/pause reasons. Read receipts persist in the workspace. Optional **Enable desktop alerts** requests browser permission only when clicked. Alerts use generic workspace text, not ticket contents. Desktop delivery requires a supported secure browser context and an open Peyton tab on `127.0.0.1` or `localhost`. Closed-browser push, SMS and email are not configured. Missed events remain in Updates when you return.

### Working inside a project

Select a project in the sidebar or board filter. New captures, new tickets, and Scope with Peyton inherit that project, with its name shown instead of a project selector. Captures open that project’s Inbox; converting a project capture keeps its ticket in the same project. Project selection is remembered per workspace on this browser. Use **All projects** to leave that context and see incoming iCloud project ideas.

### Ticket baselines and decision reviews

Live Progress, Queue & Spending, Questions & Decisions, and Run History & Deliverables can be collapsed independently. Their summaries retain status and attention indicators; expansion preferences are remembered in this browser.

A ticket’s first execution (including an attempted run that later fails) freezes its title, requirements, acceptance criteria, phases, priority, default worker and dependency/assignment plan. Manual phase completion also establishes a baseline. Existing executed tickets acquire a baseline from their earliest saved execution context on startup. Direct edits are rejected by the server, including after backup restore. Operational controls such as cancellation, budgets and final deliverable review remain available.

Use **Propose a change** in the ticket to record a decision. Saving an answer, correcting an answer, or saving/replacing a ticket decision records history and queues a read-only Peyton assessment. The assessment waits for active work to finish; it never completes a phase or executes work. Automatic assessments use permitted Codex with low effort and the ChatGPT allowance. Without that provider, the assessment waits for you to choose a permitted, connected provider. Paid DeepSeek assessments use the existing price, ticket budget, estimate and explicit approval controls. Failures and interrupted assessments require explicit retry; there is no silent paid fallback.

Peyton can recommend acknowledging a clarification, unblocking a phase, reopening affected work, creating a complete revised ticket, drafting linked follow-up tickets, asking more questions, or moving completed work to final review. Approve or dismiss the assessment in Questions & Decisions. Approved revisions retain the original baseline and prior evidence, increment the revision, and reset phase progress. Follow-up tickets are created in the same project in Inbox. **Approving Resume now queues the ticket to continue automatically.** The approval and queue handoff are saved atomically. An existing queue entry retains its mode and access restriction; a directly run ticket gets a new continue-through-phases entry inheriting the project folder grant. Paid approvals are cleared and must be renewed. Global queue pause, Space permissions, dependencies, new questions, manual phases and spending controls remain in force. A worker that paused for an answer resumes its assigned phase with the saved answer, without repeating automatic local checks first. Other recommendations still do not start execution. No assessment accepts final deliverables. Pending assessments block further execution, manual phase completion and final acceptance until resolved. Restarted/restored queue entries still require explicit resumption; historical applied assessments are not replayed on upgrade.

Newer answers or decisions supersede older pending assessments. Changes to project context, ticket scope or evidence invalidate approval and require a fresh assessment. Baselines, change logs, superseded decisions and assessment records are included in backups. This applies to newly saved inputs; historical answers and decisions are not retroactively sent to AI on upgrade.

### Navigation and ticket layout

Choose Work or Personal from the Space dropdown. Its five recent projects appear directly beneath it; **All projects** opens the complete project directory. Recent project visits are remembered in this browser, with newly updated projects filling unused slots. Workspace navigation always opens a Space-wide view. Project links and project Inbox controls enter and retain that project’s scope. Settings & tools holds less frequent views; iCloud and backups are explicitly shared between Spaces.

Tickets lead with the title, status and next action, followed by readable requirements and acceptance criteria. Locked tickets show plain text instead of a disabled form. Editable drafts have an **Edit ticket details** disclosure. Questions, pending assessments and new outputs are highlighted; older answers, decisions, raw run history, baseline records and advanced controls stay behind disclosures. Properties are compact alongside the ticket on desktop and expandable on small screens. Live updates highlight relevant headings without reopening collapsed sections or replacing typed answers and decisions. **Show new updates** refreshes the ticket while retaining textarea drafts.

### Release and build identification

Peyton uses `MAJOR.MINOR.PATCH` for releases, with `package.json` as the version source of truth:

- **PATCH** for bug fixes: `0.2.0` → `0.2.1`.
- **MINOR** for new features or meaningful capabilities: `0.2.1` → `0.3.0` (PATCH resets to zero).
- **Before 1.0:** breaking changes increment MINOR and include migration or compatibility notes. **From 1.0 onward:** breaking changes increment MAJOR and reset MINOR and PATCH.
- A release containing several changes gets one version bump based on its most significant change. Documentation-only changes and unchanged restarts do not require a version bump.

The build counter is independent of the release version, continues across releases, and never resets. For example, `v0.1.0 · Build 3` becomes `v0.2.0 · Build 4` when the version change is built. Build 4 does not imply patch version `.4`. Update the package version intentionally for a release, run checks, then generate the build metadata using the script below; never edit generated manifests manually.

The package version identifies a semantic release. A separate monotonically increasing build number identifies each shipped source update. Run `npm run build:update` after final changes and checks; `npm start` performs the same check automatically. Unchanged restarts retain the build number. The sidebar displays the version and build; its tooltip and `GET /api/build` expose build time and the SHA-256 source fingerprint. `build-info.json` records the current build and `build-history.json` records earlier ones. Runtime source, public assets, release scripts and package metadata are fingerprinted; private workspace data and credentials are excluded. Historical updates before this numbering was introduced are not assigned invented build numbers.

### Shared project knowledge

Every new scoping, execution and decision-review request now retrieves relevant context from other active tickets in the same project and Space, even without dependency links. This includes current user answers, current non-superseded ticket decisions, and outputs from accepted tickets at their current revision. Pending decision assessments are labelled as proposals. Ticket-specific statements retain their source scope; explicit current project decisions define project-wide rules. Accepted output means accepted work, not independent verification of external claims.

Retrieval is local and deterministic, with no extra model call to maintain summaries. Related topics, explicit dependencies and user-provided facts are prioritised. Duplicated output topics prefer later phases. The added shared-context JSON is capped at 10,000 UTF-8 bytes and 14 selected items; full raw run logs are excluded. Codex receives a private source file reference and can selectively read fuller records when needed. DeepSeek receives only the bounded inline context. Run snapshots preserve the exact selected context and source documents. Corrections, supersession, reopening, newer revisions and Trash affect subsequent retrieval, and changed shared context invalidates stale decision approvals. Reused answers stop propagating if their original sources are no longer current.

In a ticket, **More controls → Shared project context** shows the selected records and source ticket IDs. **Check shared project context** queues an assessment of existing questions. Peyton can propose source-linked answers for already-established information; approval records those answers with provenance. It leaves genuinely new questions unanswered and does not close tickets or change the locked requirements. Only approval of a Resume recommendation queues execution. Existing historic questions are not silently overwritten during an upgrade.

### Per-phase model recommendations

Open a ticket’s **Phases & run settings → Review model recommendations**. Peyton uses local rules (no model call) to recommend each pending phase’s provider, model and supported effort, with reasons and warnings. **Use for next run** only fills the existing run controls; adjust them freely and explicitly Run. In **Edit plan**, **Use in plan fields** fills an assignment which is only persisted by Save plan. Baseline and completed-phase locks remain unchanged; explicit manual assignments are respected.

The first policy prefers connected, Space-permitted Codex with the current account-default model (or an existing assigned model still in the catalog). It uses low effort for bounded classification/summary work, medium normally, and high for sensitive work or repeated failures, rounding upward to supported efforts. It deliberately does not infer a model’s quality or price from its name. If the catalog is unavailable, no Codex model/effort is guessed. Eligible text-only work can be recommended to configured DeepSeek; tool-dependent and high-risk work cannot. DeepSeek thinking remains disabled and effort does not apply.

Recommendations never start work, change Space permissions, grant edits, retry, or authorize spending. DeepSeek still requires current prices, budget, a fresh quote and explicit paid approval. Recommendations reviewed through the next-run button are reassessed at dispatch; the run records the current policy, recommendation, and whether the actual selection matches or is a manual override. This is an explainable starting policy, not a learned ranking or a guarantee of minimum total tokens. No historical outcomes are sent to another provider for routing.

### Assignments in project draft review

**Review plan & tickets** automatically prepares a model and effort recommendation for every phase alongside each draft ticket. It reuses the local phase policy, current Space permissions, connected workers and the available Codex model catalog; no additional AI call is made. Expand **Why this assignment?** for the rationale and limitations. Override the worker, model or supported Codex effort directly in the draft; choose **You · manual** when appropriate. If no suitable worker is available, the phase stays manual for review. DeepSeek uses its configured model and thinking remains disabled.

Editing a draft’s title, requirements, acceptance criteria or phases requires **Refresh recommendations & reset assignments** before import. Refresh preserves draft text but replaces assignment overrides. The server also rejects a stale review if project context, Space permissions, connection availability or the model catalog changed. Reviewed assignments are validated together and imported atomically as phase assignments on Inbox tickets. Imported tickets retain your overrides; no work starts, no edit permission is granted, and no budget or paid approval is created. Existing unimported scope runs can use this review without rerunning the planning model. Older API imports without assignments remain compatible.

## Native Mac app

Run **Peyton.app** from `dist/` or copy it to Applications. This local build is packaged for the Mac architecture used to build it (currently Apple Silicon). The app includes the server, interface and a checksum-verified official Node runtime; no Terminal session, browser window, Homebrew runtime or npm install is needed for everyday use. Codex still uses your separately installed Codex CLI and its existing sign-in; DeepSeek still uses your saved connection. Third-party account pages open in your default browser. Native notifications can be enabled from the Peyton menu; saved Updates remain available regardless.

**Existing history stays at `/path/to/peyton/data`, outside the application bundle.** The app opens that same database and run-artifact directory; no history is migrated, reset or copied into the distributable. Retain this data folder and your existing project folders. Copying/replacing the `.app` does not replace history. Saved provider keys and iCloud settings remain in their current local files/database, and are not shipped in the app or ZIP. Browser-only preferences (such as the last selected Space) are separate from WebKit preferences; project and ticket history is shared.

The initial workspace location is recorded in the bundle's `desktop-defaults.json`. An optional override is read from `~/Library/Application Support/Peyton/desktop.json` (`dataDirectory`, optional `environmentFile`, optional `port`). **File → Choose Existing Workspace** records an override after verifying that the selected folder contains `peyton.sqlite`; reopening the app applies it. It does not move or merge data. If a configured database is missing, Peyton reports an error instead of silently creating a new empty workspace.

The service binds to loopback only, normally port 4310. Its identity must match the configured workspace and release. A same-workspace, same-release service already running can be reused; the app never kills an unrelated or older service. Stop the old terminal service after its work finishes before the first desktop launch. The existing database lock prevents two services writing the same workspace. A browser on this Mac can use the same local service while the app runs.

Closing the window keeps the app and service running for queue work, notifications and iCloud imports. Click its Dock icon to reopen. **Quit Peyton** stops a service that the app started, and asks for confirmation if work or maintenance is active or cannot be checked. An externally started service is left running. No background login item is installed; reopen Peyton after restarting your Mac. Logs are owner-only at `~/Library/Application Support/Peyton/service.log`. The app supports native backup/restore file selection and Save dialogs for downloads; existing files are not silently overwritten. **File → Back Up Now** uses the existing full-backup flow, including configured iCloud backup behavior. Backups exclude API credentials as before; preserve the workspace folder to retain those settings.

To rebuild after final source changes and checks:

```sh
npm run desktop:package
```

This compiles the native AppKit/WebKit shell, bundles [official Node binaries](https://nodejs.org/dist/), verifies their published SHA-256 checksum and lack of non-system dylib dependencies, records runtime provenance/licensing, and locally signs the app. It outputs `dist/Peyton.app` plus a versioned ZIP. `CFBundleShortVersionString` uses the package release version; `CFBundleVersion` uses the independent build number. Desktop Swift source lives under `scripts/desktop/` so it participates in the source fingerprint. A prior local `.app` build is retained as `dist/Peyton-previous.app`; generated packages and cached downloads are excluded from source control. The local signature is ad hoc, not Developer ID notarization; this package is for local use, not a publicly notarized installer. [Apple WebKit](https://developer.apple.com/documentation/webkit/wkwebview) supplies the embedded web view.

Native integration verification uses `Peyton.app/Contents/MacOS/Peyton --smoke-test` with explicit `PEYTON_SMOKE_DATA_DIR`, `PEYTON_SMOKE_SUPPORT_DIR` and `PEYTON_SMOKE_PORT` pointing to an isolated fixture containing the ticket `Preserved native smoke ticket`. The self-test starts the bundled service, loads WebKit, verifies the fixture ticket rendered, saves a local `smoke.png`, and stops the test service. It never uses the production workspace or starts an AI task.

### Revise a started ticket

If a ticket that has already started turns out to ask for the wrong thing, open **Ticket actions → Revise this ticket** instead of rejecting it again. Edit the title, requirements, acceptance criteria or phases and save. It stays the same ticket, with the same dependencies and history; the previous version appears under **Baseline & revision history**, all phases start again, and any queued run for it is cancelled. Start the new version from the ticket when you're ready.

### Separate working copy for each ticket

In **Edit project → Where tickets work**, choose **Separate** to give each ticket its own copy of the project folder. The copy is made at the ticket's first Build, in a hidden `.peyton-tickets` folder next to the project folder (on a Mac this is an instant clone that uses no extra space until files change). The ticket's builds, Peyton's checks and the independent review all happen in its copy, so a failed, stopped or timed-out run can't break other tickets' checks, and tickets don't wait for each other's checks.

When you accept the ticket, Peyton copies only the files it changed into the project folder. If any of those files changed in the project folder since the ticket started (for example another accepted ticket edited the same file), Peyton applies nothing and lists the files; use **Reset working copy** on the ticket to rebuild it from the current folder. **Undo this ticket in the project folder** on an accepted ticket puts back the files it replaced and returns it to Review, as long as nothing has changed those files since and no accepted ticket depends on it. Build output and dependencies (`node_modules`, `build`, `.build`, `dist`, `DerivedData`, `.git`) are never copied back.

### Persistent project-folder access

Project folders must be dedicated to the project. Peyton refuses `/` and other top-level system folders, your home folder itself, the whole Documents, Desktop or Downloads folder (subfolders are fine), private home folders such as Library or `.ssh`, credential and Git metadata paths, and any folder that contains or sits inside Peyton's own source or `data/` folder. Existing projects pointing at such a folder stop before dispatch until you choose a narrower folder.

In **Edit project**, configure an absolute project folder and choose **Default folder access for Codex execution → Read and write · persist for this folder**. Saving grants future Codex execution phases access to that exact canonical folder, including direct runs, model retries and queued continuation. Runs default to **Use project setting**. Choose **Read-only for this run** or **Read and write for this run** to override one attempt; model/provider changes do not clear that choice. New project forms offer persistent read/write access when a folder is configured; existing projects retain read-only behavior until explicitly granted. A grant can be revoked in Edit project. Changing a folder without explicitly granting the new path clears inherited write access. Symlink retargeting or an unwritable directory stops dispatch before spending a model call.

This policy is an execution setting, not a ticket requirement or a model-interpreted answer. A ticket answer saying “yes” does not silently grant access. The permission is applied by the server, recorded in the run and its context snapshot, retained in backups, and enforced through Codex’s existing `workspace-write` sandbox with approvals disabled. No sandbox bypass or additional folder roots are enabled. Scoping and decision reviews remain read-only, and DeepSeek remains text-only. Product requirements such as read-only access to an external account remain separate from permission to edit the source files implementing that behavior. Use project-local build and test caches.

Queue a ticket with **Continue through the assigned phases** for automatic phase progression within the approved plan. Project-folder access then inherits the saved grant unless explicitly overridden. Existing legacy queue entries retain their original explicit edit setting. Questions about missing requirements, unavailable tools, failed runs, changed plans, pending decision reviews, manual phases and paid approval still pause dispatch. Final acceptance remains a human action. Persistent folder access alone does not add GUI or computer-use tools to Codex CLI workers.

## Automated verification without Xcode

Project context now includes an optional **Automated test profile** JSON editor. A configured profile adds **Run automated checks · no AI** under ticket Phases & run settings. It creates a separate local verification run with bounded logs, pass/fail assertions, selected source and build-target SHA-256 fingerprints, and available screenshot/trace artifacts. Results appear in Run history and deliverable review and are included in backups. No model call or paid API spend is made by this runner.

Example for a static browser project:

```json
{
  "version": 1,
  "enabled": true,
  "autoVerify": true,
  "completePhaseOnPass": true,
  "sources": ["public/index.html"],
  "targets": [],
  "commands": [],
  "browser": {
    "webRoot": "public",
    "steps": [
      {"action": "fill", "selector": "#name", "value": "Test idea"},
      {"action": "click", "selector": "#add"},
      {"action": "text", "selector": "#result", "value": "Test idea"}
    ]
  }
}
```

A browser profile may use `url` for an already-running isolated loopback HTTP test server instead of `webRoot`. Static roots are served automatically, with no symlink or sensitive-file serving. Requests are restricted to the configured origin; the live Peyton workspace cannot be used as the test target. Chrome runs headlessly with an isolated profile, leaving personal tabs and sign-ins untouched. Supported actions are click, fill, select, visible, text inclusion, exact value and element count; selectors use browser CSS syntax. Steps use auto-waiting and bounded assertions. Browser screenshots and local Playwright traces are saved as evidence. This first adapter uses installed Chrome, not a downloaded cross-browser matrix. Dynamic app startup is not managed yet; use an existing test-server URL.

Local command checks use an argv array (no implicit shell), `kind: "build"` or `"test"`, and a timeout of 1–300 seconds. On macOS they run under a dedicated `sandbox-exec` policy denying network access and restricting file writes to the configured project and the unique test-output directory. The policy also denies reads of credential stores (such as `~/.ssh`, `~/.aws` and Keychains), browser and mail profiles, iCloud Drive copies, Peyton's own workspace and its `.env`, and the command's environment has credential-like variables removed. This is separate deterministic test execution, not a Codex sandbox bypass or an AI invocation. No unsandboxed fallback is made on unsupported systems. A project’s saved read/write folder grant is required, and test profiles must be explicitly configured by the local owner. Scoping and decision reviews do not launch test commands. Test output gets a unique directory, is captured with size limits, then removed; source and executable hashes are checked again after verification to detect concurrent changes.

Native profiles add `native: {"executable": "build/My App.app/Contents/MacOS/MyApp"}`. The executable must be within the project and implement `--smoke-test`, write a fresh `report.json` with `format: "peyton-native-smoke"`, a boolean `passed` and nonempty passed `checks`, an optional `message` explaining a failure (shown as the check error, so name the step that failed), plus an optional `screenshot.png` under `PEYTON_TEST_OUTPUT_DIR`. The runner launches this mode with networking denied. Native mode alone may also write to the per-user temp dir (`getconf DARWIN_USER_TEMP_DIR`, under `/private/var/folders`), because WebKit writes there whatever `TMPDIR` says; every other path outside the project and its test output stays write-denied. A successful process exit without a valid fresh report is insufficient. This is **app-owned native smoke coverage**, not independent keyboard/mouse automation; XCTest/Xcode coverage remains deferred.

With `autoVerify: true`, queued phases named Verify, Verification, Test, Testing or QA use local checks automatically, respecting explicitly manual assignments. `completePhaseOnPass: true` opts into completing that phase when the configured checks pass and normal ticket gates are clear. Keep it false if manual acceptance remains: the queue pauses after saving evidence rather than repeatedly running the same phase. Failed checks pause the queue; this release does not automatically rewrite code or retry failing checks. Final deliverable acceptance remains human. Native smoke alone does not establish that every native interaction meets the ticket acceptance criteria.

### Questions for the project owner

Workers and Peyton assessments use plain-language questions for product choices, information only the owner knows, and simple screen observations. Engineering setup and failure simulation belong to the worker using isolated fixtures within existing permissions. A manual check must include clear UI steps, the expected result and an option to say it could not be attempted. Ordinary use without an error is not treated as an induced-failure test. Assessments should route missing technical checks back to the assigned worker rather than asking the owner to alter folder permissions. Proposed questions appear before supporting evidence, with lengthy rationale behind a disclosure. These are shared worker instructions; they add no separate model call or paid fallback. Existing questions remain in history.

### Peyton diagnostic logs

Connections → **Peyton diagnostic logs** provides status and a JSON Lines download. Logging is on by default; use **Turn logging off** in the same dialog to stop new records (existing files still expire after seven days). Files live under `data/diagnostics`, separate from workspace backups and iCloud copies. They rotate at 1 MiB per file (five files total) and expire after seven days during logging/export. File mode is 0600 and the directory is 0700. Writes are asynchronous and bounded; failures/drop counts are visible without blocking app work. Existing native launcher/runtime stdout logs remain separate.

Diagnostics record committed ticket/answer/review, queue, project and run state transitions, coarse queue/failure categories, periodic run activity, request status/duration and correlation IDs. Successful polling requests are omitted. Request IDs also appear in `X-Peyton-Request-Id`. UUIDs let a developer connect these records to the local workspace. The export includes both Spaces, so review it before sharing. Only allowlisted metadata is serialized: no names, ticket/answer text, prompts, payloads, query strings, file paths, raw provider output/errors or credentials. The logger does not send data externally or add model calls. Request failures that occur before the service starts remain in the native launcher log.

### Clear ticket updates

Every ticket now opens with a live summary derived from phase, question, assessment, run and queue records: **Done**, **Still pending**, **Who acts next**, and **Next step**. It distinguishes active work, queued work, unstarted phases, paused work, user questions, manual phases, paid approval, final review and accepted tickets. Run history uses “Run finished” rather than treating a successful process as a completed ticket; successful needs-input responses remain labelled as requiring input. A worker report is labelled as reported evidence and older ticket revisions are identified. Live summaries update without replacing response forms.

New worker and assessment instructions lead with a direct answer, completed and remaining work, evidence and next-action ownership. They distinguish actual app observations, simulated/mock tests, source inspection and user confirmations, and avoid using older-build results to imply current-build verification. Existing historical responses are preserved. These summaries add no model calls.

### Automatic phase continuation

The normal **Start [phase] & follow plan** action now dispatches through the durable queue, defaulting to **Continue through assigned phases**. Build hands off to Verify without another click. Passing local automated checks also hand off to the assigned verifier when they do not complete Verify themselves. They do not fabricate phase completion or final acceptance. The initial phase uses the reviewed worker/model/effort override; later phases use their saved assignments. Folder-access overrides and all Space, spending, dependency, question, assessment and manual-phase gates are retained. The next paid phase still needs its own approval. Failures pause for inspection rather than retrying.

**Pause after the next phase only** remains an explicit option. New queue entries also default to continuation. Existing entries keep their previously selected mode, and restart/restore pauses remain intentional. Low-level `/api/runs` continues to support a single isolated worker call; the standard ticket UI uses `/api/queue`.

### Exact-build live confirmation

Tickets can have a persisted `liveConfirmation` gate configured with `POST /api/tickets/:id/live-confirmation` (`action: configure`, project-relative `.app` bundle, optional `plan`). Use it when mocks cannot establish a real integration outcome. The plan names the service, gives optional instructions, and lists 1–6 yes/no questions the owner answers after trying the real service on the exact build, for example:

```json
{"action":"configure","bundle":"build/My App.app","plan":{"service":"Stripe","instructions":"Use the test-mode dashboard.","checks":["Did a test-mode payment succeed?","Did the receipt email arrive?"]}}
```

Gates configured without a plan keep the original two Gmail checks (real Inbox loading and Refresh), so existing tickets behave as before. Passing local Verify checks pause the queue with Verify pending; only the owner's answers on the exact build can satisfy the gate. Offline modes and model assessments cannot.

The ticket shows the bundle path and version/build. Submission requires an answer to every check and the observed version/build. Peyton hashes all bundle files and rejects a changed bundle or older-build submission, even when its visible version has not changed. Results are saved as owner-reported evidence and trigger the existing decision review. Success does not accept final deliverables; any "no" preserves evidence, reopens work for assessment, and does not automatically retry it. A changed bundle can explicitly request re-verification of Verify before a new live check. No real credentials or account contents are requested by workers.

### Project permissions

Project context → **Project permissions** records additional capabilities as project data, rather than adding provider-specific switches. A grant names a capability (app testing, authenticated testing, or specific external changes), one resource, permitted actions and limits. Approval is explicit; revocation preserves the original record. Grants are bound to the project ID and its saved folder. Changing the folder makes old grants inactive; they cannot authorize another project. Existing projects default to no additional grants. Folder access, Space/provider rules, budgets and final acceptance remain independent.

Peyton can also propose a specific permission directly in a ticket decision review. The resource, actions, limits and project are visible before **Approve access & start [phase]**. That single click saves the exact grant and queues the saved plan atomically; it does not infer a grant from a conversational “Yes”. Completed work can reopen at the identified phase. Approving a reopen also queues rework. The ticket keeps a receipt naming the saved permission and whether work is queued, running or waiting with a reason. Stale reviews, changed project context, unresolved questions and existing spending controls still gate execution. Existing reviews remain unchanged; request a fresh review to use the new permission proposal format.

Every future ticket phase inherits the active grant summary, bounded to 8 KB per project. Scoping and assessments can see approvals to plan accurately but remain read-only. Run history snapshots the grants; requests declaring a `projectOperation` must match an active grant’s ID, capability, resource and actions before execution. Permissions are authorization policy, **not an operating-system sandbox or a new automation adapter**. They do not authenticate a user, export a session, store secrets, or make unavailable tools work. Authenticated checks must use a supported local app/test runner and return only the permitted evidence. If that capability is unavailable, the worker must report the gap and preserve the live owner-confirmation gate, rather than substitute mock results. Arbitrary command behavior is still bounded by the existing execution sandbox and worker instructions; prose limits are not automatically translated into network/OS rules.

Worker requests for missing project access now prepare a decision review automatically. Workers can return a structured permission request instead of a question asking the owner to inspect Peyton settings. Legacy questions specifically asking to inspect or record Peyton project permissions are routed to review; their original worker output remains in run history. Checking shared project context also answers existing permission lookup questions from the actual saved active permissions, with system provenance and an audit record. This check grants nothing. Approval still saves only the displayed permission and queues the saved plan. Factual permission snapshots are excluded from shared answer reuse, so they cannot become stale consent after revocation or a folder change.

### AI efficiency and usage

Spending controls includes a Space-specific usage report grouped by project, phase, provider, model and effort. It separates AI calls, local checks, subscription calls and estimated/reserved paid costs; shows reported input/output/cache usage, retries, needs-input outcomes, loop stops, measured initial prompt bytes and ticket acceptance time. Historical raw cache events can enrich the report without rewriting runs. Unknown usage stays unknown. Token counts are not subscription quota measurements or provider invoices. Optional owner-confirmed cached-input prices refine completed DeepSeek cost estimates; reservations always use the full input price.

Ticket answers can be saved together using **Save all answers & review**. Individual answer saves wait for outstanding answers, then a short quiet period combines recent changes into one assessment. The explicit shared-context review remains available when Peyton should resolve other questions from evidence. Identical answers and duplicate current notes do not trigger inference. Complete structured worker permission requests become approval cards directly, without a second AI call; ambiguous requests still need assessment. Neither path grants access or starts work before owner approval.

Prompt context is selected by phase. Current requirements, acceptance, project instructions, active permissions and the newest answers/decisions remain intact; older reports are bounded excerpts with references to saved evidence. Oversized protected context stops before inference rather than silently dropping constraints. Scope and runtime history remain saved in full. Verification phases including **Automated verification** and **Local tests** run enabled local checks first through the durable queue, retaining source/target/profile fingerprint checks and coverage limits. Partial checks still hand off to AI; final acceptance remains the owner’s action.

Routing policy v2 avoids raising effort merely because project-wide constraints mention authentication. Sensitive task work retains scrutiny; simple phases can use low effort. With at least three comparable completed phase runs in owner-accepted tickets, recommendations may prefer an eligible model with lower observed token use. This is limited observational evidence, not a quality guarantee. Explicit saved models, manual phases, Space permissions and paid approvals remain authoritative; recommendations never dispatch or change assignments automatically.

A repeated answered question without demonstrated new build evidence, or the same failure with unchanged inputs, pauses the ticket with a diagnostic reason. The duplicate question is not asked again. New evidence or an owner decision describing a changed approach can release the execution guard through the normal reviewed workflow. Failures are not silently retried or escalated to paid providers.

### Local source history, phase skills and prompt evaluations

The source checkout uses local Git with a baseline commit and reviewable follow-up commits. Workspace history remains in the external data directory and backups; it is not part of Git. The public repository is `ross-mulcahy/peyton`; updates reach it only through `npm run release:publish` (see [AGENTS.md](../AGENTS.md)). Review with `git status`, `git diff` and `git log`; use a new revert commit for a reviewed rollback rather than rewriting history.

Six bundled skills live under `skills/`: Scope, Build, Verify, Diagnose, Review and Report. Peyton selects one primary skill and Report for each worker prompt. The selected IDs and content hashes are recorded under the run's efficiency metadata. Skills are part of the release fingerprint and native package, so editing an instruction requires a new build. The explicit loader works with the existing isolated worker configuration and does not enable globally installed MCPs or skills.

`npm run validate` runs syntax checks, application tests and `npm run eval:offline`. The offline command uses pinned Promptfoo 0.127.0 as a development-only dependency and runs 26 synthetic contract replays: a valid and deliberately unsafe candidate for each of 13 scenarios. They cover permissions, unresolved choices, real-versus-simulated evidence, exact builds, source provenance, incomplete phases, reopening and scope-preserving repairs. It uses no model providers or model-graded assertions, disables telemetry, and writes its local report to `.cache/evals/offline-results.json`.

A passing replay means the current prompt builder, skill routing and grader recognise those fixtures. It does **not** show that a live model will produce the right answer. Live model comparisons are not enabled by this setup and would consume allowance or API budget. Promptfoo and its development dependencies are not copied into the installed app. The native packager requires a passing offline report for the current source and fixture fingerprints.

### Opt-in live prompt benchmark

Open **Spending controls → Live prompt benchmarks → Compare models & review cost**. Select two exact model/effort combinations permitted in the current Space, a total API cap (default $0.25, maximum $1), and 1–3 repetitions. Previewing makes no inference calls. Approving the current preview starts 8–24 serial calls. No ticket, project, provider policy or assignment is changed; live benchmark evidence does not automatically influence routing.

The first suite has four synthetic decision-review cases: a specific missing permission, an unanswered product choice, exact-build human confirmation, and a supported same-project answer. Each combination receives identical production-built prompts with the current phase skills; neither acceptable answers nor grader expectations are included. Results record the release/source and prompt/skill fingerprints, case verdicts, bounded final answers, latency, reported tokens, and API spending/reservations. Outputs are graded with the production JSON validator plus deterministic behavioral checks. Inspect the final answers before making model choices: four cases are a small sample, and passing these checks does not establish writing quality, coding quality, tool-use ability, general safety or real-service correctness. Compare complete matched runs and repeat before relying on a cheaper setting.

DeepSeek uses the saved enabled connection and exact-model prices confirmed within 30 days. Before dispatch, Peyton reserves UTF-8 prompt bytes plus 4,096 input tokens and up to 2,048 output tokens at cache-miss rates. The full planned reservation must fit the cap; every call is checked again. Unknown usage, a request error, changed prices or connection, timeout, or unexpected usage stops the suite without retry/fallback. An uncertain request retains its reservation. Actual estimates deliberately ignore cache discounts. This is a conservative dispatch cap based on confirmed rates, not a provider-enforced billing limit; check provider billing. Thinking `none`, `low` and `high` use DeepSeek's documented controls ([thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/), [chat completion limits](https://api-docs.deepseek.com/api/create-chat-completion/)). Reasoning traces and raw provider errors are discarded.

Codex comparisons use ChatGPT sign-in, a supported catalog model/effort, a read-only synthetic scratch directory, and disabled shell, execution, apps, browser and skill-search features. Tool activity fails the text-only case. Subscription usage has no inferred dollar price: call counts, reported tokens and the two-minute per-call timeout are separate bounds, not a remaining-allowance estimate. No direct OpenAI API fallback is used.

Benchmarks share Peyton's single-work activity lock, pause normal dispatch until finished, and can be stopped from Spending controls. Restarted runs are marked interrupted and never resumed automatically. Reports live in local settings, are shown by Space (latest ten), and are excluded from workspace backups; temporary Codex schema/output files are under `data/benchmark-scratch/`. Offline `npm run validate` never starts a live benchmark. Form labels, preview-first approval and status feedback follow Modern Web Guidance.

### Verification blocked on Peyton

Workers can return `blocked` with a Peyton-owned reason and next technical action when a missing capability prevents a check and no owner answer can resolve it now. Peyton retains passing evidence, keeps the phase pending, pauses the queue, and guards unchanged retries. A legacy `needs_input` with empty questions and no permission request is conservatively normalized to this state; it never completes the phase or invents a question. The ticket states who acts next and does not enter Needs me solely for this technical blocker. This does not claim that the missing UI test has run. The current failed legacy response can be recovered from its saved JSON through the bounded recover-blocked endpoint; the original response and failure receipt remain in history, and recovery makes no model call.

Native smoke reports may list up to eight supplemental `.png` or `.json` evidence files under `attachments: [{file: "name.png"}]`. Peyton retains the native report, exact native build/version and coverage, and bounded output-local attachments with the verification run. Traversal paths and symlinks outside the fresh output directory are rejected; normal per-file and total artifact limits still apply. The verifier skill prefers a safe app-owned integration harness over prematurely requiring an external desktop adapter, while keeping the distinction between mounted-view observations and independent OS interaction testing explicit.

### Isolated browser verification

Peyton uses the pinned `playwright-core` library with the Google Chrome already installed on this Mac; no additional browser bundle or MCP server is needed. In Project context → Automated test profile, **Check browser setup** launches and closes an empty isolated session. **Load generated test plan** validates `peyton.test-profile.json` from the saved project folder and previews it for saving; loading alone runs no checks or commands. Peyton's Build skill can prepare this plan alongside the app.

A browser profile chooses either a project-relative static `webRoot` or an explicit loopback HTTP `url`, plus 1–40 named steps. Locators may use a CSS `selector`, `role` with optional `accessibleName`, `label`, or `testId`. Actions include click/fill/select, check/uncheck, navigation-key press, visibility, text/value/count, focus and enabled-state assertions, and up to three named screenshots. Profiles may run one or two named viewports (for example desktop 1100×800 and mobile 390×844). HTML/CSS/JS sources or build targets must be fingerprinted. Existing selector profiles remain compatible.

Each viewport receives a fresh non-persistent context with no owner login. Service workers are blocked, all WebSockets are closed, and HTTP requests are confined to the selected origin. Declarative same-origin response mocks can cover intentional failures; expected mocked 409/503 responses are distinguished from unexpected network errors. The test consumes every configured response. Unexpected console errors, page errors, request failures, HTTP errors, external requests or diagnostic overflow fail verification. Tests are bounded to 90 seconds and 100 captured console/network events per viewport.

The run retains per-viewport screenshots (including failures), Playwright traces, console/network JSON and a browser summary alongside exact-source/build fingerprints. Diagnostics omit URL queries, fragments and request bodies; traces/screenshots may contain form inputs, so use synthetic data. Reports summarize the configured coverage and explicitly state that mocked responses do not verify a production backend. Build → local browser verification → assigned verifier uses the existing queue and approval/spending controls. Final acceptance remains with the owner. Form/keyboard fixtures follow Modern Web Guidance; locator and network isolation behavior follows the [official Playwright locator](https://playwright.dev/docs/locators) and [network documentation](https://playwright.dev/docs/network).

Test profiles may optionally include `ticketIds` to limit automatic and explicit verification to selected tickets. This is useful for synthetic QA previews: their passing checks cannot be used as automatic verification of unrelated production work. Project context shows the scoped ticket names. Omit the field for normal project-wide regression checks.

### Context7 documentation (optional)

Connections → Context7 stores an API key in `data/connections.private.json` (owner-only permissions), alongside but independent of DeepSeek. Saving does not contact Context7. Create a key at https://context7.com/dashboard; paste it into Peyton's password field, never tickets or chat. Environment `CONTEXT7_API_KEY` is also supported but still requires enabling the connection. Removing a local key does not erase an environment variable.

Work and Personal start disabled independently. Each Space has durable UTC daily/monthly **request** caps (default 5/day, 25/month; zero stops misses). These caps are separate from AI dollar budgets and the Context7 account's billing controls. Failed, timed-out, redirected, malformed and unknown requests count. There are no automatic retries, management API calls, upgrades or paid fallback. Only HTTPS `GET https://context7.com/api/v3/search` is used with a ten-second timeout and a bounded response stream. See the [official Context7 search contract](https://context7.com/docs/api-reference/search/search-documentation-in-one-request).

Project context → Context7 library documentation lets you save at most two library/version/questions, then **Fetch project docs**. Only those explicit fields are sent; no raw project brief, ticket, source files or credentials are included in queries. A fetch makes at most two requests. Repeated fetches reuse a Space-and-key-partitioned cache for 7 days by default (configurable 1–30 days), with at most 64 entries. Cache hits spend no requests. Key rotation prevents reuse under another key; clearing cache never resets counters. Excerpts are bounded to 4 KB each and record source links, served version, expiry and SHA-256. Provider rules are excluded; documentation is untrusted evidence, not owner permission or proof of project behavior.

Workers reuse fresh cached documentation automatically in subsequent scoping, execution and decision prompts. They do not retrieve docs themselves or receive the Context7 key. Fetch again explicitly after expiry or changing a question; missing cache never causes hidden requests. DeepSeek quotes include the same excerpts and become invalid if their context changes. Live progress exposes the cached source/version receipt. Space revocation removes cache from future prompts; historical run evidence remains. Local cache, request counters and Space settings are excluded from workspace backups; project questions and documentation already attached to runs remain in their normal history backups. Modern Web Guidance informed the labelled, native settings forms.

### App-owned native recovery and project Git

A worker's restricted shell is not the native desktop test runner. For a queued continuous ticket blocked on a Peyton-owned `capability_unavailable` result, Peyton can run its saved native test profile itself, using persistent project write authorization, a fresh output/home directory, credential-filtered environment and denied networking. A passing exact-source/build report returns to the assigned worker automatically. It does not declare Build complete or accept the ticket. Matching evidence is reused by Verify while source, targets, plan and revision remain unchanged.

Recovery is limited to one automatic attempt per ticket phase/revision/source/profile/runner version. Failed checks or a repeated unchanged capability claim stop the loop. Explicit pauses, unanswered questions, decision approvals, manual assignments, dependencies, exact-build live confirmation, provider restrictions and paid approvals remain effective. Restart preserves existing paused reasons instead of replacing a useful blocker with generic resume directions.

Peyton manages source snapshots for writable projects with an explicit test-profile source manifest. When no project-owned repository exists, it creates a nested local Git repository, avoiding parent repositories such as Peyton's ignored data folder. It stages only safe declared source files and selected project documentation/manifests, excludes credentials and generated outputs, disables hooks/signing/global Git configuration, and never configures a remote or pushes. Existing user repositories, worktree metadata and pre-staged edits are preserved. Commit receipts live on the run (`context.projectGit` before work and `projectGit` afterward). Git housekeeping failures produce a bounded warning and do not become worker implementation blockers. Source snapshots are separate from workspace-history backups.

### Ticket screenshots and deliverable feedback

Tickets and Review deliverables include **Screenshots from you**. Choose a PNG/JPEG/WebP file, paste an image into the selection area, or drop it there; preview it, add an optional caption (including the app build where useful), and choose **Attach screenshot**. Written deliverable feedback is preserved when the review reopens after upload. Uploading alone starts no AI work. Request changes retains screenshot references alongside feedback and follows the existing automatic Build restart.

The browser converts images to PNG, strips original metadata and resizes to at most 2560 pixels before upload; originals may be up to 20 MiB/32 megapixels. The server independently validates PNG checksums, dimensions and a bounded pixel stream, strips ancillary metadata, and limits stored images to 2 MiB each, six active/24 historical images and 8 MiB total per ticket. Images are private local files, never paths supplied by the browser. Review history retains immutable screenshots; removing one excludes it from future prompts while preserving historical evidence.

Future Codex execution and decision runs receive the newest three active screenshots as image inputs plus captions and hashes. The current DeepSeek adapter receives captions/metadata only and is told explicitly that pixels are unavailable. Existing Space provider permissions and spending controls still gate every run. Screenshots are ticket-scoped, not automatically shared across project tickets or sent to Context7. Image tokens follow Codex subscription usage; they are not added as text/base64 to prompts. Avoid secrets or private information you do not want the assigned provider to see.

Workspace backups include active and removed screenshot files with checksum and metadata validation; restore remains compatible with older backups without screenshots. Backups include the complete event history, deduplicate identical files and allow 256 MiB of JSON and 512 MiB of extracted files. Project folders, delivered builds, local settings and active ticket copies remain separate. Restored work is suspended. Screenshots never enter source Git or diagnostic exports. Modern Web Guidance informed the native file-input, labelled upload form, keyboard paste target and status feedback.

### Requirements and publishing Peyton updates

[REQUIREMENTS.md](REQUIREMENTS.md) is the consolidated public product baseline. Per-project briefs, ticket requirements/acceptance, decisions, revisions and evidence remain in the local workspace and full backups. They are never automatically copied to GitHub. Project-folder context notes are useful references but can be older than saved project decisions.

Maintainers finish each Peyton update with `npm run release:publish` from the source checkout, leaving changes unstaged. The command verifies the approved repository/branch and write access, generates matching build metadata, runs `npm run validate`, packages and signature-checks the native app, runs it against a fresh synthetic SQLite/WebKit fixture, compares current and historical source against local credential values, scans history and staged source with Gitleaks, then commits to a new `release/…` branch, pushes it and opens a pull request against main. Merge the pull request once the macOS Validate check passes, then `git pull --ff-only` on main. Documentation-only changes skip validation and packaging but keep every other gate. No AI call, real workspace test, live app installation, merge, force push or paid fallback is part of publishing.

GitHub CLI authentication and Gitleaks are prerequisites. Use Gitleaks on PATH, `.cache/tools/gitleaks`, or `GITLEAKS_BIN`. A missing scanner, failed gate, wrong remote/branch, unexpected or binary file, pre-staged work, concurrent source change or remote divergence stops publication. Inspect the ignored `.cache/releases/` report/logs, fix the issue and rerun. A push failure leaves the checked commit on its release branch; rerun the command from that branch to retry. Do not rewrite history. New file types require explicit source-policy review, not a skip-scanning option. Native installation still uses an idle-state check, recovery backup and history comparison afterward.

### Ticket screenshot relevance

**What Peyton saw** shows images inline only for the current ticket revision and
checks explicitly scoped to that single ticket in the saved test plan. Shared app
smoke tests often capture other features. Their images stay under the closed
**General app check screenshots** disclosure and do not establish the ticket's
acceptance criteria. If no ticket-specific screenshots were recorded, Peyton says
so. Screenshots from earlier revisions remain available in Run history. No saved
images are deleted or reclassified by guessing from filenames or ticket wording.


## Ask Peyton and saved answers

Use **Ask about this ticket** for a ticket question or **Ask Peyton** for the selected project. The chat window fits inside the app window; close it or press Escape to return to the ticket. An unsent question stays available when you reopen the same context. Reply times identify saved answers. If the records changed since a reply, ask again for current status. Chat explains records; permission approvals and acceptance remain in their normal controls.

## Home and project delivery

Home opens in your current Space. **Mark caught up** moves the briefing checkpoint in this browser. Questions and deliveries stay visible until resolved. The first visit includes the previous day. Open **Board** to return to the ticket lanes. Progress counts accepted tickets, with pending reviews and verified work shown separately.

Use **Knowledge** on a project card to review the brief, find the source of a ticket answer or replace a project decision. Decisions over 90 days old remain in force until replaced. Recording a new decision can pause queued plans. **Routines** schedules local updates daily or each Monday at the chosen hour. Leave Peyton running for on-time reports. It catches up once on reopening. Save each schedule separately. Disable it by clearing Enable and saving.

For a project with Separate working copies, select **Require integration checks** in Project context if its post-build profile works from a clean tracked-file copy. The Home card's **Integration queue** checks up to 20 ready copies in order. Each uses the latest accepted project base. It excludes generated directories, node_modules, links, sensitive inputs and signing. A running web URL is unsupported. Checks must build what they need within five minutes. Acceptance repeats the check and applies only that ticket after success. Use Request changes for an incompatibility or review any conflicting files before rebuilding.

In **Review deliverables**, compare matching ticket-specific screenshots and select a point to insert a location in review feedback. Add the requested change before submitting. For a static website include index.html and its assets under the profile's webRoot in sources or targets, run browser verification, then use **Open static preview**. Use synthetic input. The fresh Chrome window has no live services or mock responses and closes after ten minutes. Native app checks provide saved screens and reports.

An L3 project stopped solely while waiting can resume when your acceptance unblocks a dependent ticket. This uses the original time and token limits. Project stops, manual pauses and spending gates remain in force.

### L4 · Outcome autopilot

1. Set the project brief, goals, constraints and access in **Project context & plan**. Choose **L4 · Outcome autopilot**. Choose separate copies for isolated repairs. Enable integration only if your tests can run on a clean copy without installed dependencies or credentials.
2. Use **Scope with Peyton** to prepare a plan, then review and import it, or use the existing tickets. L4 waits for **Start autopilot** on the project board. Check the ticket list and limits before starting. Time includes waiting and limits apply between runs. Paid approvals and spending controls still apply.
3. On **Home**, open the highest-impact prerequisite set or answer a decision. Peyton can continue independent work and retry one eligible local problem per ticket. A shared failure stops the mission. After you resolve it and the same phase succeeds on the same plan, the original mission can continue within its remaining limits. Choose **Disable auto-resume** to keep it stopped. A new mission gives a fresh allowance.
4. Open **Delivery review** from Home or the project board. Inspect remaining work, individual copies and the dated project build check. A passing copy is still separate until you accept it. After acceptance, use **Check project build** for an updated result. This requires an enabled project-wide integration profile. Review live behavior and sign off yourself.

The autonomy section counts manual controls from this release and summarizes saved runs and ticket reviews. A later successful run can include your help. A file-change event in a read-only run is a reason to investigate. This report cannot establish that all actions were authorised.
