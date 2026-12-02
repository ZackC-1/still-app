# Preserve saved settings at startup and reduce redundant Apple work

Start from abaec81f. Use one change set and verify the shared behavior in the built extensions and the Apple web view.

1. Reproduce a legacy settings change during a held initial read in both directions. Subscribe before hydration and retain the existing guard against touching the page before hydration and after teardown.
2. Check the Safari account reply first. An explicitly signed-out popup can finish the poll immediately. Signed-in and unavailable replies must retain distinct outcomes.
3. Package the self-contained index.html in both Apple apps. Keep emitted JS and CSS available to development diagnostics and verify the packaged file inventory and exact HTML.
4. Measure the optional batched browser-storage read on realistic cached data. Change startup only if user-visible gains justify its additional failure handling.
5. Run workspace checks, installed-extension and WebKit journeys, native build checks and protected-branch CI. Record the observed results and merge.

Implementation evidence: both legacy toggle directions failed before moving the subscription. Apple diagnostics use the emitted JS and CSS as an independent reference, so the native copy phase selects index.html and the package verifier checks the exact one-file inventory and hash. A Chromium extension-page experiment with both packaged rule sets and settings measured three concurrent reads at 0.6 ms median versus 0.5 ms batched (100 alternating samples after warm-up; p95 6.3 and 8.9 ms respectively). This measures the storage operation only. Retain independent reads.

Implemented and locally verified on December 2. Both native builds packaged one byte-identical index.html and omitted 750,635 bytes per app. An iPhone simulator displayed onboarding. The full workspace tests, native StillKit suite (558), build-profile checks (48), all installed Firefox scenarios (39), and five focused WebKit popup/settings journeys passed. The unconfigured browser suite recorded 387 passes, 43 profile skips and two setup timeouts; both timed-out cases passed on retry. The release guard test executes both Xcode copy phases against fixtures including an old asset already in the app. Hosted checks and merge history are tracked in PR #601.
