# Protect StillKit transactions when iOS suspends Still

The iPhone 3.0 (15) Organizer report identifies a RunningBoard 0xdead10cc termination. Thread 0 was inside Foundation's file read at AtomicSettingsBacking.transaction, called by SharedEntitlementStore.observeAppleBenefits. The source shared by build 15 and current main holds an exclusive App Group file lock at this point. This explains the reported iPhone termination. The Mac crash count has no matching stack.

1. Coordinate exclusive access to each record's stable lock URL with Foundation on iOS before acquiring flock. Release flock and close the descriptor before returning the accessor. A canceled coordination must not run the transaction. Keep the lock inode, file format, atomic replacement, migration and macOS lock behavior.
2. Preserve serialization with a pre-update peer while the coordinator grant is active. Once the peer releases its lock, read its latest committed bytes and apply the pending transaction once.
3. Verify exclusive grant ordering, compatibility with an old lock holder, exact results and error propagation. Exercise the signed-out entitlement read, saved choices and foreground/background transitions in the built iPhone app. Run native, browser and protected-branch gates before merging.
4. After a store release, compare Organizer reports for the new build with build 15 for the same termination code and stack. A simulator cannot reproduce the physical RunningBoard suspension policy on demand.

The pre-fix implementation failed the independent-coordinator regression test. The fix passed all four regression cases on iPhone 17 Pro Simulator (iOS 26.5) and the complete 562-test StillKit suite on macOS.
