---
title: Faster sync completed and ready for browser QA
status: completed
created: 2026-10-15
completed: 2026-10-15
source: codex-personal
intended_receiver: owner-qa
---

# Completed faster sync handoff

The requested implementation, main merge, sandbox activation, QA packaging and final automated
validation are complete. No GitHub approval or automated campaign is pending.

## Source and workspace

- Faster-sync PR440 merged as `d1c61f75fc439615c5259c9617f3a36cb22c0534`, 27/27 checks passed.
- Capacity follow-up PR441 merged as `3f230c80ee508bdbd7d675f7c09103dc36f02827`, 10/10 checks passed.
  Its squash tree matched the tested head. This backend-only fix requires no replacement client.
- Source worktree `/private/tmp/still-sync-notifications-20261015` is clean, detached at 3f230c80.
- Root branch `feat/v3-build-core-seam-20261007` and unrelated untracked `.agents/`, `.claude/skills/`,
  Apple `xcshareddata/`, the October7 core-import plan and `skills-lock.json` were preserved.
- This archived handoff and the capacity solution document are task-owned local documentation;
  operational campaign and packaged artifacts remain local ignored build files.

## Activation and final verification

Migration0023 run38700501086, .361 admission run38742614276, read-only readiness run38748381784 and
final eight-route QA deployment run38756716791 all succeeded. The final closing receipt verified
zero issues and preservation of ordinary functions and other baseline state. Policy revision9
admits .361 while preserving earlier QA and Apple entries. Pro offer is enabled; no purchase occurred.

All 18 final live scenarios passed in two independent authenticated Chrome profiles, plus reload
persistence, 12-second stability and baseline restoration. Single-edit median was1989.5ms versus
5853ms before notifications; observed range1633–2742ms. Offline recovery, withheld-notification HTTP
fallback and WebSocket rejoin passed. A 180-second observer counted42 hints per peer and zero HTTP
errors. Twenty capacity snapshots showed settings-writer idle peak4, compared with earlier6→29;
final bounded database/function error checks were empty. Prior failures and instrumentation fixes
remain recorded rather than overwritten.

Broader evidence includes unit/lint/typecheck/build, browser fixtures,582 Deno tests,489 StillKit
tests, real PostgreSQL/Realtime proofs and exact iOS simulator launch. These do not constitute signed
physical-device acceptance. See the complete report and evidence index below.

## QA delivery and remaining human validation

Report: `docs/build/v31-owner-qa-20261008/automation-sync-20261015/README.md`.
Package: `docs/build/v31-owner-qa-20261008/successor-delivery-2.1.1.361-20261015/Still-QA-2.1.1.361-build-handoff.zip`.
SHA256: `c2424a598ff6ef51594fbae03499404e077e64d25284d1eec0d71c5d3cbcc976`.
The unchanged package contains125 artifact files/133 ZIP entries for six surfaces. Native marketing
version/build is2.1.0(10). Firefox/native artifacts are unsigned; no physical-device IPA or store
submission is claimed. Physical Apple/Safari and Firefox Android acceptance remain manual gates.

Both `still-qa-sync361-1` and `still-qa-sync361-2` retain their independent QA-A sign-in and five
blocking controls on. Analytics preferences were untouched. Network/notification fault injection
was restored. No test process or observer remains running. Preserve owner QA answers and frozen
packages; do not rerun credential-transfer helpers.

Reusable capacity learning:
`docs/solutions/architecture-patterns/budget-idle-postgres-connections-across-edge-instances.md`.
Canonical tracker: `sync-realtime-20261015`, completed.

Code review: skipped (ce-code-review unavailable). Automatic approval review rejected external
Claude source export before launch; no alternate route was attempted. Inline review and automated
proof completed; independent-review coverage is not claimed. Mem0 quota was unavailable; repository
evidence is authoritative and the memory worker was left untouched.
