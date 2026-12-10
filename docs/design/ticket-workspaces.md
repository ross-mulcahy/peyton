# Proposal: a separate working copy for each ticket

Status: **built** (v0.38.0): `lib/ticket-workspace.mjs`, `lib/ticket-folder.mjs`, Edit project → Where tickets work. Live benchmark on the Mac still to do (slice 4).

## Problem

Every ticket in a project edits the same folder. Only one run is active at a time, but a run that is cancelled, times out or fails leaves its half-written files behind, and the next ticket's Build and checks run on top of them. In the Gmail client test project a timed-out Build made two other tickets' checks fail (learnings L23, L24). PR 44's folder hold only covers tickets that are between Build and review; a cancelled or timed-out run is not "mid-gate", so the hold does not apply. There is also no way to undo one accepted ticket without undoing the ones after it.

## Why not git worktrees

`git worktree` needs a repository Peyton may write to. Many project folders are not repositories, some are the owner's own repositories (Peyton never touches those), and Peyton's own managed repository only tracks the declared source files (`.git/info/exclude` is `*`), so a worktree of it would be missing build files, assets and dependencies and could not run the project's checks. A plain copy works for every folder.

## Design in one paragraph

When a ticket's first editing run starts, Peyton makes a working copy of the project folder in a hidden folder beside it (`<parent>/.peyton-tickets/<folder name>/<ticket id>`) and records a manifest of the copied files (path, size, SHA-256) in its own data folder (`data/workspaces/<project id>/<ticket id>/`), where workers and checks cannot change it. Beside the project folder, not in Peyton's data folder or `~/Library`, because checks are not allowed to read those; not inside the project folder, because the project's own tools would pick the copies up; and on the same volume, so the copy can be a clone. On macOS the copy is an APFS clone (`cp -c`), which is near-instant and uses no extra disk until files change. Every run, check, claim check, review and signing for that ticket uses the working copy instead of the project folder. When the owner accepts the ticket, Peyton works out what the ticket changed (added, changed and deleted files against the manifest) and applies exactly those files to the project folder, after checking that each one is still what the ticket started from. It keeps the replaced files so that one accepted ticket can be reverted on its own.

## Rules

- **Isolation:** a failed, cancelled or timed-out run only affects its own ticket's copy. Other tickets never see unaccepted work, so a check failure belongs to the ticket that ran it.
- **What is tracked:** everything except `.git`, `node_modules`, `.build`, `build`, `dist`, `DerivedData`, `.peyton-test-output`, `.DS_Store` and symlinks. These are still copied (so builds stay warm) but never applied back. A ticket that changes `package.json` changes it in the project folder; reinstalling dependencies there is the project's own step.
- **Conflicts:** if the project folder's copy of a changed file no longer matches the manifest (another accepted ticket or the owner changed it), nothing is applied and the ticket waits for the owner with the list of files. No automatic merging in v1.
- **Applying is all-or-nothing:** replaced files are saved first, then files are written. If writing fails part-way, Peyton restores the saved files.
- **Symlinks:** applying refuses to write through a symlinked folder in the project folder.
- **Revert:** restores the saved files, but only if the project folder still holds what the ticket wrote; otherwise it lists the files that changed since and stops.
- **Dependents under L2:** a ticket whose prerequisite is verified but not accepted copies the prerequisite's working copy, so it builds on that work. It can only be accepted after its prerequisite, which keeps the applied order correct.
- **Limits:** at most 50,000 tracked files and 2 GB of tracked data; above that the ticket falls back to the shared folder with a visible note. A copy that cannot be a clone (not APFS) is a full copy and counts against the same limit.

## Data safety and migration

- Opt-in per project (`project.isolation: 'ticket'`, default `'shared'` = today's behaviour). Existing projects change nothing until the owner turns it on. After a live benchmark the default for new projects can flip.
- A ticket keeps the mode it started with (`ticket.workCopy`), so turning the setting on mid-flight never moves work that is already in the project folder.
- Backups hold the ticket's workspace record, not the copy. A restored ticket whose copy is missing is marked so and offers "Start a fresh copy"; nothing is applied from a missing copy.
- Trash keeps a deleted ticket's copy, like its runs and screenshots, so restoring it works. An accepted ticket keeps its copy: after applying, the copy's starting point moves to what was applied, so if the ticket is reopened its next acceptance applies only the new changes. Only the latest apply can be undone.
- The PR 44 folder hold stays for shared-mode projects and is skipped for isolated tickets.

## Slices

1. Core module and tests: create, change list, apply with conflict check and rollback, revert, discard. No behaviour change. (PR 47)
2. Project setting and runs: isolated tickets run, check, review and sign in their copy (`project` view with the copy's path). Shared mode untouched. (PR 48)
3. Accept applies the change list; conflict and revert UI; Trash and backup handling; reset copy.
4. Live benchmark on the Mac, then the Gmail project, then decide the default.
