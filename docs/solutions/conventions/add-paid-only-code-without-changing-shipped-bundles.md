---
title: Add paid-tier-only code without changing the shipped bundles
category: conventions
track: knowledge
problem_type: maintainability
module: packages/ext-chromium
applies_when: Adding behaviour that must exist only in builds compiled with PAID_TIER_ENABLED on
date: 2026-10-10
last_updated: 2026-12-23
status: active
tags: [bundles, paid-tier, rolldown, extensions]
---

## Problem

`PAID_TIER_ENABLED` is a source constant (`packages/shared-types/src/entitlement.ts`); paid QA
builds flip it in their own source copy. Shipped 2.x builds must stay byte-for-byte as they were.
The browser Still Pro card (Buy, Restore, re-checks) needed code in shared modules: the session
factory in `background.ts`, the shared `ProOfferCard`, the UI controller, the controller setup.
Some ways of writing a gate fold away in the minified bundle. Others leave bytes behind.

## What folds away (verified with rolldown 1.2.8 + Vite 8 minify)

- `if (PAID_TIER_ENABLED && …) { … }` blocks, and `(PAID_TIER_ENABLED && x) || y`, which becomes `y`.
- A conditional spread in an object literal: `...(PAID_TIER_ENABLED ? { extra } : {})`.
- A choice of function at a call site: `(PAID_TIER_ENABLED ? withExtra : original)(args)`. This
  became plain `original(args)`. It let the background wrap `createExtensionSession` without
  touching the deps literal.
- Svelte template expressions that fold to the original, for example
  `{#if canBuy && (offer?.priceNote || (PAID_TIER_ENABLED && offer?.checkoutPriced))}`.
- `declare field?: T` on a class. It emits nothing; a plain `field?: T` emits a class field.
- A value import used only inside a folded branch, from a module with no top-level side effects.
- Dynamic `import()` of a paid-only chunk inside a folded branch. In the configured lane the chunk is
  not emitted at all.
- A branch inside a shared core module gated by an imported constant built from inline build flags,
  when no host can make the choice for it. `packages/core/src/analytics/build-basis.ts` exports
  `USAGE_ON_BY_DEFAULT_BUILD` (the V3 flags compared to `"true"`); the default-on branch it guards in
  `privacyPolicyReady` disappears from every 2.x bundle (verified 2026-10-10). Core otherwise reads
  no build values, so keep this to one module, and mock it in tests that need the other value.

## What leaves bytes behind

- **A new `@still/shared-types` import in a module that had none.** The background wraps that
  package in a lazy initializer, so each newly importing module adds a `V()`-style init call. This
  happens even when the imported constant folds. Put the gated code in a module that already
  imports it (`background.ts`, `extension-setup.ts`, `controller.svelte.ts`), or in a new module
  that is referenced only from folded code.
- **Hoisting an inline object into a variable** so gated code can read a property from it. The
  minifier keeps the variable and the property read.
- Adding an entry to the session protocol registry (`SESSION_PROTOCOL`). It needs the flag in a
  module that has no shared-types import (see the first point). The paid "may I offer Buy?" question
  therefore uses its own listener (`lib/checkout-availability.ts`). It has the same message kind and
  the same `isExtensionPageSender` rule, and is registered only through the folded factory choice.

## Account checks in shared browser chunks

A conditional that references the shared account predicates can change the proof and session
chunks even when the paid flag is off. In the browser build, WXT defines
`import.meta.env.STILL_PAID_ACCOUNT_SCOPE` from the existing `PAID_TIER_ENABLED` source constant.
The two consumers in `access-record.ts` and `chrome-adapter.ts` test that value locally before
the ordinary flag so the compiler can discard the unused branch before splitting chunks.
Outside WXT the extra condition passes and the existing flag still decides which proofs apply.

Compare the full proof and session chunks as well as the workers. Separately check that the
enabled build rejects a proof for a different account and drops an installed trial or subscription
when the account changes. The signed vectors in `chrome-account-access.test.ts` cover both cases.
The disabled build must reject both proof kinds without writing to storage.

## Svelte branches that leave template anchors

A constant condition around an optional Svelte snippet can leave an empty template anchor in
the disabled build. Even an unused setup loader can reorder shared chunks. The first-run loader
changed the preload helper and the pages that import it after the visible UI already matched.

For browser UI, use ordinary flag checks first. Where a strict comparison still shows extra
anchors, bindings or imports, the disabled WXT build runs `paid-markup.ts` before Svelte.
Mark a whole optional attribute on its own line with `{/* @still-paid */ value}`. For a block,
put `<!-- @still-paid -->` before it and `<!-- @still-fallback -->` after it. Text inside the
fallback comment following the marker becomes the disabled replacement. Script markers apply
only to the explicitly listed entry files. Keep markers separate and never nest them.
Validate before discarding a branch so a malformed script marker cannot hide inside an HTML
block. The plugin tests cover all three marker forms. Verify the paid builds separately because
they use the ordinary Svelte source without this transform.

## The unreferenced paid chunk

When `PAID_TIER_ENABLED` is the only thing that removes an `import()` (the build-time env check
alone does not), the bundler still emits the lazy chunk as an unreferenced file. This happens in
the unconfigured lane and in a store-shaped build with `VITE_MODERN_SETTINGS_SYNC_ENABLED=true`.
That file's own bytes change with paid-only edits, which is expected and harmless. But if the paid
chunk imports a module that a *shipped* lazy chunk also uses, the bundler moves that module into a
new shared chunk. The shipped chunk and the entry that names it then change. The first version of
the browser Still Pro card imported the free-period Restore flow (`browser-settings-restore`). That
changed `RestoreSettings` and the options entry in the V3 store-shaped build. Keep paid-only lazy
chunks to modules that are either theirs alone or already in a chunk shared with the entry
(`lib/__tests__/browser-pro.test.ts` pins this for the card). Since #625 the same test also pins
the paid Settings chunk's two newer modules, the page-lived flow (`browser-pro-page.svelte.ts`) and
its pure offer verdict (`browser-offer-verdict.ts`). Before treating a difference as shipped
behaviour, check which files reference a changed chunk.

## Native bridge methods and saved sign-in purposes

A method on a class that the disabled build still instantiates can survive even when the method
itself checks the flag. Keep the original methods on the base class and put the plan methods on
a subclass. Choose the constructor at each creation site, including the early availability probe.
The Apple web view dropped the plan methods only after both sites selected the base class.

When an approved change prevents resuming a saved trial sign-in, include the saved-purpose parser
in the comparison alongside the controller guards. Without the parser entry, a saved trial loses
its purpose before the guards run. The dormant-trial test reproduced the unwanted sign-in when
only that entry was removed. In the Apple web view the same eight bytes appeared in the JavaScript
and in the HTML that embeds it. Comparing both builds with the purpose preserved gave an exact
match. Keep the strict comparison and run the paid purchase and restore tests separately.

## Verification

Build every relevant profile before and after, and compare every output file with
`node scripts/bundles/identity.mjs snapshot … / diff …` in the same checkout (base commit checked out,
then the branch). Include the store package's public values (`scripts/release/package.mjs`
`PUBLIC_ENV_KEYS`: Supabase, PostHog, and the modern-settings flag both unset and `true`), not just
the CI lanes. For this change:

- Store-shaped with modern settings unset (2.x), and the plain configured lane: byte-identical
  across Chrome, Firefox, the Safari extension and the app web view.
- Store-shaped with modern settings on, and the unconfigured lane: Safari and the app web view were
  identical. Chrome and Firefox differed only in the unreferenced paid chunk file.

A source copy with the switch flipped confirmed that the paid build does contain the new code.

## Prevention

Gate every paid-only addition with the compiled constant, at a point the bundler can fold. Then
diff the store-shaped builds before claiming the shipped bundles are unchanged. If a diff shows only
renamed minified identifiers, look for a new import or a kept variable rather than real new logic.
If it shows a new shared chunk, look for a module the paid chunk now shares with a shipped one.
