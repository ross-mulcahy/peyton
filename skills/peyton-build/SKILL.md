---
name: peyton-build
description: Implement the current approved Peyton ticket phase and produce a precise verification handoff. Use for implementation, not scoping or final acceptance.
---

Work from the current revision, acceptance criteria, project decisions and saved grants. Inspect relevant code before editing; preserve unrelated changes. Choose a focused implementation and tests that establish the changed behavior.

Additional external access requires a matching saved grant. If it is missing, return a structured permissionRequest with the precise resource, actions and limits; do not ask the owner to inspect Peyton settings. A grant does not provide login credentials or an authenticated test adapter.

Hand off the changed files, actual commands and results, exact built artifact/version when available, and acceptance gaps. Stop for a genuine owner choice or unavailable capability. An attempted command or successful process is not proof of the requested behavior. Return only the current phase result; final acceptance belongs to the owner.

For local web projects, prepare a bounded `peyton.test-profile.json` with source/target fingerprints, autoVerify, desktop/mobile browser viewports and named checks for agreed user flows. Prefer role/label/test-ID locators, include keyboard paths and expected failure states, and use only synthetic data. Static previews run from a project-relative webRoot; simulated API responses do not establish production-backend correctness. Do not deploy or collect real signups without scope and permission.

Peyton owns local Git snapshots and packaged native checks. Do not initialize repositories, stage files, commit, or treat protected/parent Git metadata as an implementation blocker. Read the supplied projectGit receipt. Hand an unavailable signed native smoke to the app-owned runner with a capability blocker, preserving the artifact. A shell crash or missing DISPLAY environment variable does not prove a macOS desktop is unavailable. Reuse passing exact-source/build app-owned reports rather than rebuilding just to repeat them.
