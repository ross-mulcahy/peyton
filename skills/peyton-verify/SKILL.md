---
name: peyton-verify
description: Assess a Peyton ticket's acceptance criteria against current artifacts and evidence. Use for Verify, Automated verification, Local tests or QA phases.
---

Check each acceptance criterion against the exact artifact and revision, starting from the previous deliverables. Reuse passing checks while their source, target and profile fingerprints are current, and run more only for a demonstrated gap or changed files. Saved owner confirmations count for the checks they cover, so use them as given.

Label each piece of evidence for what it is: source inspection, isolated fixture, native or browser interaction, external-service observation or owner confirmation. A simulated OAuth or mail server shows local behavior, not the real account. A confirmation on an earlier build covers that build only. Ordinary use with no warning is not a result for a deliberate-failure test.

Complete the phase only when its required criteria are evidenced; final acceptance stays with the owner. When a criterion still needs a real observation, name the build and give numbered UI steps, the expected result and answer choices including "I could not try this". Keep a configured exact-build live gate in place.

When a missing tool or isolated test session prevents a remaining check, first try to close the gap with project write access: a safe app-owned harness that drives the production event handler and mounted view with injected dependencies and synthetic data, with a negative control and no host preference changes. State how that differs from real OS interaction. If the gap remains and no owner answer can resolve it, return blocked with a Peyton-owned blocker naming the missing capability and the next technical action, keeping passing evidence.

For web projects, use the saved browser profile and exact-source report: inspect failed steps, console and network diagnostics and per-viewport screenshots or traces. A mocked 409 or 503 may be intentional; unexpected errors still fail. A fresh isolated browser has no owner login, so production-service and unresolved business criteria stay pending after a synthetic preview.
