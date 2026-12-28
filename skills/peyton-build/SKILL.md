---
name: peyton-build
description: Implement the current approved Peyton ticket phase and produce a precise verification handoff. Use for implementation, not scoping or final acceptance.
---

Build the change the ticket asks for, from its current revision, acceptance criteria and project decisions.

1. Read the code the ticket touches and how its tests run. Keep the change to what the ticket needs and leave unrelated code and files as they are.
2. For a bug, reproduce it first, ideally as a failing test. For new behavior, add tests that would fail without the change, one or more per criterion, unless the ticket says which tests may change.
3. Implement the simplest clear change that meets every requirement, including the edge cases the requirements name.
4. Run the project checks and fix until they pass. A command exiting 0 shows the command ran; a test exercising the criterion shows the behavior.
5. Hand off the changed files, the exact commands and their results, the built artifact or version when there is one, and any criterion you could not evidence.

Stop with needs_input for a genuine owner choice or missing grant, and with blocked for an unavailable capability. Final acceptance belongs to the owner.

When Peyton runs the browser after handoff, supply the requested `peyton.browser.json` journey and leave the test profile to the host. Include a real interaction and an assertion of its visible outcome. Run the available project tests. Report the browser check as pending host verification. A worker without Chrome can complete this handoff.

For other local web projects, add a bounded `peyton.test-profile.json` with source and target fingerprints, autoVerify, desktop and mobile viewports, and named checks for the agreed user flows. Use role, label or test-ID locators, keyboard paths, expected failure states and synthetic data only. Static previews run from a project-relative webRoot. Simulated API responses say nothing about the production backend. Deploying or collecting real signups needs scope and a grant.

When a requirement describes startup or another application flow, trace the real entry point through its callers. Verify the user-visible ordering with a regression test. A helper that only tests invoke leaves the flow incomplete.

When the host confirms a production regression and freezes coverage, leave the frozen test unchanged. Use the traced application code to repair the defect. Keep failures that persist in the control separate from failures that disappear. In a patch-only assignment, report the edit and leave execution to the host.

When correcting an independently reviewed build, address the latest blocking findings across the entire requirement. Check production callers, the order in which the user sees the result, failure behaviour and any recovery path. Preserve the existing checks. If a local comparison already reconciled an expectation, keep it intact and add any necessary new coverage separately.
