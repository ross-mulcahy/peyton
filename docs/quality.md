# Independent QA

Open project delivery and choose **Run independent QA**. This starts an isolated check and enables regression tests for this project folder on subsequent integration runs. The workspace must be idle and unpaused with writable folder access, separate ticket copies and a project-wide integration profile. This uses the local check runner and no model calls. Running URLs are excluded.

## Reading the report

- V1 measures fixture behaviour, including generated inputs that change between runs.
- V2 measures representative examples. A preserved word count cannot establish layout fidelity. Compare the public reference, reconstructed preview and native screenshot separately.
- V3 needs evidence from real accounts or services. Offline QA leaves those checks open and never signs in, sends messages or grants approvals.

The planner picks scenarios for mail, stores, CRM, accounting, SaaS and WordPress from project context and ticket titles. Each request for changes adds an explicit coverage gap linked to that ticket. An unavailable adapter, unsupported observation or skipped journey remains unverified. A build check alone cannot certify product readiness.

## How QA runs

The configured project checks run first in a disposable copy. Static web roots also receive a scripts-off check for horizontal overflow and first keyboard focus at 360 and 960 pixels. A JavaScript-only shell needs separate browser journeys.

For the supported Python mail preview and Swift renderer, the adapter replaces the fetch transport and feeds MIME messages through the product parser and sanitiser. It measures the preview in offline Chrome with the client's styles. Generated cases cover replies, receipts, newsletters, invitations, embedded images, layout and data tables, international text, attachments, malformed markup and blocked content. A withheld list variant varies its content and start number. The native comparison inserts a public example into the temporary built demo after the normal smoke test. The additional screenshot and modified smoke result are reported separately.

The public fixture is [Lee Munroe's responsive email](https://github.com/leemunroe/responsive-html-email-template) under MIT. Source identity and licence are in `lib/qa-reference.mjs`. The suite also draws on [MIME multipart structure](https://www.rfc-editor.org/rfc/rfc2046.html) and [Gmail's image controls](https://support.google.com/mail/answer/145919?hl=en). These references are pinned or linked locally. No runtime crawling occurs.

Only an explicit project QA run uses up to five approved, unchanged `.eml` files of at most 512 KiB each. Each grant, size and digest is rechecked. A separate local sandbox receives the samples via standard input. The report retains aggregate outcomes only. The sample check measures text retention, formatting and basic structural loss. Candidate builds never receive these samples. Only public or demo comparisons are captured. Validated PNG files live under the local data folder. Reports retain the last ten comparisons.

Other products can add `qa_probe.py` to their approved test profile sources. In a read-only macOS sandbox Peyton passes a JSON list of `{id,input}` items through standard input. The last output line should map scenario IDs to observed fields, for example `{"cart":{"totalCents":3797}}`. See `challenges` in `lib/quality.mjs` for supported observations. The driver should exercise application code. A driver response alone supplies V1 evidence. The expected values are computed separately by Peyton.

## Corrective work

On a project check Peyton reruns failures, groups matching findings, links active corrections and opens up to six new inbox tickets per pass. Private sample failures stay in the local report. This action neither starts a worker nor accepts a ticket. Project delivery holds for known failures and lost regressions. Independent ticket and group integration must preserve passing repeatable cases and satisfy the cases linked to those tickets. Unrelated existing failures do not block these checks. Reopening coverage after a later regression creates a linked follow-up without altering an accepted record.

