---
title: Generate production sales admission from one source
date: 2026-12-10
status: active
---

[Issue #626](https://github.com/ZackC-1/still-app/issues/626) and its [10 December amendment](https://github.com/ZackC-1/still-app/issues/626#issuecomment-7595807736) define the scope.

1. Extract the sales list, exact version mapping, retirement rules and SQL pins to a leaf module. Bind the module to the deploy plan and include it in the immutable source archive used for offline rehearsal and apply.
2. Generate SQL and pins by replacing the exact marked text. Check drift and preserve the existing production reads.
3. Run local sales generation after each CLI version write.
4. Verify module wiring and replace duplicated test data with the canonical list.
5. Trigger the existing deploy rehearsals when the source module changes.
6. Update both runbooks and the version admission solution note.

The generator reproduced both existing production SQL statements and their pins byte for byte in the focused tests. The operation, purchase, fixed QA function and analytics rehearsal unit suites passed after the exact-commit archive included the newly bound module. Untouched macOS main reproduced the native purchase harness compile failure tracked by #628.

The detached bump rewrote exactly the expected version consumers, four admissions and two pins, and one line in each production template. All 52 operation tests passed on the scratch result. A separate drift check refused and named the intentionally changed template, then generation restored the exact original file. Both scratch worktrees were removed.

The backend suite passed 387 tests with five existing skips. Lint, type checking, build, root Node tests and release suites passed. The serial package gate passed 6,419 core tests with 60 skips and the baseline native harness failure. All remaining packages passed separately. After updating from main with #628, the repaired native harness passed on this branch. All five fixture lanes passed with their respective build settings. The first unconfigured shard passed its one retry after the earlier timeouts. The paths do not trigger the real Firefox lane. Visual reference images are unavailable locally.

Independent review verified the unchanged SQL and deploy binding. Its source-scan finding was fixed and the exact scan now finds the declarations only in the source module. The current list requires no production change. CI verifies the combined tree before merge.
