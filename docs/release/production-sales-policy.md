# Production sales policy

`production-sales-policy` is a closed operation in the protected **Supabase production deploy**
workflow. It publishes only the fixed production body. It accepts `policy_mode=on` or `off` and
the current production sales revision from PROD-01 as `policy_expected_revision`.

The first `on` appends the sales policy and writes the immutable `still-free-v2` cutoff in the same
transaction. Its benefits are exactly `facebook.reels`, `instagram.reels`, `tiktok.all` and
`youtube.shorts`, approved by the owner on 21 October 2026. Subsequent on/off operations preserve
that cutoff. They never modify rights, purchase records, settings, roles or sandbox policy rows.

The admission list is every released version that may sell: Chrome and Firefox desktop `3.0.0`
and `3.0.1`, Apple mobile/macOS hosts `3.0` and `3.0.1`. The launch versions were confirmed by the
owner on 21 October 2026; `3.0.1` was added on 8 December 2026. QA may require different final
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

1. In the same change that edits `version.json`, append the new version for all four surfaces to
   `PRODUCTION_SALES_BUILDS` in `scripts/backend/deploy/operations.mjs` and to the `v_template` of
   both `production-sales-policy-on.sql` and `production-sales-policy-off.sql`, and update the two
   pinned hashes. Keep every earlier version: people stay on an old version for weeks. CI refuses a
   `version.json` the list does not admit (`pnpm test:release`, or
   `node scripts/release/sales-admission.mjs check`).
2. Apply `production-sales-policy` with `policy_mode=on` through the protected workflow above.
3. Before submitting a package to any store, confirm what production serves:
   `node scripts/release/sales-admission.mjs live`. It must print "production admits this version
   on every surface". A merged list that was never applied still refuses every Buy.
4. After the version is live, read `purchase_failed` with reason `not_allowed` by `app_version` in
   PostHog. A new version that shows only that outcome is not admitted.

Step 3 is also enforced where a package leaves the repository, so it cannot be skipped by
forgetting it:

- `apps/apple/scripts/archive.sh` asks before it builds anything and refuses the archive.
- The Chrome release workflow asks for `chrome_desktop` at the version being released before it
  builds a package headed for the store (`upload` and `upload-and-submit`; `package-only` still
  builds, for testing).
- `.github/workflows/sales-admission-watch.yml` asks once a day for the version on main and fails
  when it is not admitted or sales are off. GitHub notifies the owner of the failed run. This is the
  only automatic check for Firefox, which is uploaded by hand, and for a Mac archive made in Xcode
  instead of through `archive.sh`.

A failed daily run between merging a version change and applying it is expected; apply the list.

The list holds at most 32 entries. When it nears that, drop the oldest versions in a reviewed change.

`off` stops new sales. It does not revoke paid access, erase the cutoff, interrupt free sync or
prevent recovery of already-paid checkout attempts. Roll forward with another reviewed revision
when ready; never edit or delete the immutable cutoff.

Disposable PostgreSQL rehearsals exercise the actual operation code with an existing sandbox
policy and cutoff, negative inputs, append-only revisions, repeat detection and off/on recovery.
Production and QA use fixed SQL files and opposite environment guards. The shared planner and
rehearsal reduce duplication; no caller selects an arbitrary environment, build list or cutoff.
