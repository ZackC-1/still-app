# Local QA storage cleanup — December 2, 2026

Status: filesystem cleanup and consolidation complete; browser QA add-on retirement remains.
Local storage and documentation only.

The owner reports that Still is public and requests removal of old testing builds, with QA
organized inside the app project and current screenshot/marketing work preserved.

## Scope

1. Inventory Still-specific caches, old package copies, installed extensions, simulator devices,
   release archives, QA evidence and screenshot worktrees.
2. Record protected-file hashes and an explicit deletion manifest before removing anything.
3. Preserve Xcode logs, build receipts, QA results, source, private configuration, submitted
   packages, the installed app, browser settings and active marketing work.
4. Remove inactive Still DerivedData and superseded local QA artifacts. Delete delivery ZIPs
   only after verifying their contents against the retained candidate record and artifact copy.
5. Create a private QA navigation hub in `docs/build/qa/`. Keep framework inputs and established
   evidence paths stable. The owner approved downloading and moving cloud-backed QA originals;
   verify copies before removing originals and keep compatibility links for established paths.
6. Verify protected hashes, installed app signature, Safari extension registration, deletion
   results, disk availability and Git changes. Record exact limits; do not claim fresh functional QA.

## Preservation boundaries

The current Mac app and store Chrome extension are protected. So are the screenshot worktree,
all release archives, current marketing assets, test source, signing material, browser profiles,
simulator runtimes and shared developer tools. Six explicitly named, shut-down Still simulators
with old 2.x/build-11 applications were retired after archiving and verifying their media, app
data and logs; other simulator devices were preserved. Registered unpacked QA extensions require proper
browser removal before their source directories can be deleted. Cloud placeholders must not be
treated as verified local backups or removed merely because their allocated disk size is small.

## Evidence

Private machine-specific baseline, deletion plan and results belong in
`docs/build/qa/cleanup-2026-12-02/`, excluded from Git by the existing `docs/build/` rule.
No store, backend, purchase, account or production changes are part of this task.

## Verified outcome

- Removed 142 generated targets, 62 obsolete imported QA package/backup items and six old
  Still simulators. Preserved unique delivery notes and verified Xcode/simulator evidence archives.
- Moved and verified 2,273 files from the main QA directory and 1,130 files from three older
  build-state backups plus private captures. Compatibility links preserve old paths. The imported
  package cleanup subsequently removed 475 obsolete artifact files; all 1,798 retained original
  files were rechecked against the migration manifest.
- Final measured free space increased from 38.36 GiB to 55.08 GiB, a net 16.72 GiB after downloading
  previously cloud-only records. Allocated target sizes differ from net recovery because of APFS
  allocation, preserved evidence, downloaded files and concurrent system activity.
- All 9,176 initial protected-file hashes matched after the first deletion pass. Final verification
  checked 9,175 unchanged files and allowed only the intentional update to the existing storage
  organization solution document. The new plan is the other source-controlled documentation change.
- Installed Still 3.0 build 15 passed `codesign --verify --deep --strict`; Safari registration
  still points to the extension inside the installed app. The store Chrome package and screenshot
  worktree were preserved. All three registered unpacked Chrome QA paths still resolve.
- QA hub links resolve; private QA files remain Git-ignored; `git diff --check` passes.
- No runtime code changed and no functional test suite was rerun. These checks establish cleanup
  preservation, not a new end-to-end certification of blocking, sync or purchases.

## Remaining browser retirement

Three old unpacked Chrome QA entries and one Firefox QA Sandbox add-on remain registered. Their
profiles were running, so their profile files were not edited or deleted. The QA hub documents
removal through the extension managers. The inspected Firefox profile's only Still installation
is the sandbox add-on; replacing it with the public add-on must precede removal if blocking should
continue in that profile. Shared browsers, Playwright, Xcode and TestFlight remain available for
ongoing screenshot and QA work.
