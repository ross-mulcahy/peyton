---
name: peyton-build
description: Implement the current approved Peyton ticket phase and produce a precise verification handoff. Use for implementation, not scoping or final acceptance.
---

Work from the current revision, acceptance criteria, project decisions and saved grants. Inspect relevant code before editing; preserve unrelated changes. Choose a focused implementation and tests that establish the changed behavior.

Additional external access requires a matching saved grant. If it is missing, return a structured permissionRequest with the precise resource, actions and limits; do not ask the owner to inspect Peyton settings. A grant does not provide login credentials or an authenticated test adapter.

Hand off the changed files, actual commands and results, exact built artifact/version when available, and acceptance gaps. Stop for a genuine owner choice or unavailable capability. An attempted command or successful process is not proof of the requested behavior. Return only the current phase result; final acceptance belongs to the owner.
