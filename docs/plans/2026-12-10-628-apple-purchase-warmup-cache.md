---
title: Move the Apple purchase warm-up cache into StillKit
date: 2026-12-10
status: active
---

# Move the Apple purchase warm-up cache into StillKit

[Issue #628 and its December 10 amendment](https://github.com/ZackC-1/still-app/issues/628#issuecomment-7595809080) define the cache contract and verification.

1. Extract the read-only cache into StillKit and exercise its state transitions with scripted and gated reads.
2. Forward the existing purchase-manager entry points to the cache, update the corresponding wiring assertions, and repair the macOS purchase-sales harness.
3. Record the testing pattern and vocabulary, and verify the package and both unsigned Debug app targets.

## Verification

- On the unchanged base, the macOS purchase-sales harness failed to compile due to missing warm-up and timing definitions.
- Frozen dependency installation, lint and type checking passed. The serial workspace suite
  passed with two workers after the first run hit two five-second timeouts under load. The core
  run passed 6,420 tests, with 60 existing skips.
- StillKit built and its full suite passed (599 tests). The cache, purchase wiring and pure
  warm-up suites also passed separately (13, 7 and 10 tests).
- The repaired native purchase-sales harness passed on macOS with all ten scenarios unchanged.
- Root Node suites passed (59 passed, one existing skip), and the workspace build passed.
- The unsigned iOS Simulator Debug and macOS Debug builds both ended with
  `** BUILD SUCCEEDED **`. No build was installed.
- Both unconfigured Playwright shards, configured, modern-sync and paid-tier fixtures passed on
  separate builds. All 41 real Firefox scenarios passed on a freshly built extension.
- Independent review found all lifecycle triggers, synchronous charge checks and ten harness states
  preserved. The purchase router, pure warm-up rules and their tests are unchanged.
- Device checks require the owner's next TestFlight build.
