# Peyton

A local-first AI project manager for Work and Personal. Plan projects, review tickets and coordinate AI workers from a Kanban board instead of separate chats.

## What it does

- Scope ideas into draft tickets with requirements, acceptance criteria and per-phase model assignments.
- Keep questions, decisions, screenshots, live progress and deliverable reviews inside each ticket.
- Continue through approved phases automatically, with project permissions and spending controls.
- Use Codex through ChatGPT sign-in, optional DeepSeek API calls and cached Context7 documentation.
- Capture ideas through iCloud Drive and back up your local workspace.

## Quick start

Requires Node.js 24.11+ (an LTS line). Node 26 LTS is what CI runs and what the desktop app bundles. Native desktop packaging and sandboxed project checks require macOS. Browser checks use installed Google Chrome.

```sh
git clone https://github.com/ross-mulcahy/peyton.git
cd peyton
npm ci --omit=dev --ignore-scripts
npm start
```

Open <http://127.0.0.1:4310>. Connect providers in **Connections**; for Codex, install the Codex CLI and run `codex login` using ChatGPT sign-in. API providers have separate billing.

Project records, screenshots, credentials and backups are stored locally under `data/`, which is excluded from Git. Starting a worker sends the selected task context and supported attachments to that provider. Peyton is designed for a trusted, single-user Mac, not an internet-facing server.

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
