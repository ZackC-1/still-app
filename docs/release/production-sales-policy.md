# Production sales policy

`production-sales-policy` is a closed operation in the protected **Supabase production deploy**
workflow. It publishes only the fixed production body. It accepts `policy_mode=on` or `off` and
the current production sales revision from PROD-01 as `policy_expected_revision`.

The first `on` appends the sales policy and writes the immutable `still-free-v2` cutoff in the same
transaction. Its benefits are exactly `facebook.reels`, `instagram.reels`, `tiktok.all` and
`youtube.shorts`, approved by the owner on 21 October 2026. Subsequent on/off operations preserve
that cutoff. They never modify rights, purchase records, settings, roles or sandbox policy rows.

The admission list is `PRODUCTION_SALES_BUILDS` in `scripts/release/sales-list.mjs`. It lists every
released version that may sell. The launch versions were confirmed by the owner on 21 October 2026; `3.0.1` and `3.1.0` were added on 8 December 2026, when
the owner asked that production accept purchases from the latest released version and every
earlier one. QA may require different final
version numbers. Android is excluded. The on operation's provisional hold was removed before the
3.0 launch, once the final packaged version strings had been checked against this list; a future
hold is recorded in the operation's `provisional` list and refuses production apply while it stands.
The off operation remains available independently so a release hold cannot prevent stopping sales.

Use the standard workflow sequence: pin a reviewed commit on main, run plan-only, inspect the
exact body and cutoff in its summary, then request apply of that same plan through the protected
environment. Migrations and function lists remain empty. The plan binds the SQL and verification
bytes by hash. The operation checks the expected revision under the policy advisory lock; a stale
revision or a body differing from the reviewed plan rolls back without writes.

## Every new version must be admitted before it ships

Each client sends its own version string with a Buy (the extension manifest version; the Apple
apps' marketing version) and the match against the list is exact. A version that is not listed has
every Buy refused before any charge, with "Still Pro couldn't be bought right now. Nothing was
charged." and one `purchase_failed` with reason `not_allowed`. Version 3.0.1 reached the App Store
on 3 December 2026 without being listed and could not sell until the list was corrected.

For every version change, in this order:

1. Run `node scripts/release/version.mjs sync` (or `set`). It appends the paid version for every
   selling surface and regenerates both SQL templates and their pins. Commit those files with
   `version.json`. Keep every earlier version: people stay on an old version for weeks. CI refuses a
   `version.json` the list does not admit (`pnpm test:release`, or
   `node scripts/release/sales-admission.mjs check`). The check also refuses SQL or pins that
   differ from the generated output. The release suite refuses a list that no longer admits
   any committed `version.json` revision with `paidTier` true, or that drops any entry an earlier
   commit listed (`scripts/release/release.test.mjs`; both need full Git history and only see
   commits reachable from `main`, so build store packages only from those).
2. Apply `production-sales-policy` with `policy_mode=on` through the protected workflow above.
3. Before submitting a package to any store, confirm what production serves:
   `node scripts/release/sales-admission.mjs live`. It must print "production admits this version
   on every surface". A merged list that was never applied still refuses every Buy.
   `node scripts/release/sales-admission.mjs live --all-listed` asks the same question for every
   entry on the reviewed list in one read and prints the live revision, the value the protected
   workflow takes as `policy_expected_revision`.
4. After the version is live, read `purchase_failed` with reason `not_allowed` by `app_version` in
   PostHog. A new version that shows only that outcome is not admitted.

Step 3 is also enforced by every command that builds a store package, so it cannot be skipped by
forgetting it. Each asks production before it builds and refuses a version production does not
admit:

- `apps/apple/scripts/archive.sh` (the iPhone and iPad archive). It asks about all four surfaces, so
  it also answers for the Mac app, which ships the same version from a raw `xcodebuild archive`.
  Run `node scripts/release/sales-admission.mjs live` yourself before a Mac archive that is not
  part of an iPhone release.
- `scripts/release/package.mjs` (Firefox, and Chrome by hand).
- The Chrome release workflow, for `chrome_desktop` at the version being released, on `upload` and
  `upload-and-submit` runs. A `package-only` run still builds, for testing.

The list holds at most 32 entries. When it nears that, remove the oldest entries from the generated
block in a reviewed change and name each in `RETIRED_SALES_BUILDS` in `scripts/release/sales-list.mjs`.
A version that shipped with the paid tier on also needs each of its `version.json` revisions named,
with the owner's recorded approval, in `OWNER_RETIRED_PAID_REVISIONS` in the same module. Retiring
it stops every install still on it from buying. Run `node scripts/release/sales-admission.mjs sync`
to regenerate the SQL and pins. CI refuses removals without the required retirement entries.

`off` stops new sales. It does not revoke paid access, erase the cutoff, interrupt free sync or
prevent recovery of already-paid checkout attempts. Roll forward with another reviewed revision
when ready; never edit or delete the immutable cutoff.

Disposable PostgreSQL rehearsals exercise the actual operation code with an existing sandbox
policy and cutoff, negative inputs, append-only revisions, repeat detection and off/on recovery.
Production and QA use fixed SQL files and opposite environment guards. The shared planner and
rehearsal reduce duplication; no caller selects an arbitrary environment, build list or cutoff.
