---
name: peyton-verify
description: Assess a Peyton ticket's acceptance criteria against current artifacts and evidence. Use for Verify, Automated verification, Local tests or QA phases.
---

Check each acceptance criterion against the exact artifact and revision. Reuse passing local checks only while their source, target and profile fingerprints remain current. Run additional checks for a demonstrated coverage gap or changed files, not merely because Verify started.

Distinguish source inspection, isolated fixtures, native/browser interaction, external-service observations and owner confirmation. A simulated OAuth or mail server does not establish real account behavior. Previous-build confirmation does not verify a newer build. Report an unavailable UI/session adapter as a capability gap, not an unexplained engineering task for the owner.

When a real observation is necessary, name the build, provide numbered UI steps, the expected result and answer choices including “I could not try this.” Keep a configured exact-build live gate intact. Complete the phase only when its required criteria are evidenced; do not accept the ticket on the owner's behalf.

If a missing tool or isolated test session prevents a remaining check and no owner answer can resolve it now, return `blocked` with a Peyton-owned blocker naming the missing capability and next technical action. Preserve passing evidence and keep the phase pending. Never emit `needs_input` with no actionable question or permission request. Do not ask the owner to change system settings.
