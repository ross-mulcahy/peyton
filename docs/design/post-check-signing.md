# Proposal: optional code signing after Peyton's checks

Status: **built** (v0.36.0, `lib/code-signing.mjs`). The owner chose: Apple Development only (personal use), sign a copy in Peyton's data folder, saved per-project approval.

## Problem

Peyton's checks and native smoke test run under `sandbox-exec` (`lib/verification.mjs`, `sandboxPolicy`). The policy denies reads of `~/Library/Keychains`, gives the check a throwaway `HOME`, and denies all network. That is deliberate: worker-written code must never reach the owner's credentials.

The side effect is that a check cannot use a code-signing identity from the owner's login keychain, so a macOS project (for example the Gmail desktop client) can only produce ad-hoc signed builds inside Peyton. Features that depend on a real signature, such as Keychain access groups or some entitlements, cannot be exercised by the native smoke test.

## Proposal in one paragraph

After every check in a verification run has passed, Peyton itself (not the worker and not a project script) may sign one configured build target with one identity the owner chose for this project. It runs a fixed `/usr/bin/codesign` command outside the sandbox, on a copy of the target in Peyton's own run output, then verifies the signature and, if the project has a native smoke test, re-runs it inside the sandbox against the signed copy. The owner opts in per project, per identity, per target. Nothing else runs outside the sandbox.

## Threats and how each is handled

| Threat | Handling |
| --- | --- |
| Worker or project code gets keychain access | Only `/usr/bin/codesign` runs unsandboxed, with an argv Peyton builds from saved settings. No shell, no project scripts, no `npm`/`make`/`xcodebuild` outside the sandbox. Environment is cleared except `PATH=/usr/bin:/bin`. |
| Peyton's identity endorses malicious code | This is the real risk: signing vouches for whatever the worker built. v1 allows only **Apple Development** identities (local testing trust). **Developer ID** and installer identities are refused, so a signed build is not trusted by Gatekeeper on other Macs. No notarization, no upload, no publishing. |
| Swapping the target after checks pass (TOCTOU) | Peyton copies the exact fingerprinted target (`profile.targets`) into the run's output folder, re-checks its SHA-256 against the fingerprint taken when the checks passed, and signs the copy. The project folder, which later worker runs can write, is never signed in place. |
| Path tricks | Target must be one of the test profile's targets, resolved with `realpath` inside the project folder (`confined`), no symlinks leaving it, must be a `.app` bundle. |
| Dangerous entitlements | An optional entitlements file is pinned by SHA-256 when the owner opts in and shown to them. If its content changes, signing pauses for the owner. `com.apple.security.get-task-allow` and `cs.disable-library-validation` style entitlements are flagged in the opt-in card. |
| Reading or exporting the key | Peyton never calls `security` with export, never handles the keychain password, never unlocks the keychain. macOS shows its own "codesign wants to use key" prompt; the owner's "Always Allow" for `codesign` is the boundary. |
| Network | `--timestamp=none`: no contact with Apple's timestamp server. |
| Authority surviving a restore | The signing permission is execution authority: a restored backup drops it, like L2/L3 and folder grants. |

## What is and is not allowed

Allowed:
- `codesign --force --sign <identity SHA-1> --options runtime --timestamp=none [--entitlements <pinned file>] <copy>`
- `codesign --verify --strict --deep <copy>` and reading `codesign -dv` output for the run record.
- Listing identities once, at opt-in, with `security find-identity -v -p codesigning` (names and SHA-1 only).
- Re-running the native smoke test, still sandboxed, against the signed copy.

Not allowed:
- Any other command outside the sandbox, or any project-supplied argument other than the pinned target and entitlements path.
- Developer ID Application / Installer identities (v1), notarization, `stapler`, `pkgbuild`, uploads.
- Signing when any check failed, or when the target changed since the checks.
- Signing in the project folder in place.
- Workers asking for, or Peyton auto-granting, this permission at any autonomy level.

## How the owner opts in

1. Project settings → Checks → "Sign the build after checks" (off by default).
2. Peyton lists Apple Development identities from the keychain; the owner picks one, picks the target from the test profile, and optionally an entitlements file (shown, with risky keys highlighted).
3. A review step shows exactly what will run. Approving stores `project.signing` with identity SHA-1 and name, bundle path, entitlements path and hash, and the project folder it applies to.
4. The first real signing triggers the macOS keychain prompt; the owner chooses Allow or Always Allow.
5. Every signing is recorded on the verification run: identity name and SHA-1, target SHA-256 before, cdhash after, and the verify output. Revoking the permission takes effect on the next run.

## Autonomy

Once the owner has saved the permission, signing is part of the verification step, so autopilot does not stop for it. If the identity is gone or the entitlements file no longer matches its pinned hash, the signing check fails with a message that the owner must review signing in Edit project.

## Owner decisions (2026-12-10)

Later the same day: a Mac without Xcode has no Apple Development identity, so a **local self-signed** code-signing certificate is accepted too (the owner had agreed to one for the test project). It must be self-issued, self-signed, carry the code-signing usage and match the identity's SHA-1; it is labelled "trusted only by this Mac" in the review. Apple-issued names other than Apple Development stay refused.


1. Apple Development is enough: this is for the owner's own use. Developer ID would be a separate, stricter proposal.
2. Sign a copy, kept in Peyton's data folder (`data/signed/<project id>/`, latest only), as proposed.
3. A saved per-project approval, as proposed.

## As built, differences from the proposal

- Build targets in a test profile are files, not bundles, so the bundle is named separately. Its whole tree is hashed before copying and the copy is checked against that hash.
- The signed copy is kept in Peyton's data folder (denied to sandboxed checks); a second copy goes into the sandboxed test output for the native smoke test, which uses it when the profile's native executable is inside the bundle.
