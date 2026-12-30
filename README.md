# Peyton

**The customer owns the outcome. Peyton owns delivery.** Describe what you want to achieve. Peyton is a local-first software delivery team for Work and Personal. Within your approved limits it plans the work, builds, checks and delivers a result you can try and give feedback on.

Open **Project history** on a project board to follow progress at any stage. Filter by ticket or activity to see recorded choices and reasons, changes, attempts, reviews and delivery checks. Open a ticket or run for the underlying evidence. Inspection is optional. Older records may have gaps, and a worker’s explanation never grants permission.

### Following a delivery

On **Home**, **Your deliveries** shows submitted goals for adopted projects and private apps. See what Peyton is doing, open a healthy app and choose **This meets my goal** or **Give feedback**. New feedback starts a checked follow-up within the displayed limits. Product acceptance leaves your original project files alone. Private monitoring continues while Peyton is running, within the original repair permissions. Older deliveries without saved proof still have their project history and individual review controls.

For newly submitted **private app** builds, Peyton plans two examples of success before writing code. One might check the cost of running a server and the other might check zero power use. Each gets its own fresh browser checks on phone and desktop sizes. A saved result can also be checked after a reload. Peyton repeats those checks with disposable data while the app is running. Existing releases keep their saved checks.

Open **Suggested next steps** to see potential improvements, why they may help and how to check the result. Choose **Build this improvement**, dismiss it, or describe a different goal. Suggestions use the current plan and recorded project history. Acceptance alone never grants permission to start new work.

On a subscription, select **Keep improving this app** when creating a private app to delegate up to two improvements over the same seven days. Peyton waits for three spaced healthy checks of each release, chooses the highest-ranked remaining idea and checks the updated app against the previous main example too. You can open the current version while Peyton works. Choose **Stop future improvements** on Home to end the cycle after any current work. New feedback or a repair ends that cycle as well. This option starts off and uses no paid API budget.

If an earlier example starts passing and reveals a new problem after the usual fixes, Peyton can try one additional correction within the original limits. You can follow each attempt and decision in **Project history**.

## What it does

- Scope ideas into draft tickets with requirements, acceptance criteria and per-phase model assignments.
- Keep questions, decisions, screenshots, live progress and deliverable reviews inside each ticket.
- Continue through approved phases automatically, with project permissions and spending controls.
- Use Codex through ChatGPT sign-in, optional Anthropic, DeepSeek or OpenRouter API calls and cached Context7 documentation.
- Capture ideas through iCloud Drive and back up your local workspace.

## Always-on development

[Deploy to a private Debian 13 VM on Proxmox](docs/PROXMOX.md) to keep Peyton working when your Mac is off. The guest supports sandboxed goal checks, [on-demand worker VMs](docs/DISTRIBUTED.md) and [self-hosted web deployments](docs/SELF_HOSTED_APPS.md) with SQLite or PostgreSQL. New goals show milestones, blocked dependencies and the longest remaining path. Peyton can replay a failed browser check or split independent review findings into focused repairs before integration. It preserves the ticket requirements and final review. Self-hosted apps support [automatic release recovery and ongoing project maintenance](docs/SELF_HOSTED_APPS.md#ongoing-project-maintenance). Enabled projects prioritise production repairs over queued requests and measured quality gaps. On enabled projects Peyton can [plan and deliver successive feature cycles](docs/SELF_HOSTED_APPS.md#feature-roadmaps), [measure save outcomes](docs/SELF_HOSTED_APPS.md#measuring-save-outcomes), [adapt ticket dependencies](docs/SELF_HOSTED_APPS.md#restructuring-during-execution) and [transfer project ownership](docs/SELF_HOSTED_APPS.md#moving-project-ownership) between trusted coordinators. A corrected release goes through a staged browser check and two live checks. Workers can start from existing guests or pinned templates with separately managed first-boot enrollment. A private dashboard can consume [read-only host and cluster monitoring](docs/SELF_HOSTED_APPS.md#optional-monitoring). For public apps, you can reserve a pool of [automatic DNS and HTTPS sites](docs/INGRESS.md).

Up to four independent Personal self-hosted projects can [build concurrently](docs/SELF_HOSTED_APPS.md#sharing-workers-across-projects). Home shows local capacity, remote coding and shared maintenance budgets. The [elastic broker](docs/DISTRIBUTED.md) can balance work across Proxmox nodes. Peyton can use [unresolved searches, validation errors and retries](docs/SELF_HOSTED_APPS.md#measuring-workflow-friction) to choose the next improvement, [revisit outcomes](docs/SELF_HOSTED_APPS.md#following-outcomes-over-time) and pause repeatedly ineffective changes. It can consolidate duplicated validation rules across modules and [extract tested modules](docs/SELF_HOSTED_APPS.md#architectural-maintenance) to separate rendering, shared error types and validation from network code.

On the first eligible private coding turn, a disconnected worker can finish for up to 90 seconds within its original deadline. A replacement coordinator can wait for that turn and retrieve the result once. [Recovery](docs/DISTRIBUTED.md) needs the original worker and matching workspace.

Self-hosted apps can [rename fields, link records and backfill defaults](docs/RECORD_EVOLUTION.md) while retaining data through application rollback. Home shows weekly trends and outcomes from the last 90 days. Two consecutive weeks of decline can bring planning forward. After shipping a targeted change, Peyton protects seven days for measurement before scheduling more features or refactoring. Repairs and explicit requests stay eligible.

## Quick start

Requires Node.js 24.11+ (an LTS line). Node 26 LTS is what CI runs and what the desktop app bundles. Native desktop packaging requires macOS. The desktop uses installed Google Chrome. The Debian guest uses Chromium.

```sh
git clone https://github.com/ross-mulcahy/peyton.git
cd peyton
npm ci --omit=dev --ignore-scripts
npm start
```

Open <http://127.0.0.1:4310>. Connect providers in **Connections**; for Codex, install the Codex CLI and run `codex login` using ChatGPT sign-in. API providers have separate billing.

Project records, screenshots, credentials and backups are stored locally under `data/`, which is excluded from Git. Starting a worker sends the selected task context and supported attachments to that provider. Keep the single-user dashboard private on the Mac or a dedicated guest. Only application sites should be exposed through an HTTPS proxy.

### Connect Claude through Anthropic

1. Open **Connections → Set up Anthropic**. Enter a [Claude API key](https://platform.claude.com/settings/keys) in the password field. Use **Load models** to choose an available model or type its exact API ID. Listing models does not save the key.
2. Save the connection and choose **Check key and model**. This verifies model access without sending a brief, generating a response or checking credit. Peyton keeps saved keys in a private local file. You can also supply `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` in the service environment and enable the connection in Peyton.
3. Allow Anthropic in the intended Space and enter the model's [input and output rates](https://platform.claude.com/docs/en/about-claude/pricing) per million tokens in **Spending controls**. Confirm rates every 30 days. Refresh old quotes after upgrading.

4. For a coding ticket, set a project folder and ticket budget. At **Start ticket**, choose **Anthropic**, select **Read and write for this run** and review the estimate. One approval covers the phase, including test failures and repairs. Subsequent paid phases need fresh approval unless covered by a project allowance.

Claude can list and read screened project files, stage edits and run isolated Node or Python tests. Requested file text and test output go to Anthropic. Peyton checks the reported changes and applies them only after a nonempty suite passes on the final edit. Use projects that can run with built-in Node tests or Python unittest discovery. The worker cannot install dependencies, run arbitrary shell commands or deploy. Existing tests can be extended.

Each coding phase allows up to 12 requests and 40 tool calls within 500,000 input and 30,000 output tokens in total. The estimate uses your confirmed rates. Missing usage keeps the full reservation. Stopping a phase discards unpublished edits. If Claude reaches its output limit on a project goal, Peyton discards the incomplete response and can retry once. The retry can use up to 12,000 output tokens within the original request, token and cost limits. Both attempts count. A missing usage receipt stops the phase. When a ticket requires an early risk check, Claude must run a successful probe before implementation edits and report the matching command. A goal with missing edits or unmatched probe evidence can receive one correction request within the same limits.

Read-only Claude phases and scoping use a single text response. For independent reviews, guidance and Ask Peyton, select Anthropic as reviewer and set the allowances in Spending controls. Reviews can send code changes. Connecting alone leaves existing routing, workspace permissions and subscription-only builds unchanged.


### Adopt an existing project

1. Choose **New project → Adopt an existing project → Inspect folder**. Peyton reads local source to suggest entry points, risks and first tickets. It runs no project code and makes no model calls during inspection. The inventory is an estimate. Check for sensitive content before allowing model access. The scan covers up to 5,000 source files and 64 MB.
2. Adopt the folder. The original stays read-only by default and each ticket gets a separate working copy. Select suggested Inbox tickets only if you want to plan those individually. For automatic planning, start with no open tickets.
3. Set L3, ticket copies, read and write access and an enabled test profile. In **Spending controls**, enable independent review and name the coding provider for this Space. Choose Codex for subscription work or Anthropic for bounded API work.
4. For Anthropic, check the connection, confirm prices and set a positive review allowance. Under **Automatic ticket execution**, choose the project, check **Include planning, execution and automatic reviews** and confirm the ceiling and duration. Existing execution-only allowances keep their original scope.
5. Open **Project goals**, describe the outcome and select **Queue goal and start automatically**. Peyton plans up to 12 ordered Build tickets per goal, tests changes in private copies and requests a fresh review. Follow-up goals inherit the verified work. Review the delivery before applying changes to the original.

Queue up to 12 outstanding goals. Each can start for seven days or until its allowance expires, whichever comes first. The list survives a restart. Pausing the queue pauses dispatch. Remove a waiting or held goal from the board. A failed or interrupted plan holds later goals in that project. Check the saved plan before submitting again. For a one-off plan with a separate estimate, **Scope with Peyton** remains available.

Project funding lasts up to 30 days or until prices expire. A changed connection check, model, price, folder or isolation setting requires a new allowance. The ceiling counts previous project-funded charges across renewals, including goal planning, execution, review, guidance and eligible decisions when enabled. Explicit ticket limits and review allowances still apply. Paid automatic decisions require a separate opt-in. Chat, manually scoped plans and individually approved calls are separate. Unknown costs hold further automatic spending. Revocation stops future reservations and lets active calls finish. Provider invoices may differ from estimates.

### Build a private web app from a goal

1. Install Chrome and Gitleaks. In **Spending controls**, enable independent review and select an allowed coding provider for this Space. For Claude, check the connection, confirm model prices and set a positive review allowance.
2. Choose **New project → Build a private web app from a goal**. Enter a name, describe the outcome and, for Claude, set a seven-day project spending limit. Leave automatic repair enabled to allow one repair ticket if a deployed app repeatedly fails startup checks.
3. Select **Build and deploy privately**. Peyton creates a new L3 project, plans ordered tickets, builds in isolated copies, runs Node tests and checks an interactive browser journey at desktop and mobile sizes. A fresh review and a scan of the verified web assets are required before deployment. Open the app from **Project goals**. Applying changes to the source folder is a separate decision.

This flow supports static HTML, CSS and JavaScript with Peyton’s built-in SQLite state and records APIs. It uses a private socket and an isolated Chrome window on this computer. There is no public URL, arbitrary server process or external network access from the app. New source folders live under `~/Peyton Builds/<id>/Source` by default, or under the isolated Work root’s `projects` directory. To deploy an adopted project, select private deployment on its next goal. It must already have `web/index.html` and an interactive `peyton.browser.json`. Peyton pins that journey. For a new app the final build ticket creates the first journey.

While Peyton runs, **Project goals** shows the last check, next due time and up to 12 health changes for each private app. Peyton checks startup roughly every two minutes. For new deployments it also replays the verified desktop and mobile interactions against the released files in an offline browser with disposable data. Those interactions cannot test the contents of your real database. Existing installations keep startup checks until their next deployment.

After a failed interaction, Peyton schedules another check in 15 seconds. Two matching failures can trigger rollback only after the previous release passes a fresh check. Rollback keeps the current database. Without a healthy fallback Peyton flags the deployment as blocked. When the browser, listener or database is unavailable, Peyton retries with increasing delays up to five minutes. It does not ask a worker to fix infrastructure outages.

A goal can authorize one repair against its current verified ticket copy before acceptance. The repair inherits the original provider, expiry and spending limits and must pass verification and review. Earlier startup-only permissions stay limited to startup faults. You can check, stop or restart a site in **Project goals**.

Closing the Mac window keeps monitoring active. If its own verified service crashes, the desktop app can restart it up to three times in ten minutes, checking the same workspace database and single-writer lock. Quitting the app stops its service. An independently started service keeps its own lifecycle.

Each private app keeps its database and owner key in `project-sites/<id>/` under Peyton’s data directory. Back up that directory separately with Peyton stopped. Workspace export and restore do not move this data. Restoring a workspace disarms its private deployments and spending permissions. Peyton will not replace a missing site database.

### Run a separate Work instance

The regular Work and Personal boards share one database and credential store. For account-level isolation, use a dedicated non-root operating system account with its own home folder and no access to Personal files.

On macOS, in that account, choose **File → Set Up Isolated Work…** and reopen Peyton. The menu is available even if there is no regular workspace on that account. **File → Show Work Projects** opens the dedicated projects folder. The app remembers the mode and checks the existing database at startup. **File → Use Regular Workspace Next Launch…** switches back without transferring any records or credentials.

For the command line, run these commands under the dedicated account from a checkout with dependencies installed. Skip initialization if the desktop already created the Work folder. Run one launcher at a time.

```sh
node scripts/work-instance.mjs --init
node scripts/work-instance.mjs
```

Initialize once. Put Work project folders inside `~/.peyton-work-instance/projects/`. Open `http://127.0.0.1:4311/` as `work` using the password in `~/.peyton-work-instance/access-token`. It changes at each start. The API also accepts that token as a bearer credential and requires the usual CSRF header for writes. Keep the service on loopback.

This mode starts with separate data, ignores environment credentials, allows Anthropic only, and restricts checks to the built-in Node and Python test commands. Configure the key, model, prices and reviewer separately. Existing desktop records stay where they are. Shared backups, iCloud, remote source control and hosted deployments are unavailable in this mode. Running both services under the same operating system account leaves their files accessible to that account.

## Development

```sh
npm ci --ignore-scripts
npm run validate
npm run desktop:package  # macOS; produces dist/Peyton.app
```

Validation includes application tests and offline prompt contract evaluations. Offline evaluations make no AI calls. The Mac app is locally signed; it is not a notarized public installer.

GitHub runs the same checks in five parallel macOS groups. Only the native group prepares the Swift connector. The quality group runs the static checks, the timing-sensitive tests in sequence and the offline evaluations. The remaining groups share the other application tests. New test files join automatically without moving existing files. Each push to main has its own run. New pull request commits can replace earlier runs on that pull request. Hosted checks require Chrome and fail on unexpected skips. The only exceptions are two Linux guest tests and two PostgreSQL tests when the runner lacks the database tools. To reproduce one group locally, run `node .github/ci/test-groups.mjs browser` with `quality`, `delivery`, `review`, `browser` or `native` as the group name. This runs the group's application tests. Use `npm run validate` for the full check. For a temporary runner failure, choose **Re-run failed jobs** in GitHub Actions to retain the passing groups.

See the [user guide](docs/USER_GUIDE.md) for setup, providers, permissions, backups and testing. Product requirements are in [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). Release/build conventions are in [AGENTS.md](AGENTS.md).

For maintainers, `npm run release:publish` runs all release checks, a synthetic native smoke, and required secret scans, then commits to a release branch and opens a pull request against `main` on `ross-mulcahy/peyton`. Merge it after the Validate check passes. It requires macOS, GitHub CLI write access and Gitleaks (on PATH, in `.cache/tools/gitleaks`, or via `GITLEAKS_BIN`). Reports stay under `.cache/releases/`. Ordinary validation never publishes.

## Licence

[MIT](LICENSE) © 2026 Ross Mulcahy.
