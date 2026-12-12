# Still cross-surface optimization review

The app and test sources reviewed on December 2 matched `origin/main` at `abaec81f`. The estimates assume one agent familiar with the repo and working build environments. They include implementation and automated checks. Device checks are additional.

| Priority | Change | Agent time | Device or installed-browser checks |
|---|---|---:|---:|
| 1 | Close the legacy content script's settings startup race | 3–5 hours | 45–90 minutes |
| 2 | Skip the signed-out Safari popup's unused settings read | 45–90 minutes | 15–30 minutes |
| 3 | Omit the two already-inlined Apple UI assets from the app bundle | 1.5–3 hours | 20–40 minutes |

1. In `packages/core/src/content/index.ts`, modern content watches settings before hydration. Legacy content waits for settings and entitlement hydration and only then watches settings. A temporary fixture held an older On read, saved Off, and released the read. The store held Off and the page still had the active blocking class. Test both directions, delayed or failed reads, teardown and ordinary content. Preserve startup behavior before the first authoritative settings answer. Frequency in the field is unknown.
2. In `packages/ext-safari/lib/account-status.ts`, the popup reads account status and then settings before testing for an explicitly signed-out account. Return immediately on that valid signed-out reply. Keep malformed or unavailable replies distinct from sign-out. Keep the signed-in comparison and serialized channel. Verify native message counts, rapid toggles and account transitions on Mac and iPhone. The two-second visible-page poll can save up to 30 native requests per minute while signed out. Device latency improvement has not been measured.
3. The WebView loads one self-contained HTML page. The Xcode copy phases also copy the JS and CSS already in that page. Both asset bodies match the inline content in the inspected local build (952,497 bytes total). The archived 2.1.0 iOS IPA contains 859,687 redundant bytes, 470,669 compressed. Prefer omitting the assets at build output after proving they were inlined, keeping the native file URL and archive inventory checks intact. Compare the exact HTML, confirm no remaining resource references, then open onboarding and settings offline in both Apple apps.

Both shipping-entry suites, the Safari account and rapid-toggle suites, and the Chromium package navigation-rule, site-access and free-blocking permission suites passed (282 existing tests). The additional temporary fixture reproduced the legacy behavior in a controlled DOM. No installed-browser or physical-device timing was collected. A possible later experiment is to batch the three parallel settings/rules storage-key requests in the two shipping entries. Compare cold navigation timings on each engine before budgeting a production change. Maintain independent failure recovery and signed-rule admission.
