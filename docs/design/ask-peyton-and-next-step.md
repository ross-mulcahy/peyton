# Proposal: "What you need to do" and Ask Peyton

Status: **design only**, waiting for the owner's approval. No code yet.

## Why

The owner should be able to open Peyton and know within a few seconds (1) whether anything needs them, (2) exactly what to click, and (3) why. Today that takes detective work. In the Gmail desktop client test project (learnings log L1 to L44, 2026-12-10 to 12-12), most of the owner's time went on working out *what Peyton was waiting for*, not on decisions only the owner could make:

- The owner pasted a raw ticket message into a chat to ask what it meant: "Blocked on Peyton: The required Apple Development signed Keychain checks need Peyton's native runner. This workspace produced a verified ad hoc check bundle." The real answer was "nothing, Peyton should run its own check". A supervisor then had to cancel the job, start a verification through the API and re-queue it (L27, L38, L42).
- To approve code signing the owner had to be told the path "Gmail project → Edit project → Code signing", then pick an identity and type a project-relative bundle path. A missing intermediate certificate made the only identity silently disappear from the list (L37, L39, L40).
- One acceptance revision that unblocked the Keychain ticket was buried in that ticket's "Questions & decisions" and had to be pointed out from outside Peyton.
- Restarts and settings changes paused 14 to 18 healthy jobs with "Review the ticket and resume explicitly", which looked like 18 things for the owner to do (L20, L35, L41).
- Five tickets in review gated most of the backlog, but nothing said which to accept first or that the rest depended on them.

The two asks are related. A chat that answers "what is expected of me?" is only as good as Peyton's own idea of what is expected, and that idea does not exist as one thing yet: it is spread over `ticket.condition`, queue `job.reason`/`waitingOn`, decision reviews, questions, guidance, live confirmation, signing and review status. So the design builds that one thing first, shows it without any AI, and then lets a chat answer from it.

Everything here is general-purpose. The Gmail project is only where the friction was observed.

## Part 1: one "next step" for every ticket (no AI)

### `nextStep(ticket)`

A new deterministic module, `lib/next-step.mjs`, turns a ticket's state into one answer:

```js
{
  owner: 'you' | 'peyton' | 'ticket' | 'nobody', // who has to act
  status: 'working' | 'needs_you' | 'waiting' | 'review' | 'done',
  headline: 'Approve code signing for this project',  // plain language, max ~80 chars
  why: 'The Keychain checks must run on a signed build. Peyton signs a copy after checks pass; workers never see the key.',
  actions: [{ id: 'open-signing', label: 'Set up code signing', kind: 'navigate' }],
  unblocks: ['PT-1A2B3', 'PT-4C5D6'],                  // tickets waiting on this step
  detail: '<the original raw reason, kept for the record>'
}
```

Rules:

- **Inputs are what Peyton already stores**: ticket status and condition, phases, unanswered questions, unresolved decision reviews, pending guidance, live confirmation, the queue job (`status`, `reason`, `waitingOn`), the latest run, prerequisites, project signing and capability approvals.
- **First matching rule wins**, in this order: something only the owner can do (question, approval, review, live check, signing/capability/spend approval) → something Peyton itself can do → waiting on another ticket → running → done. A ticket never shows two "next steps".
- **Actions are a fixed catalogue** of existing endpoints or navigation (answer question, accept/reject in review, approve revision, open signing setup, resume, start Peyton's own check, apply guidance). No new powers.
- **The raw text is never lost**: it moves to a collapsed "Details" line under the plain sentence.

### Plain-language blocker catalogue

Today the owner sees worker and queue text verbatim. A small table in `lib/next-step.mjs` maps known reason shapes to an owner, a sentence and an action. First entries, from real messages:

| Raw reason today | Owner | Plain sentence | Action |
|---|---|---|---|
| `Blocked on Peyton: … needs Peyton's native runner` / `signed build` / `run native smoke on build N` | peyton | Peyton is running its own checks for this ticket. | (automatic, see Part 3) |
| `Blocked on Peyton: app-owned verification failed. Inspect its saved report; unchanged checks will not retry automatically.` | you | Peyton's checks failed and retrying won't help until something changes. Here is the failing step: *step text*. | Open the failing check · Get guidance |
| `Peyton restarted. Review the ticket and resume explicitly.` (job never started) | peyton | Waiting its turn. | (automatic, see Part 3) |
| `The ticket plan or project context changed…` after a settings-only change | peyton | Waiting its turn. | (automatic) |
| `Run cancelled` / `Run failed or interrupted` | you | The last run stopped before finishing (*cancelled / timed out after 45 min / crashed*). | Retry · Get guidance |
| Decision review awaiting approval | you | Peyton suggests a change to this ticket: *one-line summary*. | Approve · Reject · Read the reasoning |
| Prerequisites not accepted | ticket | Waiting for *PT-X title* to be accepted. | Open PT-X |
| Review status | you | Built and checked. Your turn to try it and accept or reject. | Review deliverables |
| Live confirmation pending | you | Peyton needs you to check one thing on the real app: *step*. | Open the live check |

Unknown reasons fall back to "Peyton stopped this ticket. It said: *raw text*" with Get guidance, and are counted in the learning ledger so the catalogue can grow.

### The "What you need to do" panel

- **Top of every ticket dialog**, above the title block's metadata: the headline, the why, and the buttons. When the owner is Peyton or another ticket, it says so ("Nothing for you here. Peyton is running checks.") so the owner can stop reading.
- **Project page and the "Needs me" view become one list, "Your to-do"**: one row per owner step across tickets, sorted by how many tickets each step unblocks, so "Accept *HTML viewer* (unblocks 6 tickets)" comes before a leaf ticket. Approvals that are project-wide (code signing, a capability, a price rise) appear once, not on every ticket that needs them.
- **Board cards** show only the five status words (Working, Needs you, Waiting, Ready for review, Done) plus the headline on hover, instead of today's mix of `condition` labels and "Queue needs attention".

## Part 2: Ask Peyton (chat)

A small chat panel ("Ask Peyton") on the project page, and the same panel scoped to a ticket when opened from a ticket dialog. Typical questions: "What do you need from me?", "Why is the Keychain ticket stuck?", "What happens if I reject Star?", "Which ticket should I review first?".

### What it answers from

A **compact state summary**, built by the server, not by the model:

- The project's `Your to-do` list (Part 1) and the project's goal and autonomy level.
- For each open ticket (or only the scoped ticket plus its prerequisites and dependents): code, title, status word, `nextStep` headline and why, acceptance criteria (truncated), the last run's outcome, and open questions.
- The last ~6 chat turns.

Capped at about 8,000 input tokens; older tickets are summarised to one line. No file contents, no worker logs, no secrets: the same fields Peyton's reviewer already sees, minus the code diff. Questions about something not in the summary get "Peyton's records don't say. Open *X* to see more."

### Which model, and what it costs

- **Default: the paid reviewer provider** (DeepSeek or OpenRouter, whichever is configured, with confirmed prices), as one direct call, no tools. This reuses the guidance code path (`chooseProvider` in `lib/server/guidance.mjs`) and `billing.reviewReservation`.
- **Allowance**: chat is not per ticket, so it gets its own small allowance, **$0.25 per project per day** (setting under Spending controls, 0 turns chat off). An 8k-token question is a fraction of the reviewer's typical per-ticket cost (a whole OpenRouter review ticket cost $0.0067 on 2026-12-10), so the estimate shown under the box will normally read "under 1¢". The estimate is computed from the confirmed price before sending, like other paid calls; a price rise above 25% still needs the owner's OK under the existing rule.
- **Fallback**: read-only Codex in an empty scratch directory (no API cost, slower), as guidance does today. If neither is available, the panel says which to connect and still shows the deterministic to-do list.
- Each question is recorded as a run of type `chat` so it shows in Spending and the learning ledger.

### What it may and may not do

- The model returns `{ answer, actionIds[] }` with a JSON schema. `actionIds` must come from the `nextStep` actions already on screen for the tickets in the summary; anything else is dropped.
- Each suggested action is a button under the answer. **Clicking always opens a confirm** that says exactly what will happen ("Accept *Star*. Its 2 dependents can start."). Nothing runs from the model's output alone.
- **Never offered as chat buttons**: approving code signing, a capability, a sandbox change, a price rise, a paid allowance, or anything that spends money or widens permissions. For those the chat can only offer "Open *the setup panel*", where the owner approves as today.
- No autonomy level makes chat actions automatic.
- Chat history is stored per project (last 50 turns, in Peyton's data folder), is not sent to workers, and is included in backups like other ticket notes.

## Part 3: simplification audit

Where the flow is confusing for the owner today, and the smallest change for each. Items marked ★ remove owner work entirely rather than explaining it better.

| # | Friction (evidence) | Smallest change |
|---|---|---|
| 1 ★ | Peyton-owned blockers ("needs Peyton's native runner", "run native smoke on build N") pause the ticket and look like owner work; decision reviews then say "no change" and start nothing (L26, L27, L36, L38, L42). | When `nextStep` classifies a worker blocker as Peyton-owned, the queue starts Peyton's own verification for the current source fingerprint instead of pausing. A decision review on a Peyton-owned blocker may not end in "no change". |
| 2 ★ | Restarts and settings-only changes pause every queued job and ask for an explicit resume (L20, L35, L41). | Jobs that never started keep their place across a restart. Settings that don't change scope (isolation, run limit, signing) don't invalidate queued jobs. Starting autopilot resumes jobs it paused itself. |
| 3 | Raw worker/queue text shown as the ticket's state (owner's own message, 2026-12-12 20:22Z). | Blocker catalogue (Part 1); raw text moves under Details. |
| 4 | Code signing is three levels deep, needs a typed bundle path, and hides identities that are present but invalid (L37, L39, L40). | When a ticket needs signing, it appears in Your to-do with a direct "Set up code signing" button. Pre-fill the bundle path from the latest check's bundle. List invalid identities with the reason and the fix (for example the missing Apple WWDR G3 intermediate). Error messages name the missing field. |
| 5 | An approval that unblocks work (acceptance revision, decision review) is buried inside one ticket's Questions & decisions (Gmail thread, 2026-12-12 21:10Z). | Every pending owner approval appears in Your to-do with its own Approve/Reject buttons. |
| 6 | Several tickets in review gate the backlog; no hint which matters most (2026-12-11 14:10Z). | Your to-do sorts by "unblocks N tickets" and says so on the row. |
| 7 | A baselined ticket that turned out wrong can't be rewritten, only replaced by hand, moving dependents manually (L10, L33). | "Replace with revised ticket" on the ticket: copies it with new requirements, moves dependents, closes the old one as superseded, one confirm. |
| 8 | The ticket dialog has about 15 sections and collapsible groups; the thing to do next is not first. | Order: What you need to do → What was built (deliverables, screenshots) → Requirements → everything else under one "Details" group. |
| 9 | Four places to look for "needs me": Needs me, Updates, Inbox, Queue. | Your to-do replaces Needs me and becomes the default landing view when it has items; Updates keeps history only. |
| 10 | Vocabulary drift: condition, assessment, decision review, verified, queue needs attention. | Five owner-facing status words (Part 1) and a short glossary in the user guide; internal names stay in code. |

Out of scope here, tracked elsewhere: saving visual-test screenshots to the ticket (separate thread), the host experiment step (L43, draft PR 55), per-ticket working copies (shipped v0.38.0).

## Build plan

Each slice is one small PR; slices 1 and 2 need no AI and are useful on their own.

1. **Next step + Your to-do** (Part 1, audit items 3, 5, 6, 8, 9, 10): `lib/next-step.mjs` with a table-driven test per catalogue row using the real Gmail reasons, the ticket panel, the to-do view, board card status words. No behaviour change to queue or workers.
2. **Stop making owner work out of Peyton's work** (audit items 1, 2): queue and decision-pump changes. Changes when runs start, so it gets a live benchmark run compared with the current baseline.
3. **Ask Peyton** (Part 2): summary builder, `chat` run type, allowance setting, panel, confirm flow. Tests: summary size cap, action allow-list (a model reply naming an unlisted or permission action is dropped), provider fallback.
4. **Signing setup and ticket replacement** (audit items 4, 7).

## Decisions for the owner

1. Approve the overall direction (deterministic next step first, chat on top).
2. Chat cost: separate **$0.25 per project per day** paid allowance with Codex fallback (recommended), or Codex only (free, slower answers), or charge the scoped ticket's reviewer allowance.
3. Audit item 1 lets Peyton start its own verification run without asking when a worker says only Peyton can run the check. It runs under the same sandbox and approved signing as today. OK to make that automatic at every autonomy level?
