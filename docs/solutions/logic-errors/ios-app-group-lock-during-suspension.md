---
title: Protect App Group file locks during iOS suspension
category: logic-errors
track: bug
problem_type: logic_error
module: StillKit
applies_when: An iOS app and its extension serialize access to App Group files
date: 2026-12-02
status: active
tags: [ios, app-group, suspension, file-coordination]
---

A RunningBoard termination with code `0xdead10cc` means a process held a file or SQLite lock as iOS suspended it. Still's iPhone build 15 sample stopped in a Foundation file read inside the locked entitlement transaction. Moving the read to another queue would leave the process holding the same lock. [Apple’s termination reference](https://developer.apple.com/documentation/xcode/sigkill)

On iOS, `AtomicSettingsBacking` coordinates a write to each record's stable lock URL for both reads and writes. Even a read can migrate legacy data. Foundation grants background execution time for the synchronous accessor. The accessor acquires the existing advisory lock, runs the full read or update, releases the lock and closes its descriptor before returning. Older peers still serialize on the same inode across JSON replacement. Keep network calls, UI waits and asynchronous work outside the transaction because the execution allowance is finite. [Apple’s file coordination guidance](https://developer.apple.com/documentation/foundation/nsfilecoordinator)

`AtomicSettingsSuspensionTests` holds an independent coordination grant before starting a transaction. With the original implementation the transaction entered early and read stale bytes. The suite also exercises a peer that only uses the advisory lock, an interrupted update, and the signed-out iPhone entitlement observation consumed by Safari. Run this suite on iOS to exercise the public storage entry point. After shipping, use Xcode Organizer to look for the termination code and shared-store stack on the new build.
