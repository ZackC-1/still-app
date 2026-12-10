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
- Device checks require the owner's next TestFlight build.
