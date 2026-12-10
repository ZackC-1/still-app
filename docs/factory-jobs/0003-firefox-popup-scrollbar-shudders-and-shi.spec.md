---
title: Steady Firefox popup when a site section opens - Plan
type: fix
date: 2026-12-10
issue: https://github.com/ZackC-1/still-app/issues/580
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Steady Firefox popup when a site section opens - Plan

## Goal Capsule

- **Objective:** In the Firefox toolbar popup, opening, closing or switching a site section no longer makes the content jump sideways or the scrollbar shudder, whatever scrollbar setting the computer uses.
- **Means:** Reserve the scrollbar's room on the popup document, in the Firefox build only (KTD1, KTD2), proved in a real Firefox toolbar popup with space-taking scrollbars (KTD3).
- **Authority, highest first:** the owner's notes for this job, issue #580 and its comment, the owner rulings recorded in `packages/core/src/ui/v3/DesktopPopup.svelte` and the product truths in `AGENTS.md`, then this plan.
- **Execution profile:** one pull request, units in order U1, U2, U3. U1's failing test comes before any fix.
- **Who finishes:** the factory's build step implements and verifies; the owner approves the pull request. Building and uploading a new Firefox package to Firefox Add-ons stays with the owner and is outside this work.
- **Stop conditions:**
  - The U2 control shows that the root rule has no effect in Firefox's popup. Stop and report the measurements: every other fix changes what people see in a different way, and the owner chooses among them.
  - The fix turns out to need a shared stylesheet or component that changes the Chrome, Safari or Apple app web view bundles. Stop and report.
  - Any change would bring back a scroll box inside the popup or stop the popup growing to fit (R4). Stop and report.
  - No Firefox preference produces space-taking scrollbars in the test Firefox, so U1 cannot prove its precondition. Report it; never weaken the precondition to get a pass.

---

## Product Contract

### Summary

Make the Firefox popup keep the room for its scrollbar at all times, so a scrollbar that appears or disappears while a site section opens can no longer narrow or widen the content. The change applies only to the Firefox build. A real-Firefox test with space-taking scrollbars reproduces the 15px shift first and then proves it gone.

### Problem Frame

The owner found during 3.0 release testing (QA reference ISS-0042) that expanding a site section in the Firefox desktop popup makes the scrollbar shudder and the content move sideways, every time. On 3 Dec, in the packaged Firefox 3.0.1 toolbar popup at a 16px default font, opening YouTube, Instagram or Facebook moved the section button's right edge from 292px to 277px, and closing it moved the edge back. The popup stayed 380px wide and the button's left edge stayed at 68px. At a 24px default font the right edge stayed at 277px through all six transitions.

The numbers fit a 15px scrollbar that takes its room out of the popup's width. With the compact tokens (12px app padding, 12px row padding, 32px icon, 12px gap, 52px switch) the button runs from 68px to 292px in a 380px column, and to 277px in a 365px column. Firefox sizes a toolbar popup to its content up to about 600px tall, then scrolls the document. At 16px the closed popup fits and the open one does not, so the scrollbar comes and goes with the section. At 24px the popup is already too tall when closed, so the scrollbar is always there and nothing moves. Firefox takes a visible scrollbar's room out of the popup's width rather than adding it to the popup (w3c/webextensions issue 1120), which is why the column narrows while the popup stays 380px wide. The shudder is most likely the 220ms open animation (`.service-options` in `packages/core/src/ui/v3/design/tokens/components.css`) crossing the height limit, and the panel's resize lagging the growing content, so the scrollbar flashes on and off mid-animation and the text reflows each time.

The issue body guessed the cause was the site list's own scroll box. That box was removed on 21 Oct (the grow-to-fit ruling), and the shift remains. The real-Firefox test added on 2 Dec (`tests/firefox/popup-expansion.spec.ts`) measures only the popup panel's outer size, which never changes, so it passes with the bug present.

### Requirements

**A steady popup (Firefox desktop, space-taking scrollbars)**

- R1. Opening, closing, or switching directly between the YouTube, Instagram and Facebook sections leaves the content column's width, the scrollbar's track position, and every site button's left and right edges unchanged at every animation frame, at normal and larger text sizes.
- R2. A popup that opens with a remembered expanded section lays out at the same width as one that opens with every section closed.
- R3. On systems with floating (overlay) scrollbars the popup looks and lays out exactly as it does today.

**Rulings and contracts kept**

- R4. The popup still grows to fit an open site, nothing inside `.still-ui` ever scrolls, and past Firefox's height limit the document scrolls; every row stays reachable (owner rulings recorded in `packages/core/src/ui/v3/DesktopPopup.svelte`).
- R5. No control is cut off or pushed past the visible edge, nothing scrolls sideways, and keyboard order, screen-reader names, light and dark appearance, and reduced-motion behavior are unchanged.
- R6. The popup's width rules stay as they are: a pixel width through the shared token, the `max-inline-size: 100%` clamp, and no viewport units in any popup component (`packages/ext-chromium/lib/__tests__/popup-width.test.ts`).

**Scope**

- R7. The Chrome popup, the Safari popups, every settings and first-run page, and the Apple app web view are unchanged: their built bundles stay byte-identical.

### Success Criteria

- Repeating the owner's 3 Dec measurement in a packaged Firefox build gives the same site-button right edge before and after expanding each of YouTube, Instagram and Facebook, at a 16px and a 24px default font.
- The owner sees no shudder while a section opens or closes.

### Scope Boundaries

- Not changed: which controls the popup shows, the popup's own width setting, the open and close animation, and the Safari and Chrome popups.
- Not built: hiding the scrollbar or making it thin. Both are one-line alternatives recorded under Assumptions for the owner; neither is needed to stop the movement.
- Not built: a measured, script-sized width that widens the popup by exactly the scrollbar's room. It would keep the full 380px column on every system but adds runtime measurement to every popup open for a cosmetic gain. Evidence that would change this: the owner rejecting the reserved strip described under Assumptions.
- Not built: a Firefox for Android test. Android is deferred from release copy, and its overlay scrollbars reserve no room (Assumptions).

#### Deferred to Follow-Up Work

- Whether the Chrome popup shows a related jump on systems with space-taking scrollbars. Chrome adds the scrollbar's room to the popup's width instead, so its symptom, if any, would be the popup widening when it passes 600px. Not reported; a separate issue if seen.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Reserve the scrollbar's room on the popup document's root with `scrollbar-gutter: stable`.** This is the standard property for exactly this problem: the room is kept whether or not the document currently scrolls, so a scrollbar appearing mid-animation changes nothing in the layout. Overlay scrollbars take no room, so it reserves nothing on those systems (R3). The issue expects a steady scrollbar, not a missing one, and a visible scrollbar is the only cue that rows sit below the fold of a popup that has grown past its limit, so hiding it was rejected. `scrollbar-gutter: stable both-edges` was rejected because it reserves twice the room. Firefox has supported `scrollbar-gutter` since version 97; the extension requires Firefox 140.
- KTD2. **Set it only in the Firefox build, from the popup entry `packages/ext-chromium/entrypoints/popup/main.ts`, behind the build-time `import.meta.env.FIREFOX` condition and before `mount`.** Only Firefox takes the scrollbar's room out of the popup's width, and the request excludes Chrome and Safari. The condition folds away in the Chrome build, as the existing Firefox-only email-permission branch in the same file already does, so the Chrome bundle stays byte-identical (R7). Setting the root element's inline style synchronously before mount means the first layout already has the room reserved, so opening the popup never shows a one-time shift. Other places were rejected: `packages/core/src/ui/tokens.css` reaches every host; a style block in `PopupApp.svelte` or `DesktopPopup.svelte` changes the Chrome bundle (Svelte's scoped class name comes from the style text) and cannot reach the root without `:global`; a Firefox-only stylesheet loaded through a dynamic import arrives after the first layout. Nothing else rewrites the root's inline style wholesale (`packages/core/src/ui/v3/text-scale.ts` uses `setProperty` and `removeProperty` for `--text-scale`), so the declaration is not clobbered.
- KTD3. **Prove the fix in the real Firefox toolbar popup, with space-taking scrollbars forced by the `ui.useOverlayScrollbars` preference, measured at every animation frame.** `ui.useOverlayScrollbars` is a Firefox look-and-feel override: 0 forces classic scrollbars that take room, 1 forces overlay scrollbars. The test proves its own preconditions (a space-taking scrollbar exists, and the open popup crosses the height limit while the closed one does not) and fails loudly when either is missing, because a Firefox test that cannot see the bug passes for nothing (`docs/solutions/design-patterns/follow-system-text-size-with-a-measured-css-ratio.md` records a vacuous Firefox test of exactly this kind). After the fix, a control case removes the rule at runtime and must see the shift come back. That makes one green run evidence of both the bug and the fix, which matters if the build environment cannot run Firefox and the proof has to come from the pull request's Firefox check.
- KTD4. **Pin the rule with a source-text guard in `packages/ext-chromium/lib/__tests__/popup-width.test.ts`.** The real-Firefox lane is optional and not among the factory's checks; the vitest suite runs in every factory check and in the required CI job. The guard keeps the Firefox-only rule from being dropped or moved out from under the Firefox condition. This follows `docs/solutions/conventions/codify-cross-platform-visual-contract-in-tests.md`, which pins visual rules as file-content tests written failing first.

### High-Level Technical Design

What the content column does as a section opens, before and after the fix, on a system with space-taking scrollbars at a 16px default font:

```mermaid
flowchart TB
  A[Section closed: popup under 600px, no scrollbar] --> B[Click: 220ms open animation starts]
  B --> C{Content passes the panel height}
  C -->|today| D[Scrollbar appears and takes about 15px of the 380px width]
  D --> E[Column narrows to 365px and text reflows; repeats while the panel resize lags]
  C -->|with KTD1| F[Scrollbar draws inside room that was already reserved]
  F --> G[Column width and button edges unchanged]
```

### Assumptions

These are unconfirmed bets. The tests in U1 and U2 confirm or refute the technical ones.

- The cause is a space-taking scrollbar entering when the grown popup passes Firefox's height limit, plus brief overflow while the panel resize lags the open animation. This rests on the code, the owner's numbers and w3c/webextensions issue 1120; U1 reproduces it.
- On systems with space-taking scrollbars the closed popup will show the open-state column: about 15px narrower, with a strip of the popup's own background at the right edge. That is the look the popup already has whenever a section is open, and at a 24px font always, so no new look is introduced. If Firefox instead widens the popup to fit the reserved room, the column stays 380px and the popup is about 15px wider. Either outcome meets R1; the build records which one happened, with pictures. The owner has not ruled on this trade-off. The alternatives are one-line changes: `scrollbar-width: none` keeps the full width but shows no scrollbar at all, and adding `scrollbar-width: thin` to the reserved room roughly halves the strip with a narrower scrollbar.
- Firefox applies the root element's `scrollbar-gutter` to the popup's own viewport scrollbar, as the CSS specification describes. The U2 control proves it in the toolbar popup.
- `ui.useOverlayScrollbars` takes effect in the headless Firefox on macOS and on the Ubuntu runner. If it does not, the platform preferences `widget.gtk.overlay-scrollbars.enabled` (Linux) or `widget.windows.overlay-scrollbars.enabled` (Windows) are tried, and the solution note records the one that worked.
- Firefox for Android receives the same rule, since one package serves both. Its overlay scrollbars reserve no room, so nothing visible changes there. It is not tested.
- The rule is gated on the Firefox build alone, not on the V3 settings condition, so the shipped 3.x Firefox package gets it whichever settings flags it was built with.
- Removing the width change also removes the shudder. What may remain is the scrollbar thumb flashing inside its reserved track while the panel catches up. U1's per-frame overflow record shows whether that happens, and the owner judges it before merge (Open Questions).

### Sources and Research

- Firefox takes a visible scrollbar's room out of an action popup's width, while Chrome and Safari add it to the popup: https://github.com/w3c/webextensions/issues/1120 (Oct 2026). This explains why the owner saw a fixed 380px popup with a narrower column, and why the fix is Firefox-only (KTD2).
- Firefox sizes a popup from the preferred width of `<body>` and grows it to at most 800 by 600 pixels: MDN, "Popups" (`mozilla/add-ons/webextensions/user_interface/popups`).
- `ui.useOverlayScrollbars` is honored as a look-and-feel override: Mozilla bug 868396.
- Earlier work on this defect: `docs/plans/2026-10-14-1402-fix-owner-qa-remediation-plan.md` requirement R8 and unit U4 scenario 4 (Firefox scrollbar position stable across animation frames and scrollbar settings; the Safari half was built), and `docs/plans/2026-12-02-funnel-and-responsiveness.md` item 3 (added `tests/firefox/popup-expansion.spec.ts`, which measures the panel only).
- Safari Mac already reserves the room on its own outer wrapper: `.popup.desktop-popup` in `packages/ext-safari/entrypoints/popup/SafariV3Popup.svelte` uses `scrollbar-gutter: stable`.
- Lane setup and failure triage: `docs/solutions/integration-issues/firefox-159-reads-bidi-system-access-only-from-the-environment.md`. Bundle comparison: `scripts/bundles/identity.mjs` and `docs/solutions/conventions/add-paid-only-code-without-changing-shipped-bundles.md`.

---

## Implementation Units

### U1. Reproduce the sideways shift in the real Firefox toolbar popup

- **Goal:** A real-Firefox test that fails on current `main` because the site buttons move by the scrollbar's width when a section opens.
- **Requirements:** R1, R2, R3, R4, R5.
- **Dependencies:** none.
- **Files:**
  - Modify: `tests/firefox/popup-expansion.spec.ts`
  - Modify, only if a helper is shared: `tests/firefox/_qa-capture.ts`
  - What this seam catches: real Firefox layout, real popup sizing and real scrollbars. What it misses: it runs only where Firefox is installed (locally, or in the optional "Real Firefox lane" check), not in the factory's checks.
- **Approach:**
  1. Keep the existing 16px and 24px cases as they are.
  2. Add the file-level skips that `tests/firefox/text-scale.spec.ts` uses: no Firefox found, or no Firefox build. A skipped run is never evidence for this plan.
  3. Start Firefox with `font.size.variable.x-western` and `ui.useOverlayScrollbars` (KTD3), open the toolbar popup, and take a baseline with every section closed.
  4. For each transition, sample the popup document's geometry on every animation frame, from the click until the animations finish and the panel size has stopped changing for a few frames. Sample in the popup's own window through `browser.extension.getViews({type:"popup"})[0]`, as the existing cases do.
  5. Measure per sample: `window.innerWidth` (the panel width), `document.documentElement.clientWidth` (the column after scrollbar room), the left and right edges of each `button.expander` (select by `aria-controls="site-<service>-panel"`), the right edge of `.app`, `scrollWidth` against `clientWidth`, and whether the document overflows vertically (`scrollHeight` greater than `clientHeight`), which is when Firefox draws the scrollbar.
  6. Compare every sample with the baseline, allowing 0.5px. Report the first frame that differs, with both values, so the failure reads like the owner's 292 to 277 measurement.
  7. Font sizes: the smallest size at which the closed popup fits and the open one overflows (expected 16px; the builder confirms it in the test environment and records it), plus 22px, 24px and 32px for the design file's 1.35x, 1.5x and 2x scales. At 24px and 32px the popup is always over the limit, matching the owner's second observation.
- **Execution note:** Run U1 against current `main` before writing any fix and keep the failing output. If Firefox cannot start in the build environment, record the exact error and continue; the Verification Contract says where the proof then comes from.
- **Patterns to follow:** `tests/firefox/popup-expansion.spec.ts` (opening the popup, reaching its document, waiting for animations); `tests/firefox/text-scale.spec.ts` (skips, preferences passed to `StillFirefox.start`).
- **Test scenarios:**
  - Precondition: with `ui.useOverlayScrollbars` at 0 and a section open past the limit, `innerWidth - clientWidth` is greater than 0. When it is 0, the test fails with a message naming the preference, never passes.
  - Precondition, crossing size only: with every section closed the document does not overflow, and with YouTube open it does.
  - Covers R1. Space-taking scrollbars, crossing size: open YouTube, then close it. Every sample keeps the baseline column width and button edges. Fails on current `main`, with the right edges moving by about 15px.
  - Covers R1. The same for Instagram and for Facebook.
  - Covers R1. Open YouTube, then open Instagram directly (one section closes while the other opens), then Facebook, then close Facebook. Every sample matches the baseline.
  - Covers R2. Leave YouTube open, close the popup, reopen it: it opens expanded from the remembered section, and its column width and button edges equal the closed baseline from a fresh open.
  - Covers R1. 22px, 24px and 32px: open and close each site; every sample matches. At 24px and 32px this passes even before the fix (the scrollbar is always present) and is kept as regression coverage. At 22px it fails before the fix if that size also crosses the limit.
  - Covers R3. `ui.useOverlayScrollbars` at 1, crossing size: `innerWidth - clientWidth` is 0 in every state and every sample matches the baseline.
  - Scrollbar flicker record: for each crossing-size transition with space-taking scrollbars, count how many times the vertical-overflow state flips and include the counts in the test output. Not asserted: one flip is the expected crossing of the height limit, and extra flips come from the panel's resize lagging the animation, which the planned fix does not change. The counts are the evidence for the flicker merge gate under Open Questions.
  - Covers R4, R5. In every case above: no element matching `.still-ui, .still-ui *` scrolls vertically, the panel's width never changes, its height does not shrink on opening, `scrollWidth` never exceeds `clientWidth`, each site's switch ends inside `clientWidth`, and the open section's rows are present.
- **Verification:** On current `main` the space-taking crossing-size cases fail with the button edges moving by the scrollbar's width, and the precondition, overlay and 24px and 32px cases pass.

### U2. Reserve the scrollbar's room in the Firefox popup

- **Goal:** The Firefox popup keeps its scrollbar's room at all times, so U1 passes, and a guard and a control keep it that way.
- **Requirements:** R1, R2, R3, R6, R7 (KTD1, KTD2, KTD4).
- **Dependencies:** U1.
- **Files:**
  - Modify: `packages/ext-chromium/entrypoints/popup/main.ts`
  - Test: `packages/ext-chromium/lib/__tests__/popup-width.test.ts`. What it catches: the Firefox-only rule being removed or moved out of the Firefox condition, in every factory check. What it misses: whether Firefox honors the rule, which U1 and the control prove.
  - Modify: `tests/firefox/popup-expansion.spec.ts` (the control case)
- **Approach:**
  1. Add the guard first and see it fail.
  2. In `main.ts`, inside an `import.meta.env.FIREFOX` branch placed before `mount`, set `scrollbar-gutter: stable` on `document.documentElement`, with a short comment saying why (Firefox takes a space-taking scrollbar's room out of the popup's width; issue #580).
  3. Add the control case to the Firefox spec.
  4. Change nothing in `PopupApp.svelte`, `DesktopPopup.svelte`, `tokens.css` or `text-scale.ts`, including comments, so the shared bundles stay byte-identical (R7).
- **Patterns to follow:** the Firefox-only `watchEmailPermissionNotice` branch in `main.ts`; the comment-stripping and source-reading style of `popup-width.test.ts`.
- **Test scenarios:**
  - Guard: `main.ts` sets the root's `scrollbar-gutter` to `stable` inside an `import.meta.env.FIREFOX` condition, before the `mount(` call.
  - Guard, checked by hand once: deleting the line, or moving it out of the Firefox condition, makes the guard fail. Record the result in the pull request.
  - Covers R1, R2. Every U1 case now passes, including the space-taking crossing-size cases that failed in U1.
  - Control: in the space-taking crossing-size session, set the popup root's `scrollbar-gutter` back to `auto` at runtime, take a new closed baseline, open YouTube, and require the button's right edge to move left by the scrollbar's width (greater than 0). Restore the rule and require the next open and close to match the baseline again. If the shift does not come back, the rule is not what keeps the popup steady: stop (Goal Capsule).
  - Covers R6. The existing `popup-width.test.ts` assertions still pass unchanged.
- **Verification:** U1 and the control pass in a real Firefox. The guard fails without the line and passes with it. The bundle comparison in the Verification Contract shows the Chrome, Safari and app web view bundles unchanged.

### U3. Record the learning

- **Goal:** A solution note so the next person to touch the popup's width or scrolling knows why the Firefox build reserves the scrollbar's room and how to test it.
- **Requirements:** supports R1 and R7 over time.
- **Dependencies:** U2, and the verification evidence.
- **Files:**
  - Create: `docs/solutions/ui-bugs/firefox-popup-takes-scrollbar-room-from-its-width.md` (no existing note covers scrollbars or this shift)
- **Approach:** Follow `docs/solutions/README.md`. Write it only from verified results: the symptom with the owner's numbers, the cause (w3c/webextensions issue 1120), the fix and why it is Firefox-only, the preference that produced space-taking scrollbars in each environment that ran, which popup-sizing outcome Firefox showed (wider popup, or narrower column in every state), and the control-case technique. Leave out anything not observed.
- **Test expectation:** none -- documentation only.
- **Verification:** The note names the files and tests that prove it and contains no speculation or status.

---

## Verification Contract

The factory's checks, in its order, after the build:

| Check | Command | What it shows here |
|---|---|---|
| website | `pnpm build:website && pnpm test:website` | Unaffected; must stay green |
| lint | `pnpm lint` | The spec and entry changes are clean |
| typecheck | `pnpm typecheck` | The spec and entry changes type-check |
| registry | `node scripts/registry/generate.mjs --check && pnpm --filter @still/core exec vitest run src/storage/__tests__/registry-swift-parity.test.ts` | Unaffected; must stay green |
| test | `pnpm -r --workspace-concurrency=1 --if-present test` | Includes the U2 guard in `popup-width.test.ts` |
| harness | `node --test tests/visual/run.test.mjs tests/visual/real/inputs.test.mjs tests/visual/real/frames.test.mjs tests/visual/app/gallery-coverage.test.mjs tests/visual/reference/capture.test.mjs scripts/qa/paid-tier-extension.test.mjs` | Unaffected; must stay green |
| release | `pnpm test:release` | Unaffected; must stay green |
| build | `pnpm build` | Every package still builds |
| e2e | `pnpm exec playwright test --project=fixtures` | Chromium popup layout tests (`popup-site-list.spec.ts`, `text-scale.spec.ts`, `popup-canvas-insets.spec.ts`) still pass; Chrome is unchanged |

Checks this plan adds, because the factory's checks never run a real Firefox:

- **Real Firefox:** `pnpm --filter @still/ext-chromium build:firefox`, then `pnpm test:firefox` (the whole lane, so the other popup and settings scenarios are seen too). U1's red run on current `main` and the green run after U2 both go in the pull request.
- **If Firefox cannot start in the build environment** (no binary, or the local debugging port is blocked): do not stop. Record the exact error, finish U2 and U3 with the guard and all factory checks green, and say in the pull request that the real-Firefox proof is the "Real Firefox lane" check on the pull request. That workflow (`.github/workflows/firefox-real-lane.yml`) runs because the change touches `tests/firefox/**` and `packages/ext-chromium/**`. Because of the U2 control, one green lane run proves both that the shift reproduces without the rule and that the rule removes it. The lane is not a required check, so a green lane on the pull request's last commit is a gate on approval. If the lane fails at a U1 precondition (the runner's Firefox shows no space-taking scrollbar), adjust the preferences per Assumptions; never relax the precondition.
- **Bundle identity:** in one checkout, take `node scripts/bundles/identity.mjs snapshot` on the base commit and again after the change, for the default build and for the store-shaped build (`--env VITE_SUPABASE_URL=https://still-audit.invalid --env VITE_SUPABASE_ANON_KEY=public-audit-placeholder`, once with and once without `--env VITE_MODERN_SETTINGS_SYNC_ENABLED=true`), then `diff`. Expected: Chrome, Safari and the app web view byte-identical, and Firefox different only in the popup entry's script.
- **Scrollbar flicker evidence:** U1's vertical-overflow flip counts for each crossing-size transition with space-taking scrollbars, before and after U2, in the pull request.
- **Pictures:** before and after captures of the real toolbar popup (`FirefoxChrome.snapshotPopup` in `tests/firefox/_qa-capture.ts`), closed and with YouTube open, at the crossing size with space-taking scrollbars, in light and dark, plus one with overlay scrollbars. The before set may come from the base build or from the control state. These show the owner the reserved strip, or the wider popup, described under Assumptions.

How the work follows the design rules: the popup keeps its 380px reference width setting and every width rule (R6). On systems with space-taking scrollbars the column matches the width the popup already shows whenever a section is open. The reserved room paints with the page's own `--surface` background, which the light and dark pictures confirm. Text scales 1, 1.35, 1.5 and 2 are covered by the 16px, 22px, 24px and 32px cases in U1. Keyboard order, screen-reader names and reduced motion are untouched because no markup or animation changes. `design.md` asks for Firefox rendering to carry its own platform evidence, and the real-Firefox runs and pictures are that evidence. Per the general design rules, nothing scrolls sideways (asserted in U1), and the fix is one declaration with no new component.

After merge, a human check that stays with the owner: in a packaged Firefox build on the owner's computer, repeat the 3 Dec measurement at 16px and 24px, and watch several opens and closes for any remaining flicker.

---

## Definition of Done

- U1's space-taking crossing-size cases failed on current `main` (locally, or as stated in the pull request when Firefox could not start) and pass after U2.
- The U2 control passes: removing the rule at runtime brings the shift back.
- The U2 guard is in place and was seen to fail without the rule.
- Every factory check in the Verification Contract passes.
- A real-Firefox lane run is green, locally or on the pull request's last commit.
- The bundle comparison shows Chrome, Safari and the app web view unchanged.
- The pull request carries the before and after pictures and the overflow flip counts, and states which popup-sizing outcome Firefox showed.
- The U3 note is written from verified results.
- No abandoned attempts, temporary logging or unused helpers remain in the diff.

---

## Risks and Rollback

| Risk | What catches it | Response |
|---|---|---|
| Firefox ignores the root's `scrollbar-gutter` in toolbar popups | The U2 control | Stop and report (Goal Capsule) |
| The test Firefox never shows space-taking scrollbars, so the test proves nothing | U1 precondition | Try the platform preferences; never relax the precondition |
| Per-frame sampling is flaky because the panel resizes asynchronously | Repeated lane runs | Sample until the panel size is stable for several frames; keep the 0.5px tolerance; do not add retries |
| The build environment cannot run Firefox | U1 execution note | Proof from the pull request's Firefox lane, as the Verification Contract describes |
| The reserved strip on space-taking-scrollbar systems is unwelcome | Owner review of the pictures | Swap to an alternative under Assumptions in one line |

Rollback is a revert of one conditional line in `main.ts` with its guard and tests. No permissions, stored data, server code or store listings change.

---

## Open Questions

- Gate on merging, not blocking the build: the owner confirms from the pull request's pictures that the reserved strip (or the slightly wider popup) on systems with space-taking scrollbars is acceptable, or picks one of the alternatives under Assumptions.
- Gate on merging, not blocking the build: if U1's record shows the vertical-overflow state still flipping more than once in a transition after U2 (the scrollbar thumb flashing inside its reserved room), the owner decides from that evidence whether it still counts as the shudder the Objective rules out. If it does, a follow-up is needed before merge; if not, it is accepted.
