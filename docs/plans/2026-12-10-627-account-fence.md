---
title: Require an account fence on paid server routes
date: 2026-12-10
status: active
---

# Require an account fence on paid server routes

Issue [#627](https://github.com/ZackC-1/still-app/issues/627) and its
[December 10 amendment](https://github.com/ZackC-1/still-app/issues/627#issuecomment-7595808340)
define the contract. Branch: `refactor/627-account-fence`.

## Work

1. Add the request-local fence and test confirmation, expiry, route gates, and the named fences.
2. Move the live account port into the shared authentication module.
3. Require the fence in reconcile and checkout, preserve their confirmation order and counts,
   and use the shared response helper at all 13 sites. Test the required argument at compile time.
4. Require the fence in Apple fulfillment and keep separate opening confirmations for both
   accounts on a transfer.
5. Make the old helper private and check for stray guard names.
6. Update the Auth gate concept and correct the existing solution note.

The request and response contract stays compatible with released clients. The expired-token
boundary after the final rights write now returns checkout-unavailable in the existing-purchase
path. The checkout proceeds with no live confirmation reuse at irreversible steps. The protected
deploy, unsigned smoke checks, and live timing confirmation remain owner steps.

## Verification

Run the Deno lint, entrypoint type check, handler tests, and no-permissions auth tests. Compare every
changed response with the former handler and review released client call sites offline. Run the
workspace checks and confirm that only the auth test file changed. The pull request rehearsals run
in CI.
