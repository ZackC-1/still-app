/** Each selling surface, and the version.json key whose value it sends, verbatim, with a Buy. */
export const SALES_SURFACES = Object.freeze({
  chrome_desktop: "extension",
  firefox_desktop: "extension",
  apple_mobile_host: "apple",
  apple_macos_host: "apple",
});

/** private.product_policy_body_valid accepts at most this many build entries. */
export const MAX_SALES_BUILDS = 32;

export const PRODUCTION_SALES_SQL = Object.freeze({
  off: "scripts/backend/deploy/operations/production-sales-policy-off.sql",
  on: "scripts/backend/deploy/operations/production-sales-policy-on.sql",
});

// Committed revisions of version.json that declared the paid tier on but never shipped as a paid
// release, by full hash. 357b2705 turned the paid tier on for the 3.0 line one commit before
// 1f3cf7cf set the 3.0 version strings, the same day; its 2.1.1 / 2.1.0 never reached a store
// with the paid tier on (every 2.x store build is free). Add to this only with that evidence.
export const UNSOLD_PAID_REVISIONS = Object.freeze(["357b27051b90d6d91730c3a26c8221f89c737f6b"]);
// Entries removed from the sales list deliberately (it holds at most 32), as { surface, build }.
// Name an entry here in the same reviewed change that drops it; nothing else may disappear.
// Retiring an entry does NOT silence the test "every committed version.json that declared the paid tier is still admitted on every surface"
// in scripts/release/release.test.mjs. A version that shipped paid stays required until its version.json revisions are also named in OWNER_RETIRED_PAID_REVISIONS.
export const RETIRED_SALES_BUILDS = Object.freeze([]);
// OWNER APPROVAL REQUIRED. Committed version.json revisions that shipped paid and whose versions the
// owner has agreed may stop selling, as { hash, approval } with the full hash and where and when the
// owner approved it. Retiring a paid version stops every install still on it from buying, against
// the owner's 8 December 2026 rule, so nothing goes here without that approval on record.
export const OWNER_RETIRED_PAID_REVISIONS = Object.freeze([]);
export const PAID_HISTORY_EXEMPT = Object.freeze([
  ...UNSOLD_PAID_REVISIONS,
  ...OWNER_RETIRED_PAID_REVISIONS.map(({ hash }) => hash),
]);

/**
 * Every released version that may sell Still Pro. The match is exact, per surface, on the version
 * string the package sends (the extension manifest version; the Apple apps' marketing version), so a
 * version missing here has every Buy refused before any charge. That happened to 3.0.1 on
 * 3 December 2026. The sales-admission sync appends each new version before submission.
 * Keep earlier versions unless the retirement procedure in the production sales policy runbook
 * explicitly removes them. `scripts/release/release.test.mjs` fails any
 * `version.json` that is not listed here, any committed paid `version.json` it no longer admits, and
 * any entry an earlier commit listed that is gone; `scripts/release/sales-admission.mjs` checks the
 * live policy.
 */
// BEGIN GENERATED SALES LIST: written by node scripts/release/sales-admission.mjs sync
export const PRODUCTION_SALES_BUILDS = Object.freeze(
  [
    ["chrome_desktop", "3.0.0"],
    ["firefox_desktop", "3.0.0"],
    ["apple_mobile_host", "3.0"],
    ["apple_macos_host", "3.0"],
    ["chrome_desktop", "3.0.1"],
    ["firefox_desktop", "3.0.1"],
    ["apple_mobile_host", "3.0.1"],
    ["apple_macos_host", "3.0.1"],
    ["chrome_desktop", "3.1.0"],
    ["firefox_desktop", "3.1.0"],
    ["apple_mobile_host", "3.1.0"],
    ["apple_macos_host", "3.1.0"],
    ["chrome_desktop", "3.1.1"],
    ["firefox_desktop", "3.1.1"],
    ["chrome_desktop", "3.1.2"],
    ["firefox_desktop", "3.1.2"],
  ].map(([surface, build]) => Object.freeze({ surface, build })),
);
export const PRODUCTION_SALES_SQL_SHA256 = Object.freeze({
  off: "efe0d95da2380f91a1319105183e1aac7f1a56d28cb5da41d469983ab6cb6e55",
  on: "e939c89c49ea71f8131871f6420ca657a076b0d2f5e73e126cae1360675004c5",
});
// END GENERATED SALES LIST
