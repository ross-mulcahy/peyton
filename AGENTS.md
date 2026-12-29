# Peyton product principles

**The customer owns the outcome. Peyton owns delivery.**

Treat the customer as an expert in what they need. Assume no technical knowledge. Design each feature so they can describe their goal, leave Peyton to work, try a verified product and give feedback in their own words.

- Peyton owns planning, tickets, implementation, review, testing, integration, deployment and recovery within its authority. Make routine reversible choices. Consult saved context first. Keep setup, diagnosis and repair with the team.
- Interrupt only for a material outcome choice that cannot safely be inferred, a missing fact only the customer knows or required authorization. Explain the effect in plain language and recommend a way forward. Continue independent work where possible. Preserve permissions, budgets, privacy, safety and acceptance rules.
- Make progress and accountability available on demand at every stage. Keep dated decisions and reasons, ticket changes, dependencies, attempts, reviews, verification, releases and recovery linked to their source records in the correct project and Space. Keep consequential history when correcting work. Never pass off a proposal as approval or a report as proof. Exclude secrets and private reasoning.
- Treat a new workflow as incomplete if the customer must manage routine delivery or cannot trace its work. Test both unattended delivery and optional inspection. Show the real impact of holds, what is verified and what remains. Keep technical detail available behind plain-language summaries.

These principles govern Peyton's product behavior. The release and installation requirements for Peyton itself still apply.

## Peyton release builds

Use `package.json` as the source of truth for the semantic release version:

- Increment PATCH for delivered bug fixes (for example, `0.2.0` → `0.2.1`).
- Increment MINOR for delivered features or meaningful new capabilities (for example, `0.2.1` → `0.3.0`), resetting PATCH to zero.
- While below `1.0.0`, breaking changes require a MINOR bump and documented migration or compatibility notes. Once stable at `1.0.0`, breaking changes require a MAJOR bump, resetting MINOR and PATCH to zero.
- Choose one version bump for a release containing multiple changes, based on the most significant change. Documentation-only changes and unchanged restarts do not require a semantic version bump.
- Keep the build counter independent and monotonically increasing across semantic releases; never reset it or derive PATCH from it. Version changes are build inputs, so releasing a new version allocates a new build through the existing script. Display both, for example `v0.2.0 · Build 4`.

For each delivered update that changes runtime source (`server.mjs`, `lib/`, `public/`, `scripts/`, or `package.json`):

- Run `npm run check`, `npm run lint`, `npm run typecheck` and the tests appropriate to the change. `npm run typecheck` runs `tsc --noEmit` over `server.mjs`, `lib/` and `scripts/` using JSDoc types (`tsconfig.json`, not strict yet; `public/` is not checked yet). Give option objects a JSDoc type when a check fails rather than casting to `any`. Run `npm run format` before committing; `npm run validate` fails on unformatted files.
- After a package version bump, generate matching metadata with `npm run build:update` before integration tests: app startup deliberately rejects a manifest whose version differs from `package.json`. Recheck metadata after final verification; unchanged source retains the same build.
- After final source changes, run `npm run build:update`. It increments the build number only when the release source changes, records the source fingerprint and date, and preserves build history. Do not edit the manifests manually.
- `npm start` also verifies build metadata through its prestart hook. An unchanged restart keeps the same build number.
- Preserve the separate package release version; update it intentionally for a semantic release, not for each restart.
- When the running app must restart, check that it is idle first and preserve existing workspace data. Report the resulting version/build when delivering the update.

## Model providers

- Workers run through the provider registry in `lib/providers.mjs`: each provider is a `run(request)` function plus capabilities (`localFiles`, `commandLog`, `images`, `reasoningEffort`, `sessions`, `billing`). Branch on capabilities, not on provider names, in new code; a new backend is a new registry entry. Providers with sessions report `{ type: 'session', text: id }`, which Peyton keeps as `run.providerSession` for a later resume.

## Browser UI

- `public/` is plain ES modules with no build step. Build new or changed views with the `html` tagged template in `public/html.js`, which escapes every interpolated value, instead of string concatenation with manual `escape()` calls. Keep one module per view (`public/run-record.js` is the pattern: a `create…` factory taking its dependencies) rather than growing `public/app.js`.
- Prettier leaves template contents alone (`embeddedLanguageFormatting: off`); keep whitespace in templates between block elements only.
- Adopt Preact with htm (vendored, no bundler) only for a new view that outgrows a single panel; do not convert existing views for its own sake.

## Native app packaging

- Deliver desktop changes using `npm run desktop:package` after checks and final build metadata. Desktop source is under `scripts/desktop/` and is included in the release fingerprint.
- When delivering through the native app, rebuild the bundle for every runtime update, not only Swift changes: the running packaged service reads its bundled copy, not the source checkout. Verify both the live `/api/build` and the app's `CFBundleShortVersionString`/`CFBundleVersion` match the delivered release.
- Keep all workspace databases, credentials, backups and artifacts outside `.app`/ZIP bundles. Preserve the existing configured data folder; never initialize an empty replacement when an expected database is missing.
- Verify bundled runtime integrity, `codesign --verify --deep --strict`, and native smoke tests against an isolated fixture before switching the real app. Back up the real workspace before a desktop transition and compare persisted history afterward.
- Keep only the five newest full workspace backups (`.cache/install-*-<build>/workspace-backup`). After the new release is verified, every install script must call `pruneInstallBackups()` from `.cache/prune-install-backups.mjs`; recreate that helper if it is missing. Never prune before verification. Delete any other full workspace copy made for a trial or test (for example `.cache/<task>/backup-<timestamp>`) once that work is verified.
- Check the current service is idle before stopping it. Do not start a second writer or kill a service with mismatched workspace identity. Keep browser/CLI launch compatibility.

## Local Git and prompt changes

- Keep source, tests, bundled skills and synthetic evaluations in local Git. Never stage workspace data, credentials, local configuration or packaged applications. Inspect the staged diff and commit each reviewable change with its validation. After the release gates pass, source is published to `ross-mulcahy/peyton` through a release pull request that the owner merges. This covers this repository only, not project repositories managed by Peyton.
- Skills used by Peyton live under `skills/`, are included in build fingerprints and the native bundle, and are selected by `lib/worker-skills.mjs`. Each run receives its primary phase skill plus reporting, with hashes recorded in run history. Do not copy every skill into each prompt or load arbitrary global skills into workers.
- Before releasing a prompt, skill or workflow change, run `npm run validate` (syntax, ESLint, TypeScript check of JSDoc types, Prettier check, application tests and offline Promptfoo evaluations). Offline fixture success verifies prompt/contract regressions, not live model compliance or end-to-end account behavior. Use only synthetic fixtures in `evals/`.
- For a prompt, skill, default model or effort change, also run `npm run eval:outcome -- --live --compare <previous live report>` on macOS before and after the change, and report pass^k and false completions. Keep the previous live report under `.cache/evals/` as the baseline. Add a synthetic task under `evals/tasks/` (repo, hidden tests, reference solution) when a real rejection reveals a new failure pattern.
- Run benchmarks from a separate worktree under `~/Projects/peyton-work/worktrees/` (`git worktree add ~/Projects/peyton-work/worktrees/peyton-<name> <ref>`), never as a sibling of the main checkout in `~/Projects/`. Put benchmark logs, PID and status files in `~/Projects/peyton-work/logs/`, helper scripts in `~/Projects/peyton-work/scripts/`, and copy any live report worth keeping as a baseline into `~/Projects/peyton-work/reports/` before removing its worktree with `git worktree remove`.
- Run `npm run eval:offline` after final source or evaluation changes. Packaging requires a passing report matching the current source and evaluation fingerprints. Reports stay under `.cache/evals/` and are excluded from Git. Offline evaluation never selects a model provider or makes AI calls. Live evaluations require a separate explicitly configured, budgeted workflow.

## GitHub publishing through release pull requests

- Every completed Peyton update must finish by running `npm run release:publish` from `main`. Do not stop after `npm run validate` or leave the checked update only in local Git. The command generates build metadata, runs validation, packages/signature-checks the desktop app, tests it against a synthetic native fixture, scans full source history and staged changes with Gitleaks, checks for configured local credentials, commits source to a new `release/v<version>-build<build>-<id>` branch, pushes that branch and opens a pull request against `main`. It then returns the checkout to `main`.
- Changes that touch only `docs/*.md`, `README.md`, `AGENTS.md` or `LICENSE` skip validation and native packaging; secret scans, path checks and the pull request still apply.
- The owner, or an agent explicitly authorized by the owner to merge, reviews and merges the pull request after the macOS Validate check passes; nothing reaches public `main` without that merge. Delegated merge authority does not imply product acceptance or additional project permissions. Prefer a merge commit (not squash) so local `main` fast-forwards with `git pull --ff-only` afterwards. Report the pull request link when delivering an update.
- Leave release changes unstaged; the command stages only approved source paths after the checks. It refuses pre-staged edits, changed source during checks, unexpected/binary/credential paths, missing secret scanners, wrong remotes, and a GitHub `main` that is ahead of local history (pull it first). It never force-pushes, merges, publishes workspace data or uploads packaged apps. A failed gate must be fixed; do not bypass the script or suppress a scanner finding. If the push fails, rerun the command from the release branch it left checked out.
- Gitleaks must be on PATH, in `.cache/tools/gitleaks`, or selected with `GITLEAKS_BIN`. Local gate reports and redacted scanner results live under `.cache/releases/`, excluded from Git. Do not copy credentials into reports or allowlist a real credential.
- Update [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) when behavior or scope changes. Keep project-specific briefs, tickets, decisions and requirements in local workspace records; never bulk-export them to the public repository.
- Desktop installation still requires an idle workspace, a recovery backup, and history comparison. The publish command validates a disposable native fixture and does not replace the live application or touch the real workspace. Report the pull request and installed version/build when delivering an update.
