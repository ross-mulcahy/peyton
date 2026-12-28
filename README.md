# Peyton

A local-first AI project manager for Work and Personal. Plan projects, review tickets and coordinate AI workers from a Kanban board instead of separate chats.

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

Each coding phase allows up to 12 requests and 40 tool calls within 500,000 input and 30,000 output tokens in total. The estimate uses your confirmed rates. Missing usage keeps the full reservation. Stopping a phase discards unpublished edits.

Read-only Claude phases and scoping use a single text response. For independent reviews, guidance and Ask Peyton, select Anthropic as reviewer and set the allowances in Spending controls. Reviews can send code changes. Connecting alone leaves existing routing, workspace permissions and subscription-only builds unchanged.


### Adopt an existing project

1. Choose **New project → Adopt an existing project → Inspect folder**. Peyton reads local source to suggest entry points, risks and first tickets. It runs no project code and makes no model calls during inspection. The inventory is an estimate. Check for sensitive content before allowing model access. The scan covers up to 5,000 source files and 64 MB.
2. Adopt the folder. The original stays read-only by default and each ticket gets a separate working copy. Select suggested Inbox tickets only if you want to plan those individually. For automatic planning, start with no open tickets.
3. For an automatic build, set L3, ticket copies, read and write access, and a test profile. Check the coding connection, confirm prices and select the same provider for independent review in this Space. Under **Spending controls → Automatic ticket execution**, confirm a project ceiling and duration. The bounded coding worker currently available for this path is Anthropic.
4. Open the project and choose **Scope with Peyton**. Describe the outcome, choose that worker, set a planning budget and select automatic ticket creation. Approving this estimate starts the plan. Peyton creates up to 12 ordered Build tickets, runs checks and requests a fresh review for each. The next ticket can build on its verified predecessor. Review the delivery before applying changes to the original.

Execution funding applies only to newly queued phases. It lasts up to 30 days or until prices expire. A changed connection check, model, price, folder or isolation setting requires a new allowance. Explicit ticket limits still apply. The ceiling includes previous automatic execution charges across renewals. Unknown costs hold further spending. Planning, independent review and individually approved calls are separate. A paid automatic decision review requires its own opt-in and shares the ticket’s guidance and review allowance. Revocation stops future reservations and leaves active calls to finish. Provider invoices may differ from estimates.

### Run a separate Work instance

The desktop boards share one installation, database and credential store. To keep Work separate, use a dedicated non-root operating system account with its own home folder and no access to Personal files. Under that account, run these commands from a checkout with dependencies installed.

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

See the [user guide](docs/USER_GUIDE.md) for setup, providers, permissions, backups and testing. Product requirements are in [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md). Release/build conventions are in [AGENTS.md](AGENTS.md).

For maintainers, `npm run release:publish` runs all release checks, a synthetic native smoke, and required secret scans, then commits to a release branch and opens a pull request against `main` on `ross-mulcahy/peyton`. Merge it after the Validate check passes. It requires macOS, GitHub CLI write access and Gitleaks (on PATH, in `.cache/tools/gitleaks`, or via `GITLEAKS_BIN`). Reports stay under `.cache/releases/`. Ordinary validation never publishes.

## Licence

[MIT](LICENSE) © 2026 Ross Mulcahy.
