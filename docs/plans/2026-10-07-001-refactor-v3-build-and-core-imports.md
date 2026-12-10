---
title: Reproduce local V3 builds and declare shared core imports
status: draft
date: 2026-10-07
owner: codex-personal
branch: feat/v3-build-core-seam-20261007
---

# Reproduce local V3 builds and declare shared core imports

## Outcome

A public contributor can install the pinned toolchain, explicitly build local V3 web resources
without credentials, and find the appropriate verification instructions. Browser and Apple webview
hosts consume shared core through declared package exports while preserving existing behavior,
lazy screen loading, packaged CSS, and the Apple single-file webview.

This plan explores architecture-review candidates 1 and 2. Implementation has not started.

## Context and evidence

- Product direction: [STRATEGY.md](../../STRATEGY.md), [PRODUCT.md](../PRODUCT.md), and
  [CONCEPTS.md](../../CONCEPTS.md).
- Current runtime map: [ARCHITECTURE.md](../ARCHITECTURE.md).
- Preserve [manual bridge routing](../adr/0001-bridge-message-kinds-stay-hand-routed.md),
  [packaged CSS ownership](../adr/0002-packaged-css-owns-bundled-hides-only.md),
  [entitlement authority](../adr/0003-entitlement-authority-receipt-and-server.md), and
  [analytics privacy](../adr/0004-first-party-usage-analytics.md).
- Prior organization decision:
  [organize by consumer without moving build inputs](../solutions/conventions/organize-by-consumer-without-moving-build-inputs.md).
- Prior trust decision:
  [gate production trust by build mode](../solutions/security-issues/gate-production-trust-by-build-mode.md).
- Existing build comparison: [identity.mjs](../../scripts/bundles/identity.mjs).
- Existing public guides: [README.md](../../README.md), [CONTRIBUTING.md](../../CONTRIBUTING.md),
  [testing](../../tests/README.md), and [Apple scripts](../../apps/apple/scripts/README.md).

Exploration baseline: `e5b91f62a9eb289e22ae26bc00bcfbe031b05e53` on `main`.
The owner selected both candidates on October 7, 2026.

The current root build does not imply one uniform V3 interface across web targets:

| Build configuration | Chromium and Firefox | Safari and Apple webview |
| --- | --- | --- |
| Supabase unconfigured, no V3 flag | V3 local | Legacy interface |
| Supabase unconfigured, `VITE_APPLE_ATOMIC_SETTINGS=true` | V3 local | V3 eligible |
| Supabase configured, modern sync flag absent or false | Legacy configured | Legacy configured |
| Supabase configured, `VITE_MODERN_SETTINGS_SYNC_ENABLED=true` | V3 with modern sync | V3 with modern sync |

This summarizes the intended valid configurations. Browser and Apple configuration validation
differs; whitespace and malformed credentials are not interchangeable valid configurations.
Safari also checks the saved atomic record at runtime. Native code owns its conversion. A build
command cannot verify or convert a user's App Group record.

The app-webview environment template documents modern sync but omits the local Apple atomic flag.
The Safari package guide documents local opt-in, but that package has no environment template.
The test map omits current QA/backend/performance layers. QA documentation still describes backend
sign-in coverage as deferred despite the local backend CLI now existing.

The production import inventory found 60 physical core source references in 31 files, including
browser sibling paths and Apple paths through `node_modules/@still/core/src`. Apple comments explain
the latter as a TypeScript `rootDir` workaround. Declared package imports must be compiled before
assuming they replace that workaround successfully.

Core already has source exports for major modules and several Svelte/CSS leaves. Its UI barrel
deliberately excludes AppleSettings because its global CSS must remain isolated. The three web
build configurations already use content-based Svelte CSS hashes.

## Scope

### In scope

- One explicit, credential-free local V3 web build interface.
- Reuse existing target mapping, environment isolation, package builders, and release guards.
- A public build-selection matrix and progressive verification guide.
- Explicit core exports needed by existing production callers, and migration of those callers.
- Package-consumer compilation, bundle isolation, and checks preventing new physical-source imports.
- Refresh the architecture map for the Settings modules actually used by current V3 hosts.

### Out of scope

- Changing Settings behavior, sync receipts, entitlement authority, or content engine startup.
- Compiling core into a newly published package, new runtime loaders, or generated export metadata.
- Enabling paid features, changing the license, expanding host permissions, or adding analytics.
- Production backend activation, store submissions, signed archives, or repository visibility changes.
- Moving framework inputs or reorganizing unrelated directories. Public secret/history review is a
  separate requirement before any repository visibility change; this plan is not that certification.

## Design alternatives

Three independent design briefs compared depth, locality, and seam placement using the exploration
facts. They did not perform another repository scan.

| Design | Build interface | Core interface | Assessment |
| --- | --- | --- | --- |
| Minimal entry points | A shape command centralizes build, verify, and compare | Compiled core facade plus typed lazy screen loader | Hides more packaging work but introduces Svelte compilation, watch ordering, and screen reachability risks |
| Maximum flexibility | Declarative catalog with plan/build/verify operations | Source annotations generate explicit exports | Useful if recipes and public entries churn heavily; adds a catalog, generator, and conventions before that need is established |
| Common caller | Explicit local V3 command composed from existing tools | Hand-curated exports mapped directly to existing source modules | Fits current callers and preserves lazy imports with the least new machinery |

Recommend the common-caller design. The build module earns depth by owning environment isolation,
V3 selection, invocation, and artifact validation. The package interface improves locality by
making source layout core's responsibility. Adding exports does not, by itself, deepen the
implementation modules behind those exports.

## Assumptions and decisions

| Item | State | Evidence or owner |
| --- | --- | --- |
| Explore candidates 1 and 2 | Confirmed | Owner selection |
| Accountless local blocking remains the contributor starting point | Confirmed | Product truths |
| Sync stays an optional second verification lane | Confirmed | Product truths; existing local backend tooling |
| Add `pnpm build:v3`; preserve the current `pnpm build` selection | Recommended, open | Avoid an implicit release-selection change during an import refactor |
| Keep source exports and add curated subpaths; preserve lazy imports | Recommended, open | Existing package model; CSS isolation requirement |
| Keep current snapshot root guard while correcting its outdated CSS explanation | Recommended | Content hashes are already configured; broader reproducibility requires separate artifact evidence |
| Existing successful tests certify the proposed changes | Rejected | No implementation exists yet |

The owner should resolve the two open design choices before implementation. The invoked grilling
skill requires confirmation of shared understanding. Routine file and command decisions within the
agreed design can then proceed without another permission round.

## Proposed interfaces

These commands and additional paths are proposals, not available features.

```sh
pnpm build:v3
pnpm build:v3 --targets chrome,firefox
pnpm verify:v3
```

`build:v3` builds the four targets already named by the identity tool. Its local profile removes
inherited `VITE_*` values, leaves Supabase and analytics unconfigured, and sets the Apple atomic
flag explicitly for matching Safari and webview resources. It rejects package dotenv files before
building rather than silently incorporating them, deleting them, or printing their values.
Unsupported targets and compiler failures exit unsuccessfully with actionable context.

`verify:v3` composes the agreed web checks and the local V3 build. Its output identifies completed,
failed, and unexecuted checks. It must describe web verification precisely; native compilation,
device activation, optional backend sync, and private visual assets have separate instructions.
They must not appear as passed because they were skipped.

Configured sync remains an explicit documented lane using the existing local backend CLI and
matching modern sync flags. The first implementation does not need a generalized profile engine
or a new command that accepts production credentials.

Existing major core exports remain valid. Additional leaf exports map directly to existing files:

```ts
import { createExtensionUiController } from "@still/core/ui";
const screen = await import("@still/core/ui/v3/DesktopPopup.svelte");
```

The screen path is an illustrative proposed export. Final paths should follow the package's
existing explicit V3 leaf convention and reflect actual callers. No unrestricted source wildcard
or intermediary eager barrel is needed. Invitations and other existing host-facing modules gain
only the exports required by their actual consumers.

## Work units

### 1. Establish reproducible baseline evidence

- Verify the existing implementation branch against current origin/main while preserving unrelated
  local files. The branch was created at the exploration baseline; no fetch is claimed by this plan.
- Use isolated checkouts for dependency installation and verification; do not force-reinstall or
  remove the current workspace's dependency tree to overcome its pnpm state error.
- Verify frozen-lockfile installation with the pinned package manager.
- Capture before-change bundles for local V3 and existing legacy configured/unconfigured builds
  using public placeholder configuration only. Preserve the existing same-root comparison policy.
- Record commit, tool versions, exact configuration, commands, and outcomes without credentials.

### 2. Centralize local V3 build selection

- Reuse or extract the target mapping and sanitized invocation logic from
  `scripts/bundles/identity.mjs` into one local build module. Keep identity snapshot/diff behavior.
- Add the proposed root commands in `package.json` and bounded script-level tests.
- Validate flag selection before builds and inspect resulting artifacts, not only command exits.
- Reuse app-webview environment stamping and native release guards. Correct the obsolete
  path-dependent CSS explanation without relaxing comparison rules in this change.
- Verify hostile inherited flags cannot activate cloud, analytics, or paid settings in the local
  profile; dotenv conflicts and unknown targets fail before build invocation.

### 3. Declare and migrate shared core imports

- Add explicit entries in `packages/core/package.json`, reusing existing exports where suitable.
- Migrate production imports in `packages/ext-chromium`, `packages/ext-safari`, and
  `packages/app-webview`. Preserve type-only imports, lazy imports, and intentional CSS entry points.
- Keep AppleSettings out of the aggregate UI export. Do not expose test fixtures or every internal
  helper merely because tests import them.
- Add a narrow production import check, including physical `node_modules` traversal, and use
  existing TypeScript/Svelte checks as real consumer verification.
- Verify app-webview resolution with its `rootDir: src`; do not enlarge compiler scope or revert
  to source traversal without examining the actual failure.
- Compare before/after artifacts for the preserved build configurations. Investigate differences
  instead of weakening the isolation checks to accept them.

### 4. Give public readers one current navigation path

- Update root README/CONTRIBUTING to distinguish the explicit V3 build from existing build behavior.
- Put canonical build-selection and verification instructions in a current public guide linked
  from the package READMEs, `docs/README.md`, and `tests/README.md`.
- Add the missing local Apple flag explanation and a Safari template if useful; retain release
  secrets as private configuration and never copy their values into examples.
- Document the local backend lifecycle through its existing guarded CLI. Correct stale statements
  about backend coverage only where executable scenarios establish what is now available.
- Refresh `docs/ARCHITECTURE.md` and current Apple script guidance. Preserve dated release evidence
  and link to it rather than rewriting historical outcomes.
- Check relative links, exported paths, and commands from a clean checkout. Follow the existing
  organization solution rather than moving runtime source directories.

### 5. Verify and record completion

- Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, the proposed V3 build/verification
  lane, and `pnpm exec playwright test --project=fixtures` on the implementation commit.
- Run relevant bundle comparisons, release-environment tests, and import checks.
- Run relevant StillKit tests and an unsigned simulator/native compiler check for Apple consumers.
  Follow release runbooks for device-only activation and recovery checks.
- Record optional backend and sustained-performance results only when actually run. This work
  does not promise runtime speed gains without measurement.
- Update this plan, and capture the verified reusable package/build learning under `docs/solutions/`
  or update an overlapping solution. Commit scoped work and use the protected PR workflow.

## Acceptance scenarios

1. A clean public checkout builds local V3 web resources without an account, backend, or private
   design assets. Apple installation and native saved-record conversion are explicitly explained.
2. Inherited cloud or paid flags cannot alter the local build profile. A conflicting dotenv file
   produces an actionable failure without deleting private configuration.
3. Existing production callers compile through declared package paths. New source-tree bypasses
   fail the import check. Dynamic screen imports remain dynamic.
4. Importing an unrelated UI module does not acquire AppleSettings global CSS. The Apple webview
   remains one self-contained HTML file that works through the native file-loading contract.
5. Existing legacy build selections and release guards retain their verified artifact behavior.
6. Verification guidance distinguishes web, native, backend, private visual, and physical-device
   evidence, with skipped work shown as unverified.

## Risks and recovery

| Risk | Prevention | Recovery |
| --- | --- | --- |
| Package resolution changes Apple compiler source membership | Compile the actual consumer with current rootDir | Fix the declared interface/resolution within scope; keep the import migration unmerged until it passes |
| Eager exports leak CSS or reach additional screens | Direct leaf exports and bundle comparison | Revert the specific export/import change; avoid a new aggregate loader |
| New build command inherits private environment | Reuse isolated environment logic and reject dotenv conflicts | Fail before invoking builders; leave private files untouched |
| Tests appear green while device or backend work is omitted | Explicit evidence categories and skip reporting | Keep the affected acceptance scenario open |
| Dependency repair damages another task's workspace | Isolated checkout and frozen-lockfile install | Preserve existing dependency tree and unrelated files |

## External and human gates

No publishing or production operation is included. Physical Apple and Android device checks remain
subject to their release procedures and available hardware. Local backend tests use the guarded,
disposable local stack and require its toolchain. Public readiness beyond these two seams still
requires the separately scoped repository exposure review before any visibility change.

## Completion evidence

Exploration evidence at the baseline commit:

- Six selected core test files passed, 339 tests total, using the existing installed Vitest directly.
- Release version consistency check passed.
- Initial public-guide link audit passed, 121 local targets checked.
- Normal pnpm test invocation encountered `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` during
  automatic dependency installation. This is a workspace dependency-state limitation; it does not
  establish that a fresh frozen-lockfile install fails.

No fresh full build, full suite, native/device certification, or before/after implementation
comparison has been completed for this plan. The proposed changes remain unimplemented.

## Decision log

| Date | Decision | Reason |
| --- | --- | --- |
| 2026-10-07 | Owner selected candidates 1 and 2 | V3 reliability and public contributor usability |
| 2026-10-07 | Recommend explicit local V3 commands and curated source exports | Centralize current complexity without introducing a new packaging system |
