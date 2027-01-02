---
title: Deliver Apple sandbox QA builds as device-limited development exports
category: conventions
track: knowledge
module: apps/apple/scripts
applies_when: Producing installable iPhone or Mac QA packages that must never take a real payment or reach the App Store
date: 2026-10-08
status: active
tags:
  - qa
  - apple-signing
  - storekit
  - distribution
---

# Apple QA builds: device-limited development exports

A QA build for the owner's own devices does not need TestFlight. The `apple-ios-device` and
`apple-macos-device` targets in [paid-sandbox-qa.mjs](../../../apps/apple/scripts/paid-sandbox-qa.mjs)
archive, then export with Apple's development (`debugging`) method to a local folder, without
`-allowProvisioningUpdates` and without upload. A device-limited profile cannot be submitted to the
App Store, and StoreKit in a development build only uses the sandbox. No portal state changes.

## What went wrong first

- **Reading identity counts from certificate names.** `security find-identity` shows
  `Apple Development: Name (XXXXXXXXXX)`, where the parenthesised value is the certificate's own id,
  not the team. Counting team identities from that string reported zero Development identities. The
  team is the leaf certificate's OU; check it with
  `security find-certificate -c "Apple Development" -p | openssl x509 -noout -subject`.
- **Assuming App Store profiles stay valid.** Creating a new Apple Distribution certificate leaves the
  existing Xcode-managed App Store profiles bound to the old one, so a local App Store export fails
  with "Provisioning profile … doesn't include signing certificate". Fixing it means regenerating the
  profiles, which is a portal write that needs approval. Development profiles were unaffected.

## Checks that make the export safe to hand over

The receipt is refused unless both the app and the Safari extension carry the reviewed team's
unexpired profile for the exact bundle id, with a non-empty device list and not all devices, and the
shared App Group appears in the **signed** entitlements. Profiles are decoded in a temporary directory
outside the bundle, the bundle is re-verified with `codesign --verify --deep --strict` right before it
is packaged, and a refused export, archive and DerivedData are removed on every exit. Receipts carry
device counts and expiry dates, never device identifiers.

## Local simulator signing for Settings

An unsigned iOS simulator build can complete all three onboarding steps yet show only
“Settings are unavailable.” after the last tap and on relaunch. The failing build had no
App Group container. The layout probe still found the status and a Try again button, so
checking for a nonempty screen alone missed the failure.

For the simulator Debug build, [qa-sim.sh](../../../apps/apple/scripts/qa-sim.sh) uses
`CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-` with the simulator SDK. This is local ad hoc
signing. It gives the simulated app its App Group and needs no developer profile or upload.
On a fresh iPhone SE simulator the same revision and QA web bundle then had one group from
`xcrun simctl get_app_container "$udid" com.chartash.still groups`. Settings showed the service
controls after setup and again after a launch without a state override. The capture check
rejects the unavailable status even if the layout dump has visible controls.

## Owner-facing consequence

The QA app shares the store app's bundle id, so installing it replaces the App Store app on that
device until the owner reinstalls from the App Store. Say so before installing. Purchases show
Apple's "[Environment: Sandbox]" label; tell the owner to cancel if it is missing.
