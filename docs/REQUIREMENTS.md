# Peyton product requirements

Maintained baseline · 8 December 2026

This document consolidates the agreed product scope and implemented contracts. It is a maintained requirements baseline, not a verbatim transcript of the development conversation or a claim that every external integration has been independently verified. Update it when behavior or scope changes. The [user guide](USER_GUIDE.md) describes operating details; [AGENTS.md](../AGENTS.md) defines release practices. Where the user guide and this document disagree, this document wins and the guide should be corrected.

## Purpose and boundaries

Peyton is a local, single-user project manager that lets its owner scope, assign, monitor and review AI work through tickets rather than managing separate chats. It supports Work and Personal Spaces, autonomous continuation within approved scope, efficient model use, and clear human decision points.

The owner retains control of product decisions, additional external permissions, paid usage and final acceptance. Autonomy must not invent approval, bypass a sandbox, conceal missing capabilities, or treat a successful worker response as proof that the product works.

The browser UI and native Mac shell share one external workspace. Peyton is intended for a trusted single-user Mac and loopback service, not an unauthenticated public server. The server accepts only loopback requests whose Host is `127.0.0.1` or `localhost`. Reaching it from another device needs forwarding that presents a loopback Host, such as an SSH tunnel; direct access by a Tailscale or LAN address is rejected. iCloud capture can queue ideas without opening the whole app.

## 1. Spaces, projects and planning

| ID | Requirement and acceptance condition |
| --- | --- |
| SP-01 | Maintain separate Work and Personal boards. Selecting a Space limits project navigation, captures, tasks and provider choices to that Space. Show its five recent projects below the Space selector. |
| SP-02 | Keep project-scoped navigation. New suggestions and tickets created within a project inherit that project without a second selection. Workspace navigation returns to Space-wide views. |
| SP-03 | Store each project's brief, goals, constraints, reference notes, decisions, optional local folder and scoped permissions. Include relevant current project context in planning and execution. |
| SP-04 | Scope an idea into a project map and small draft tickets with explicit requirements, observable acceptance criteria, phase order and appropriate model/effort recommendations. The owner reviews drafts before import; drafting does not execute them. |
| SP-05 | Support ticket dependencies. A blocked ticket cannot execute until its prerequisites have been accepted; the queue can continue with other eligible tickets. |
| SP-06 | Capture informal ideas without an AI call. iCloud ideas create new projects, rather than routing into existing project tickets. Preserve the original idea and conversion link. |
| SP-07 | Support deleting and restoring projects, tickets and ideas through Trash, preserving associated history. Prevent deletion from disrupting an active run. |

## 2. Ticket requirements and decisions

| ID | Requirement and acceptance condition |
| --- | --- |
| TK-01 | Each ticket records its title, requirements, acceptance criteria, priority, project/Space, dependencies, ordered phases and assignments. |
| TK-02 | The first execution attempt or manual phase completion establishes an immutable baseline. Direct edits to baselined scope and prerequisites are rejected; approved changes preserve earlier revisions and evidence. Routing is not scope: the owner may change the worker, model and effort of a baselined ticket's phases that are not completed, without a new revision, and each change is kept in the ticket's routing history. Completed phases keep the assignment that did the work, and a queued entry pauses for the owner as for any plan change. |
| TK-03 | Keep questions, answers, decisions and their provenance inside the ticket. A saved answer or decision triggers a bounded Peyton assessment, preserving the original text and any superseded decision. |
| TK-04 | Decision reviews propose a concrete next action: clarification, permission, scope revision, follow-up ticket, resume or review. Applying a recommendation is atomic and cannot fabricate completion or final acceptance. Approving a scope revision for a ticket that has an open queue entry puts that entry back in the queue on the revised plan (clearing its pause reason); a ticket that was never queued waits in the Inbox. When L3 autopilot stopped only because nothing could run until the owner acted, and the owner's approval re-queues a ticket it was waiting on, autopilot starts again with the same caps. |
| TK-05 | Use authoritative saved permissions and settled project decisions. Do not ask the owner to look up Peyton's own state, manually copy context between project tickets, or re-answer a settled question. |
| TK-06 | Questions must ask for a real owner choice or simple observation, explain why it matters and use plain language. Technical fault injection, test setup and local engineering work belong to Peyton. |
| TK-07 | Ticket updates clearly separate Done, Still pending, Evidence and who acts next. Distinguish proposed, queued, running, blocked, awaiting verification and awaiting acceptance. |
| TK-08 | Ticket layout: the title is the first heading, with project and ticket ID in the eyebrow. Questions, pending decisions and new outputs appear before older history, which is collapsed by default. Lead with the next action. Put requirements, latest report and a closed History, files & settings group below it; pending questions and approvals remain directly reachable. Default existing section preferences to the compact layout once, then remember the owner’s choices. A live update never clears typed but unsaved text and never reopens a section the owner collapsed. |

## 3. Assignments, continuation and approvals

| ID | Requirement and acceptance condition |
| --- | --- |
| AU-01 | Support provider, model and reasoning-effort assignments per phase, with recommendations and manual overrides. Recommendations respect Space permissions, available connections and existing budgets. |
| AU-02 | Start a bounded noninteractive worker for the current phase only. Default continuation follows saved assignments through later phases; one-phase mode pauses after the chosen phase. |
| AU-03 | Build hands off to automated checks and the assigned verifier automatically when no genuine gate is outstanding. Once a continuous plan is approved, the owner clicks Start once; no further Start or Resume click is needed unless a gate listed in AU-04 pauses it. |
| AU-04 | Pause for unanswered questions, pending decisions, additional permissions, paid-call approval, manual phases, changed scope, failed checks or unavailable capabilities. Preserve explicit global and per-ticket pauses. |
| AU-05 | Approval of a Resume recommendation queues the current phase automatically, retaining dependency, provider, folder-access and spending gates. |
| AU-06 | Request changes saves review feedback and queues the appropriate completed Build phase immediately; reopen later phases too. Retain the rejected deliverables and feedback. The ticket then shows "Next build: what will change": the feedback as a numbered list of changes, the phases that rerun, the worker, and where the rework stands (queued, dispatch paused, running, paused with its reason). When the rework is back for review the same list sits beside what Build reported. While a ticket has an active queue entry, its ticket view shows the entry and a Manage queue button instead of a start button. |
| AU-07 | Persist queue and run state locally. A restart must not replay interrupted work silently: entries that were running pause with an explanation, while entries that never started keep their place in line. Paid approvals are cleared either way, so the cost is confirmed again. A queue entry pauses when the ticket's plan (requirements, criteria, notes, phases, assignments, dependencies) or project context changes after it was queued; screenshots are context for the next run and do not pause it. When a plan change stops Peyton recovering a blocked entry on its own, the entry says the plan changed and offers Review & resume instead of keeping the old blocker text. |
| AU-08 | Stop unchanged retry loops. A Peyton-owned native capability blocker can receive one app-owned recovery attempt per phase/revision/source/profile/runner version. Preserve failed evidence and do not retry an identical failure endlessly. The source fingerprint is taken from the folder the ticket works in (its own working copy when the project uses separate copies). If Peyton cannot start the recovery, the queue entry says why and waits for the owner; it never stops decision reviews or guidance for other tickets from starting. |
| AU-09 | Final acceptance is human. Only accept deliverables after required phases, decisions, dependencies and any real-service confirmation are satisfied. |
| AU-10 | Each project has an autonomy level (`lib/autonomy.mjs`), default L1. L0 · Ask pauses after every phase whatever mode a queue entry requested. L1 · Continue is the AU-03 behaviour. L2 · Ticket autopilot marks a ticket "Verified by Peyton" when the last run that changed files passed its claim check and was followed by passing Peyton checks and an approving independent review in the same revision; a verified ticket in Review with no open questions, decision reviews or live confirmation satisfies its dependants for dispatch only, while acceptance of every ticket stays with the owner and still requires accepted prerequisites (AU-09). Text-only tickets are never verified. The stamp is recomputed whenever the ticket's last phase completes, whether by the build gates, an automated or AI Verify phase, manual completion or an applied decision review. At L2 Peyton also applies its own ready decision reviews whose action is resume, no change or ready for review and which add no questions, answers or permission requests, through the same checks as the owner's Approve, and labels them as applied by Peyton. L3 · Project autopilot adds L2 and, when the owner imports reviewed draft tickets or presses Start, queues every open ticket of the project in dependency order (`lib/autopilot.mjs`) under a time cap (default 240 minutes) and a token cap (default 30M). A ticket whose queue entry pauses for the owner (questions, decision review, paid approval, manual phase, live confirmation, repeated failed checks or review, plan change) or for a blocker outside Peyton is skipped, never approved for the owner, and listed with what it waits on (as are dependants waiting on it) while independent tickets whose prerequisites are met keep running. When a run fails or is interrupted, when nothing else can run, or when a cap is reached, Peyton pauses every other queue entry of the project, records why and notifies the owner; Start resumes the entries it paused. When nothing is left to run it records a report (each ticket verified or not, reviewer follow-ups, runs, tokens, minutes) for the owner's batch review. Autopilot state is kept in local settings, outside the project's plan signature and outside backups. At every level, new permissions, paid work beyond the owner's allowance, scope or requirement changes, answering questions, real-service confirmation and publishing wait for the owner. A restored backup drops L2/L3 projects to L1 with the other execution authority. |
| AU-11 | Ticket guidance for struggling tickets (`lib/ticket-guidance.mjs`, `lib/server/guidance.mjs`). Trouble signals are deterministic and per revision: two or more owner change requests, Peyton's fix loop or the independent review running out of rounds, and (as a named cause, not a trigger) checks passing while the owner still rejects the work. When a ticket shows trouble, or when the owner clicks Get guidance, Peyton makes one small AI call that reads the ticket's history (owner feedback, notes, build attempts, reviewer findings, failed checks, the next-build plan and recent owner feedback on other tickets in the project) and returns a diagnosis, causes with evidence and 1–3 actions: split into 2–5 ordered tickets (the first revises this ticket, the rest are new with dependencies), sharpen the acceptance criteria, or ask the owner for samples. The call uses the paid reviewer as one direct call within the per-ticket automatic allowance it shares with independent reviews, otherwise read-only Codex in an empty scratch folder. Repeated owner rejections pause the rework that was just queued until the owner reads the guidance. Each action has an Apply button; applying is always the owner's click, at every autonomy level. An acceptance criterion about something the user sees in the operating system (a prompt, dialog, focus, notification or how real content renders) that names a configuration check or stand-in (codesign, entitlements, plist, mock, fixture) and no direct observation or negative control is shown on the ticket as a plain notice (no AI call) and passed to guidance as a named cause, not a trigger; guidance then proposes a direct observation plus a negative control. Likewise, a failure-type criterion that expects an exact code or value (an `errSec…`/`Error` identifier, an errno, a `*_ERROR`-style constant, a negative or hex code, or a number after code/status/exit code) that no owner note, answer, change request or run output on the ticket shows is flagged as probably guessed (plain notice, named cause, never a trigger or a gate); guidance then proposes sharpening it to a property-style criterion that any correct value satisfies. Requirements and acceptance text never count as observation. |
| AU-12 | Every open ticket has one next step (`public/next-step.js`, design in `docs/design/ask-peyton-and-next-step.md`): who acts (you, Peyton, another ticket or nobody), a plain sentence, and how many open tickets wait on it directly or through other tickets. Known queue and worker reasons (`public/plain-reason.js`) are rewritten in plain words, with Peyton's exact words kept under Progress & details. The To do view lists only steps waiting on the owner, the ones that unblock the most tickets first; board cards show one status (Needs you, Ready for your review, Peyton is working, Waiting on another ticket). Deterministic, no AI call. |

## 4. Providers, spending and efficient context

| ID | Requirement and acceptance condition |
| --- | --- |
| AI-01 | Connect Codex using the owner's existing ChatGPT CLI sign-in and subscription allowance. Ignore custom worker provider/model configuration, keep workers bounded and retain the existing sandbox. No API-key or paid-provider fallback occurs silently. |
| AI-02 | Offer optional DeepSeek API text work. The current adapter has no project-file editing or image-pixel input; never imply that it inspected screenshots or ran local commands. |
| AI-14 | Offer optional OpenRouter: one owner API key for any OpenRouter model, off by default and not allowed in either Space until the owner allows it. Work phases, scoping and decision reviews run in the Codex harness and sandbox with OpenRouter as Codex's model provider (`--ignore-user-config`, the key passed only to Codex in one variable that Codex's shell tool excludes); an independent review is one direct JSON call that asks OpenRouter to skip providers that collect prompts. Every OpenRouter run is paid: confirmed model prices, a ticket budget and explicit approval as in AI-04. Because one phase makes many calls, its reservation is a token allowance (1.5M input, 60K output), not a hard cap, so work runs only with a key whose last check shows a spending limit with credit left. Reported OpenRouter cost replaces the estimate. OpenRouter can be chosen as the independent reviewer (never by default). A new model's build quality is unproven until the outcome benchmark is run with it. |
| AI-03 | Enforce allowed providers independently for Work and Personal at dispatch, planning and review. A connection alone does not grant permission to use a Space's data. |
| AI-15 | Keep paid model prices current without the owner looking them up. OpenRouter prices come from its public model list (`/api/v1/models`, including cached-input prices) and DeepSeek prices from its published pricing page, read at the peak rate. Peyton refreshes a model's price before quoting paid work when the saved price is over a day old, and the owner can refresh all prices from Spending controls. A fetched price that is new, lower, or at most 25% higher applies at once and is labelled as fetched. A rise of more than 25% is held until the owner confirms it, and paid work on that model is refused meanwhile. If a price cannot be fetched (offline, page changed, unknown model), the saved confirmed price and its 30-day expiry stay as they were and the owner can still enter prices by hand. Codex runs on the owner's subscription and has no per-token price. |
| AI-16 | Ask Peyton (`lib/ask-peyton.mjs`, `lib/server/chat.mjs`, `public/ask-peyton.js`): the owner can ask about a project, or one ticket from its dialog, in a chat panel. Each question is one read-only call (run type `chat`) answered from a server-built summary of Peyton's own state (the To do list and each open ticket's next step, capped at about 8,000 tokens), never project files or tools. It uses the paid reviewer provider within its own allowance (`chatMaxUsdPerProjectDay`, default $0.25 per project over any 24 hours, $0 means never pay), otherwise read-only Codex in an empty scratch folder. Answers may only link to tickets in the summary (open, or review for a ticket ready for review); they never approve, queue, grant permissions or spend. The last 50 turns are kept per project and are not sent to workers. |
| AI-04 | Reserve each paid call against the ticket/scoping budget using current confirmed model rates. Unknown usage retains its reservation. Require fresh paid-phase approval and never spend beyond the reviewed allowance through an automatic fallback. Independent code reviews are the one exception: they may reserve DeepSeek calls automatically within the owner's per-ticket review allowance (default $0.25; $0 disables paid reviews), using confirmed prices. |
| AI-05 | Retain actual reported token/cache usage, duration, call counts and estimated API spend. Distinguish subscription usage from dollar billing and estimates from provider-reported facts. |
| AI-06 | Retrieve relevant same-project/Space answers, current decisions and accepted outputs with source IDs. Protect current requirements and acceptance verbatim; bound older evidence and offer narrow references rather than dumping whole histories. |
| AI-07 | Include only the primary phase skill plus reporting, with hashes. Workers must not load arbitrary global skills/MCPs or delegate to other agents. |
| AI-12 | Build worker prompts in a fixed order: shared rules, the phase rules and skills, blocks that apply only to this ticket (live confirmation, native smoke), the result schema, then a task block that states the current phase, the requirements and acceptance criteria verbatim and the project checks to run, then the bounded context. State rules as what to do, one line per real hazard. A prompt or skill change must not lower the outcome benchmark's pass^3 or raise its false-completion rate against the last baseline. |
| AI-08 | Use deterministic checks and valid exact-source evidence before additional model calls. Recommendations should favor the least expensive suitable model/effort while retaining owner override and quality gates: with enough history, rank models for a phase label by how often their builds passed Peyton's checks, claim check and independent review first time (from the learning ledger, same Space only), then by token use on accepted work. The independent review prompt puts its fixed rules and schema before the ticket and change so providers can reuse the cached prefix. |
| AI-09 | Maintain synthetic offline prompt evaluations for contract regressions. Offline success does not establish live model quality; live comparisons require separately approved request/spending caps and do not change defaults automatically. |
| AI-11 | Maintain an outcome benchmark of synthetic coding tickets in throwaway repositories (`evals/tasks/`), graded by hidden tests, untouched-file checks and test mutants that the worker never sees, plus tasks that must stop for an owner decision, and project tasks (`tickets` in `task.json`, one reference solution per ticket under `solution/<key>/`) that run several dependent tickets under L3 project autopilot and pass only when autopilot finishes by itself with every ticket verified and the hidden tests passing. `npm run eval:outcome` self-checks every task (fails untouched, passes with its reference solution) and runs the real queue with a scripted worker, making no model calls. `-- --live` runs real Codex tickets through the queue on macOS, repeats each task (default 3) and reports pass^k, pass@1, false completions, claim-check failures, fix loops, tokens and time; `--compare` fails on lower pass^k or more false completions. Live runs use the ChatGPT allowance, are capped by `--max-trials`, and never change defaults automatically. |
| AI-13 | Show a learning ledger per Space (Spending controls, `GET /api/learning/:space[/:projectId]`) derived on read from existing records: first-time acceptance, fix-loop rate, verified tickets the owner sent back, tokens and API spend per accepted ticket and their rework share, cache hit rate for workers and the reviewer, build first-pass rate by phase, provider, model and effort, prompt size per phase, a token estimate from accepted tickets, a weekly trend and recent lesson signals. It is report-only: it never rewrites history or changes prompts, routing or gates. |
| AI-17 | When a subscription worker's result fails Peyton's schema or limit checks (invalid execution result, command list, decision review or proposed tickets), ask the same worker once more in the same run with the original prompt plus a short correction note naming what was rejected and the limits. Record it on the run (`outputRetry`, a run event, both calls' tokens). At most one retry per run, and per phase and ticket revision no more than the automatic fix attempts (two); a second malformed result fails the run as before. Paid providers never retry, because the owner approved one call. Successful runs see an unchanged prompt. |
| AI-10 | Context7 is optional, disabled by default per Space, and receives only saved library/version/questions. Cache bounded excerpts separately by Space/key, enforce durable daily/monthly request limits, count failures and make no automatic retries. Workers reuse fresh cache without hidden lookups. |

## 5. Progress, evidence and visual feedback

| ID | Requirement and acceptance condition |
| --- | --- |
| EV-01 | Show mid-task progress: current worker/model/effort, elapsed time, last update, public activity and reported steps. Persist progress; allow closing/reopening a ticket without losing it. Silence is not proof of failure. |
| EV-02 | Preserve run summaries, exact revision/build context, bounded file snapshots/diffs, source/target fingerprints, logs and available test artifacts. Label worker-reported, simulated, app-owned and real-service evidence accurately. |
| EV-03 | Support screenshot selection, paste and drop, preview and caption in tickets and deliverable review. Preserve written review feedback when attachments are saved. Uploading alone makes no AI call. |
| EV-04 | Validate image content independently on the server, strip ancillary metadata, reject unsafe paths/symlinks and cap image dimensions, file size and per-ticket storage. Six active/24 historical screenshots and 8 MiB total per ticket are the current bounds. |
| EV-05 | Supply the newest three active screenshots as image inputs to Codex, with captions and hashes. DeepSeek receives captions only and is told pixels are unavailable. Keep screenshots ticket-scoped; never send them to Context7 or every project ticket. |
| EV-06 | Preserve immutable screenshot references in deliverable reviews and old runs. Removal excludes an image from future prompts without erasing historical review evidence. |
| EV-07 | Preserve evidence when a phase is blocked or failed. A completed worker turn must not be presented as a completed ticket or independently verified claim. |
| EV-08 | Show screenshots from Peyton's own local verification runs on the ticket and in deliverable review as "What Peyton saw". Only the current ticket revision may have an inline gallery. Promote screenshots only when the run's saved project test profile explicitly scopes checks to this one ticket and its saved ticket ID/revision agree; a run belonging to a ticket alone does not establish screenshot relevance. Keep shared or unscoped app screenshots under a closed "General app check screenshots" disclosure, explicitly stating they are not tied to ticket acceptance criteria; show a plain empty state when no ticket-specific screenshots exist. Earlier revisions remain in Run history. Prioritize scoped runs, newest first within each group, and retain the combined limit of three runs and twelve images. Each image keeps its check/viewport name, pass state and reported app build; passing checks alone do not establish acceptance. Preserve run evidence in the data folder and serve inline only raster image types. Screenshots are saved before traces so traces cannot crowd them out. |

## 6. Project access and verification

| ID | Requirement and acceptance condition |
| --- | --- |
| VF-01 | Authorize folder read/write once for the exact project folder; inherit it across phases and models. Read-only assessments and text-only adapters remain read-only. Folder access does not imply broader external permissions. Refuse folders that would cover the whole Mac, the home folder itself, whole shared home folders (Documents, Desktop, Downloads), private home folders (Library, .ssh and similar), credential or Git metadata paths, or anything containing or inside Peyton's own source or workspace data. |
| VF-01a | Allow the owner to approve an additional scoped project permission while another ticket runs. Running workers retain their original permission snapshot; subsequent runs inherit active grants for that project and folder, including its ticket working copies. Adopt only an additive owner grant into queue plans that were current before approval; preserve manual pauses, stale plans, other projects and spending gates, and clear obsolete paid estimates. Never treat project-folder access as account access or external-action approval. Applying a decision to its own active ticket, replacing an existing file grant, revocation and workspace maintenance retain their safety gates. |
| VF-02 | Store scoped project capabilities with resource, allowed actions and limits. A clear approval records the grant and continues approved work in one action. It does not create credentials or an authenticated test adapter. |
| VF-03 | Support saved project test profiles for build/test commands, isolated browser checks and app-owned native smoke. Keep outputs project-local, filter credentials and preserve exact source/target/profile identity. Test commands run with credentials removed from their environment and cannot read credential stores, browser or mail profiles, iCloud copies or Peyton's workspace. Codex workers likewise receive no credential environment variables. |
| VF-04 | Browser checks use fresh sessions, bounded flows and desktop/mobile viewports where configured. Retain screenshots/traces/diagnostics and distinguish mocked responses from production behavior. |
| VF-05 | Native smoke runs through Peyton's app-owned runner with an isolated home/output directory and networking denied. A worker-shell crash or absent DISPLAY value does not establish that the Mac lacks a display. No full Xcode installation is required for supported app-owned tests. |
| VF-06 | Reuse passing native recovery evidence across Build and Verify only while revision, plan, source and build targets still match. Hand results back to the assigned worker; passing checks alone do not declare Build complete or accept a ticket. |
| VF-07 | For real-service acceptance, do not loop through mocks. Preserve an exact-build human confirmation gate when an authenticated adapter is unavailable. The owner defines each gate's service and 1–6 yes/no checks; every check must pass on the tested build. Gates configured before checks were configurable keep the original Gmail Inbox and Refresh checks. |
| VF-08 | Never alter the owner's Mac settings, mailbox state, credentials or account settings just to simulate failures. Build isolated fixtures/harnesses when feasible and state any remaining coverage gap. |
| VF-09 | Peyton manages local source snapshots for authorized project folders with a declared source manifest. Use an owned nested repository instead of a protected parent repository; preserve user-owned repositories and staged edits. Git housekeeping must not block worker implementation. |
| VF-10 | Treat worker evidence as claims. Execution results list acceptance criteria (met, not met, not checked), commands run with exit codes and files changed. Peyton compares them with its own record of the run's commands (ignoring the login-shell wrapper and the quoting it adds) and file snapshots; a claimed command that never ran or exited differently, impossible claims from read-only or text-only runs, or reporting completion with an unmet criterion fails the run and leaves the phase pending. Unconfirmed file claims are warnings. A claimed command longer than 2,000 characters is kept by its start rather than rejecting the result. |
| VF-11 | When a Codex worker with project write access reports a non-verification phase complete and the project has an enabled test profile, the phase completes only after Peyton reruns the profile's checks on the changed source. Passing exact-source checks are reused rather than repeated and also satisfy a following automated Verify phase set to complete on pass. Failed checks return to the worker with bounded failure output up to two times per phase, then the queue pauses. Projects can opt out with `checkAfterBuild: false`. |
| VF-12 | After a Codex worker changes project files in a non-verification phase, and after any post-build checks pass, an independent reviewer reads the captured change against the verbatim requirements and acceptance criteria in a fresh read-only context that excludes the builder's own summary. The verdict is derived from the findings: any unmet criterion, or a blocker/major finding that names the criterion or requirement it breaks with an input the ticket covers or ordinary input, requests changes; findings that name none are kept as follow-ups and do not block. Each later review round on the phase sees the reviewer's own earlier blocking items, checks them first, may not object to fixes it asked for, and may block only on those items or on code changed since; anything it could have raised earlier becomes a follow-up. Requested changes return to the worker with only the blocking items, up to two times per phase before the queue pauses. DeepSeek reviews when connected and within the review allowance, otherwise a read-only Codex session; the owner can choose either, or turn review off, in Spending controls. |
| VF-13 | Optional code signing after checks (`lib/code-signing.mjs`, design in `docs/design/post-check-signing.md`). The owner approves, per project and project folder, one identity from the login keychain: a valid Apple Development identity, or a local self-signed code-signing certificate (its own issuer, signed by its own key, code-signing extended key usage, fingerprint matching the identity) shown as trusted only by this Mac, one project-relative `.app` bundle and an optional entitlements file pinned by SHA-256, after reviewing the exact command and any entitlements that weaken macOS protections. When every check command passes, Peyton (never a worker or project script) copies the bundle, refusing symlinks that leave it and special files, signs the copy outside the sandbox with `/usr/bin/codesign --force --sign <SHA-1> --options runtime --timestamp=none [--entitlements]`, verifies it, keeps only the latest signed copy per project in its own data folder and runs the native smoke test against a copy of it inside the sandbox. A missing identity, a changed entitlements file or a failed sign or verify fails the check. Developer ID and installer identities, notarization, network, uploads, signing in place and any other command outside the sandbox are not available. Restoring a backup turns signing off. Setup lists Apple Development identities that are in the keychain but that macOS will not sign with, with the reason and the fix (for example the missing Apple WWDR G3 intermediate). It fills in the app bundle from the app the native checks launch, and its errors name the missing field (`identitySha1`, `bundle`). |
| VF-14 | While a ticket has unfinished work in its project folder (a build waiting for Peyton's checks or independent review, or a fix for failed checks or requested changes), the queue does not start another ticket in the same folder: that entry waits with a reason naming the ticket, and tickets with unfinished work are dispatched first. A failed claim check keeps each mismatched command claim in full (up to 4,000 characters), what it was compared as, the nearest recorded commands, and the rejected worker result, shown under Claim check details on the run. |
| VF-15 | Optional per-ticket working copies (`lib/ticket-workspace.mjs`, `lib/ticket-folder.mjs`, design in `docs/design/ticket-workspaces.md`). A project set to Separate (`isolation: 'ticket'`) gives each ticket, at its first Build, its own copy of the project folder in `<parent>/.peyton-tickets/<folder>/<ticket>` (an APFS clone on macOS), with a manifest of the copied files in Peyton's data folder. That ticket's builds, checks, independent review, live confirmation and signing use the copy, so a failed, cancelled or timed-out run never affects other tickets and the same-folder hold does not apply. Accepting the ticket applies only the files it changed (`.git`, `node_modules`, `.build`, `build`, `dist`, `DerivedData` and symlinks are never applied) after checking each project file still matches what the copy started from; otherwise nothing is written and the owner sees the files. The owner can reset an unaccepted ticket's copy (reopens its phases) or undo the latest apply of an accepted ticket when nothing later changed those files and no accepted ticket depends on it. A missing copy (for example after restoring a backup) must be reset. Shared remains the default. |
| VF-16 | When Peyton's latest checks for a ticket's current revision passed and the declared source and build targets still match them, the next worker run receives `peytonChecks` (run id, time, source and target fingerprints, native build) with an instruction not to rebuild, re-sign or re-archive the app, because a rebuild makes a new build Peyton must check again. A Peyton-owned blocker that asks for Peyton's native smoke or own checks (not only `capability_unavailable`) starts the same one-per-source app-owned recovery check run instead of waiting for the owner. |
| VF-17 | A worker result reporting more than 60 commands keeps its first 60 for the claim check and records a warning naming how many were not checked, instead of discarding the finished result. Queue entries are signed against the ticket plan and project context but not run settings (`isolation`, `runTimeLimitMinutes`, `signing`, `autonomy`, `updatedAt`), so changing those does not pause queued work; entries signed before this change still match. Starting project autopilot also resumes the project's entries that were paused only because the plan or project context changed. |
| VF-18 | One-click access to a file the owner supplied (`public/owner-file.js`, `lib/owner-files.mjs`). When a ticket's pending approval only asks to read one named file (an absolute path to a file with an extension, no folder, wildcard or hidden segment, and no action beyond reading or using it in the project), the To do list, Updates and the ticket offer "Allow Peyton to read <file>". The click saves a `file-read` grant for exactly that file: actions `read`, fixed read-only limits, its size and SHA-256, the source ticket and review, `approvedVia: one_click_file`, and a ticket history entry, without starting a new AI review; then queued work continues. Before saving, Peyton checks the file itself: a regular file, not a link or through a linked folder, at most 50 MB, inside the owner's home folder or `/Volumes`, outside hidden, credential, Git and private home folders (Library and similar) and outside Peyton's own source and data. A refused file saves nothing. Peyton never applies it by itself at any autopilot level; workers and reviews cannot propose `file-read`; backups restore it revoked like other grants. |
| AU-12 | Revise a started ticket (Ticket actions → Revise this ticket, `POST /api/tickets/:id/revise`). For a baselined ticket that is not accepted and has no active run, the owner saves a corrected title, requirements, acceptance and phases. The ticket keeps its id, dependencies, dependents, decisions and run history; the previous version is added to its revision history, the revision number increases, all phases restart (a phase that keeps its name keeps its saved worker), open queue entries are cancelled, open decision assessments are superseded, the verified stamp and blockers are cleared, and a note records the owner's reason for the next run. No AI call or decision review; nothing starts until the owner starts it. |

## 7. Persistence, privacy and recovery

| ID | Requirement and acceptance condition |
| --- | --- |
| DT-01 | Store the workspace in a local SQLite database plus external run/image files. The native app and browser share these records; replacing the application must not initialize a new empty workspace or lose history. Run activity is append-only in its own table; a run record is not rewritten for each event, and readers see a run's latest 150 events. Run status, ticket, type and start/end times are also table columns. Opening a database from before v0.23.0 moves its run events once, in one transaction; older versions cannot open the result, so downgrade by restoring a backup. |
| DT-02 | Keep connection keys local in owner-readable private settings/environment, excluded from model context, diagnostic exports, source Git and application bundles. Starting an approved worker may send selected project/task context and supported attachments to that provider. |
| DT-03 | Back up both Spaces, projects, tickets, decisions, queue history, Trash, run artifacts and active/removed screenshots. Validate checksums, paths and relationships. Save recovery data before restoring or replacing the desktop app. |
| DT-04 | Backups are plain JSON, currently bounded to 96 MiB. Credentials, provider policies/local settings, external project folders and vendor sign-in are separate from workspace backups. Old backups without newer fields remain restorable. Restoring a backup turns off each project's folder write access, automated test profile and project permissions, and records an Update asking the owner to approve them again on this Mac. |
| DT-05 | iCloud capture must deduplicate imports, preserve receipts, quarantine/report invalid inputs and avoid replay after restore. A capture creates a new project idea, not automatic ticket execution. |
| DT-06 | Record bounded rotating local diagnostics for request/workflow/queue/provider metadata. Exclude ticket text, answers, prompts, image contents, credentials and raw private provider output. Logging is on by default and the owner can turn it off; existing files still expire on schedule. |
| DT-07 | Never publish the local database, project requirements, screenshots, backups, logs, credentials or packaged applications to Peyton's public source repository. |

## 8. Releases and source publishing

| ID | Requirement and acceptance condition |
| --- | --- |
| RL-01 | Use semantic versions for releases and an independent monotonically increasing build number. PATCH is for fixes, MINOR for features while pre-1.0; unchanged restarts do not allocate another build. |
| RL-02 | Run syntax/application checks and matching offline prompt evaluations before a runtime release. Package the actual changed source, verify the signature and test the native bundle against a synthetic workspace before source publication. |
| RL-03 | `npm run release:publish` performs the required checks, secret scans and source-only commit on a fresh release branch, pushes it and opens a pull request against `main` on the approved `ross-mulcahy/peyton` repository. The owner or an agent explicitly authorized to merge does so after the macOS Validate check passes. Delegated merge authority does not grant product acceptance or external access. Documentation-only changes skip app checks and packaging but keep every other gate. Ordinary validation is local and never publishes. |
| RL-04 | Refuse publication if checks/scans fail, the scanner is missing, paths are unsafe, local credentials appear in current or historical source, source/index changes during checks, the remote is wrong, the command is not started from `main` (or its own release branch on retry), or GitHub `main` is ahead. Never force-push, merge or push to `main` directly. |
| RL-05 | Preserve uncommitted source on failure. A failed push leaves the checked commit on its release branch for a reviewed retry. Store gate reports locally outside Git. |
| RL-06 | Installing the native update remains separate from pushing source: require an idle real workspace, a verified backup and before/after history comparison. The pipeline must not interrupt running work or install over it. |
| RL-07 | Preserve MIT licensing, public setup documentation and this requirements baseline. Update source docs when scope changes; keep real project records private. |

## 9. Quality, scale and threat model

| ID | Requirement and acceptance condition |
| --- | --- |
| NF-01 | The board stays usable with at least 300 tickets and 3,000 runs. While nothing changes, polling reuses prior work rather than re-reading run history, and idle background loops do not rescan the workspace. Covered by `test/history-scale.test.mjs`. |
| NF-02 | Workspace writes are transactional and durable (SQLite WAL, synchronous FULL). A crash or power loss loses at most the in-flight request; interrupted runs are marked interrupted on the next start. |
| NF-03 | Forms have visible labels, are keyboard operable, and announce results through a status region. |
| NF-04 | New or changed tests name the requirement IDs they cover (for example `AU-08: unchanged retries stop`), so coverage can be traced from this document. |
| TM-01 | Assumed trusted: the owner, the Mac's user account, the Codex CLI and its ChatGPT sign-in, and Peyton's own source. Peyton is not designed to resist malware already running as the owner. |
| TM-02 | Untrusted input that Peyton must not obey or let widen access: web pages in any browser (blocked by host, origin, Fetch-Metadata and CSRF checks), worker output, project files and fetched documentation (data, never instructions or approval), backup and iCloud files (validated, and restored without execution authority), and screenshots. |
| TM-03 | Worker containment relies on the Codex sandbox (read-only or workspace-write on the exact project folder) and on Peyton-owned test commands running under a macOS sandbox with networking denied and credential stores unreadable. Read-only Codex can still read most files on the Mac; Work and Personal are not isolation boundaries. |
| TM-04 | Secrets never enter prompts, run records, diagnostics, backups, Git or bundles, and are not passed in child-process environments. |

## Data and requirements locations

- **This document:** Peyton's consolidated product requirements in public source Git.
- **User guide:** setup instructions, API/control details and known implementation limitations.
- **Local project records:** project brief/context/decisions and ticket requirements, acceptance criteria, baselines, revisions, questions and evidence in `data/peyton.sqlite` and referenced run/image files. These are the authoritative records for each owner's projects, not public documentation.
- **Workspace backups:** complete restorable local project/ticket records and artifacts, subject to the documented exclusions and size bound.
- **Project-folder notes:** some generated projects also have files such as `PROJECT_CONTEXT.md`. These are project-specific, may be older than saved decisions, and are not a complete requirements archive for Peyton itself.
- **Development conversation:** original discussion and rationale remain in the chat history. They have not been exported wholesale into this repository.

## Explicit limitations and deferred scope

- Claude, Claude Code, direct OpenAI API and DeepSeek coding-agent adapters are not implemented. Supported provider connections are Codex and text-only DeepSeek; Context7 supplies documentation only.
- Existing ChatGPT/Claude chat history and account memory are not imported automatically.
- Generic MCP browsing, arbitrary desktop control, live authenticated sessions and full Xcode UI automation are not provided merely by granting project access.
- Native smoke and fixture success do not establish every mouse/keyboard interaction, a live external-service connection, or unspecified production acceptance criteria.
- Live model benchmarks require explicit budgets and call limits; synthetic offline replay cannot select a cheaper model confidently by itself.
- Public hosting, multiple users, shared-workspace authentication and encrypted backup storage are outside the current baseline.

## Release acceptance checklist

1. Agreed behavior and requirements updates are reflected here and in the user guide.
2. Existing history and permissions remain intact; new tests cover meaningful changed behavior.
3. Validation, matching offline evaluations, native packaging/signature/smoke and source secret scans pass for the same unchanged tree.
4. The checked source is committed to a release branch, pushed, and opened as a pull request; the owner merges it after the Validate check passes.
5. Any local installation waits for idle, saves a verified recovery backup and proves history preservation.
6. Delivery names what is complete, what remains, the next actor, installed version/build and the release pull request. Human deliverable acceptance remains human.

## Stabilization milestone

The owner lifted the feature freeze on 13 December 2026 for scoped autonomy work,
and delegated reviewed release merges and closure of superseded/deferred drafts.
This does not accept the [stabilization milestone](STABILIZATION.md), authorize
host experiments or ticket stacking, or delegate Gmail approvals and final product
acceptance. Track merged, installed, verified and accepted status separately.
The bounded autonomy direction and current capability gap are in
[AUTONOMY.md](AUTONOMY.md). Private project evidence stays in local records.

Dispatch contention is an automatic wait, not a failed ticket. Reserve one launch
slot through authentication, working-copy preparation and evidence checks, before
an active run exists. Queue and decision/recovery pumps defer a typed busy result
without losing their plan, scope, budget or pause state, then wake automatically
when the slot becomes available. Real launch failures retain their failure gates.
The workspace is busy for backup, folder changes, deletion and shutdown while a
launch is being prepared. Owner edits and provider revocation before launch remain
possible and are rechecked after preparation, before a worker executes.

Release source policy includes the reviewed root tooling files
`.git-blame-ignore-revs`, `.prettierignore`, `.prettierrc.json`,
`eslint.config.mjs` and `tsconfig.json` by exact name. They remain subject to the
same manifest, text/binary, symlink, size, configured-credential and Gitleaks checks
as other source; unknown root configuration files remain refused.

UI stabilization: keep the board compact, with project context and lengthy autopilot reports in native disclosures. Retain active plan/approval actions. Keep completed tickets and completed/cancelled queue entries in closed history, with counts; ticket search reveals matching completed tickets. Show the newest twenty updates with older updates and desktop-alert settings under disclosures. Deliverable review keeps acceptance criteria visible, shows the latest worker and verification attempts separately (including failures), and retains earlier attempts and files in disclosures. Permission scope, costs and execution/acceptance gates remain explicit at the decision point.

Status accuracy: a Peyton-owned next step is not evidence that a worker is running. Board and chat summaries distinguish active work, queued assessments/work, paused dispatch and a stopped technical blocker. Keep the saved blocker and proposed resolution available without presenting them as active execution.

Review evidence: label worker per-criterion statements as reported claims, show unmet/unchecked criteria, and identify automated check scope, saved build and limitations separately. Opening review performs a read-only comparison of the latest current-revision check’s source/build fingerprints and saved test configuration against the current ticket working folder. Missing, running, failed, changed or unreadable evidence never becomes a current pass; earlier passing runs do not supersede a later failure. The comparison is a point-in-time observation and never approves or accepts work.

Ticket copies retain only grants currently valid for their original project folder, with the same resource, actions, limits and file fingerprint. This is a context projection; it never rewrites an approval, revives revoked/foreign/old-folder access or creates a new grant. A changed project folder requires renewed owner authorization.

Ask Peyton stays entirely within the viewport when opened from a scrolling ticket. Its own native dialog preserves focus and Escape behavior; closing chat leaves the ticket open. Preserve an unsent question across reopening and loading, isolate project histories across asynchronous responses, and label reply times. Warn when ticket records changed after an earlier reply rather than displaying history as live status. Do not automatically spend money to refresh old answers.

### Scoped native app checks (v0.47)

Peyton may finish a supported, explicitly approved signed-in app check through a
private app connector. The first operation saves one attachment (25 MB maximum)
from one already-read Inbox message starting with `[Peyton test]`, in the ticket’s
`build/peyton-checks` folder. This is a new concrete permission; older permissions
naming an owner-selected message, Save As or a particular build are not widened.
The owner reviews the implemented scope and validated build before enabling it.

An identical active permission already saved for the same project folder and
ticket must be reused automatically, even if it lacks connector execution
metadata. Derive that binding locally without rewriting the owner’s grant or
resetting its consumed operation. Preserve queue pauses, plan checks and mission
caps. A saved legacy attachment permission that the adapter cannot execute is a
Peyton-owned technical blocker, not a request for the owner to approve access
again. Report the mismatch honestly and do not silently substitute a new message
selection, build policy or save flow.

The Save As connector accepts an owner-selected newest already-read test Inbox
message rule and the ticket folder as its destination. It calls the app’s shared
Save As action with that already-chosen destination; the OS folder chooser is not
operated again. Ordinary interactive Save As retains its chooser. Native app
fixtures must exercise the linked action, and a live pass requires the real
signed app plus independent verification of the created file. Reject overwrites,
links, oversized output, malformed receipts, changed profiles and fixture/live
substitution. Keep private contents, filenames and hashes out of the saved live
report when the source permission allows only file-appearance/build evidence.

A confirmed `no-test-message` result may be retried once when the owner requests
another attempt after supplying test data. A confirmed failed-app receipt with
no output may receive one follow-up after the app is corrected. Bind each request
to the exact failed run and current validated signed app, retain every failed run
and consumed allowance, and record each additional one-operation authorization.
Reject stale requests, existing output, uncertain/interrupted outcomes and further
retry chains. A corrected validated build does not require separate build approval
under an existing current-build policy. Keep the same message rule, destination and mailbox boundaries;
hold the queue before and after the native check without restarting AI work or
accepting the ticket. Creating test mail requires separate send authorization.

A grant pinned to an older binary cannot silently authorize corrected executable
code. Offer an exact validated-target preview and preserve the original grant in
history. After the owner approves that target policy, retain the same resource
and actions, consume the original grant’s one operation, and continue without
further target approval solely for a validated rebuild. Do not reset an uncertain
operation during migration. An explicit one-off native check may run outside a
stopped AI mission; it must start no worker, leave the original mission and its
caps unchanged, and hold the queue afterward. Global/manual pause and genuine
questions, dependency, provider and access gates still apply.

The connector is bound to the project folder, ticket, revision, approved signing
certificate, bundle identifier, immutable signed build and current source/check
fingerprints. Rebuilt apps need fresh checks and the native connector fixture,
while the explicitly approved current-validated-build policy avoids a new grant
solely for an unchanged rebuild. Credentials, sign-in and private attachment
contents stay in the app. Peyton receives bounded redacted receipts and verifies
the saved file hash independently. Read flags, labels and stars must be preserved.
No mailbox mutation, arbitrary app command, arbitrary path or generic host script
is exposed. This check covers the app backend and shared attachment file writer;
it does not claim independent operation of the macOS Save dialog.

An approved check waits for sign-in readiness and resumes automatically without
Start/requeue coordination. Connection attempts are bounded and persisted. One
operation is consumed before dispatch and never silently replayed after an
uncertain result or restart. Revocation, cancellation, stale code, signature or
scope, malformed output and changed mailbox state fail closed. Global/manual
pauses, genuine owner questions, dependency, spending and acceptance gates remain.
A repaired ticket retains its original mission time/token caps while unrelated
failed tickets stay paused. No new allowance is created.
A passing app check returns evidence to the worker; it does not accept a ticket
or declare its Build phase complete by itself.
