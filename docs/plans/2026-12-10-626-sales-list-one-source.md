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

Before merge, verify the scratch version bump, repository and CI gates, and an empty diff for the deploy operations directory. The current list requires no production change.
