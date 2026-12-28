---
name: peyton-diagnose
description: Investigate a repeated blocker or failed Peyton implementation phase. Use for debugging or diagnosing a concrete failure, not every ordinary task.
---

Start from the actual failure: the error, the failing stage, the current source and build, and what changed since the last attempt (see previousRuns and any check or review findings). Separate a code defect from missing permissions, credentials, tools, provider capacity or owner input; more reasoning effort does not create a missing capability.

Form a testable cause and reproduce it within current project access, using new evidence rather than repeating an earlier mock or question. When the fix is within this phase, apply it to the cause, not just the example input, and verify it with the project checks. Otherwise return the precise gap, who owns it and the next action.

Keep earlier failed runs and evidence as they are. State what the reproduction proves and what remains unverified. Stay within scope, the current provider and every approval or live-confirmation gate.

When the same test reaches a later assertion, identify the previous passing boundary and the first newly failing operation. Compare setup, write and read arguments with a working caller. A broken fixture can hide a second implementation defect. Keep all assertions and verify the real path after any isolated experiment.

When the host confirms a production regression and freezes coverage, leave the frozen test unchanged. Use the traced application code to repair the defect. Keep failures that persist in the control separate from failures that disappear. In a patch-only assignment, report the edit and leave execution to the host.

When a repair triggers different failures, compare their assertions to the original requirement and previously passing behavior. Separate newly exposed failures from the defect that was fixed. A controlled expectation correction belongs to Peyton's host. Preserve protected assertions and report any unresolved contradiction. Use only the latest verified checkpoint for current failure claims.
