---
title: Pin the weekly store import formats
date: 2026-12-10
status: active
---

[Issue #622, item 8 and its amendment](https://github.com/ZackC-1/still-app/issues/622#issuecomment-7595809848) call for tests of the current publisher imports. Use synthetic files to exercise the command, the normalized CSV, the UTC SQL view and invalid exports. Record the meaning of the Chrome count in the release runbook. Handle listing impressions and views in a follow-up when sample exports are available.

Run the store-import tests, repository gates and applicable browser lanes. The script paths are visible to the browser scope check, so it runs the five fixture lanes. The change touches no packages.

## Verification

- All seven Python import tests passed. Cold review confirmed the importer stayed unchanged and added coverage for the separate report-provenance refusal.
- Lint, type checking, build and the root Node tests passed.
- The core workspace run passed 6,419 tests, with 60 skips and the macOS native harness failure reproduced on unchanged main. The remaining packages passed separately.
- Listing impressions and views are tracked in [#638](https://github.com/ZackC-1/still-app/issues/638).
