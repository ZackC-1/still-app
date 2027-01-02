import { offerState, type OfferAccess, type OfferState } from "./offer-state.js";
export { offerState, type OfferAccess, type OfferState } from "./offer-state.js";
import {
  FEATURE_REGISTRY,
  type AccessState,
  type BenefitAccessSnapshot,
} from "@still/shared-types";

/**
 * The Still Pro access verdict (#624): the one display reading of the twelve Still Pro rows of an
 * access snapshot. Every surface that shows Still Pro state (the popups, the extension Settings
 * page, the Apple app) reads it only through the named mappings below and never re-reads the rows.
 * Display only: it grants nothing, and commands still validate against the snapshot (ADR 0003).
 *
 * Rows can hold mixed states (a protection grant may cover some benefits, a phone marks desktop-only
 * rows unsupported, a hold rewrites some rows), so the verdict keeps every split a current reader
 * needs: whether some row is purchased, else protected, and whether some row is still checking
 * and/or needs verifying beside it. `locked` matters only when nothing else is present.
 */
export type ProAccessVerdict =
  | "purchased"
  | "purchased_checking"
  | "purchased_verify"
  | "purchased_checking_verify"
  | "protected"
  | "protected_checking"
  | "protected_verify"
  | "protected_checking_verify"
  | "checking"
  | "verify"
  | "checking_verify"
  | "known_missing"
  | "unavailable";

/** Every verdict, in declaration order. */
export const PRO_ACCESS_VERDICTS: readonly ProAccessVerdict[] = Object.freeze([
  "purchased",
  "purchased_checking",
  "purchased_verify",
  "purchased_checking_verify",
  "protected",
  "protected_checking",
  "protected_verify",
  "protected_checking_verify",
  "checking",
  "verify",
  "checking_verify",
  "known_missing",
  "unavailable",
] as const);

const PRO_ROWS = FEATURE_REGISTRY.filter((row) => row.tier === "pro").map((row) => row.id);

/**
 * Folds the Still Pro rows into one verdict. Only Pro rows count: free rows, `tiktok.all`, Pro rows
 * that are `free` or `unsupported`, and missing keys never change the result. Precedence: some row
 * purchased, else protected, each with any hold beside it; else a hold alone; else some row locked
 * (`known_missing`); else `unavailable` (a paid-off build, or nothing to sell here).
 */
export function proAccessVerdict(access: Pick<BenefitAccessSnapshot, "states">): ProAccessVerdict {
  let purchased = false;
  let protectedRow = false;
  let checking = false;
  let verify = false;
  let locked = false;
  for (const id of PRO_ROWS) {
    const state: AccessState | undefined = access.states[id];
    if (state === "purchased") purchased = true;
    else if (state === "protected") protectedRow = true;
    else if (state === "checking") checking = true;
    else if (state === "verification_required") verify = true;
    else if (state === "locked") locked = true;
  }
  const hold = checking && verify ? "checking_verify" : checking ? "checking" : verify ? "verify" : undefined;
  if (purchased) return hold ? `purchased_${hold}` : "purchased";
  if (protectedRow) return hold ? `protected_${hold}` : "protected";
  if (hold) return hold;
  return locked ? "known_missing" : "unavailable";
}

/** Fold display metadata only after checking the resolved rows. A deadline on a held
 * snapshot can explain a known expiry. It can never turn a hold into purchased access. */
export function proOfferState(
  access: Pick<BenefitAccessSnapshot, "states" | "term" | "endsAt" | "accountHoldsProFor" | "offer">,
  userId: string | null | undefined,
  now: number,
  offerFacts = access.offer,
): OfferState {
  const verdict = proAccessVerdict(access);
  const owned = verdict.startsWith("purchased");
  const dated = access.term === "trial" || access.term === "subscription";
  const end = access.endsAt;
  if (access.accountHoldsProFor && access.accountHoldsProFor !== userId) return { state: "unknown" };
  if (userId === null && access.term === "trial") return { state: "unknown" };
  let right: OfferAccess | null = null;
  if (dated && end != null && (owned || end <= now)) right = { term: access.term, endsAt: end };
  else if (owned && (access.term === "lifetime" || access.term === undefined)) right = { term: "lifetime", endsAt: null };
  else if (verdict !== "known_missing") return { state: "unknown" };
  if (userId === null) return offerState("signed_out", right, undefined, now);
  if (userId === undefined) return { state: "unknown" };
  return offerState(right, null, offerFacts, now);
}

/** The browser Settings Still Pro card's reading (Chrome and Firefox). */
export type BrowserProOwnership = "owned" | "verify" | "checking" | "none" | "hidden";

const BROWSER_OWNERSHIP = {
  purchased: "owned",
  purchased_checking: "owned",
  purchased_verify: "owned",
  purchased_checking_verify: "owned",
  protected: "hidden",
  protected_checking: "hidden",
  protected_verify: "hidden",
  protected_checking_verify: "hidden",
  checking: "checking",
  verify: "verify",
  checking_verify: "verify",
  known_missing: "none",
  unavailable: "hidden",
} as const satisfies Record<ProAccessVerdict, BrowserProOwnership>;

/** Purchased wins, protection hides the card, verifying outranks checking. */
export function browserProOwnership(verdict: ProAccessVerdict): BrowserProOwnership {
  return BROWSER_OWNERSHIP[verdict];
}

/** The Apple app's Still Pro reading. */
export type AppleProOwnership = "none" | "owned" | "checking" | "verify";

const APPLE_OWNERSHIP = {
  purchased: "owned",
  purchased_checking: "checking",
  purchased_verify: "verify",
  purchased_checking_verify: "checking",
  protected: "owned",
  protected_checking: "checking",
  protected_verify: "verify",
  protected_checking_verify: "checking",
  checking: "checking",
  verify: "verify",
  checking_verify: "checking",
  known_missing: "none",
  unavailable: "verify",
} as const satisfies Record<ProAccessVerdict, AppleProOwnership>;

/** Any hold comes first (checking before verifying), then purchased or protected ownership. */
export function appleProOwnership(verdict: ProAccessVerdict): AppleProOwnership {
  return APPLE_OWNERSHIP[verdict];
}

const NO_HOLD = Object.freeze({ checking: false, verify: false });
const CHECKING_HOLD = Object.freeze({ checking: true, verify: false });
const VERIFY_HOLD = Object.freeze({ checking: false, verify: true });
const BOTH_HOLDS = Object.freeze({ checking: true, verify: true });

const HOLDS = {
  purchased: NO_HOLD,
  purchased_checking: CHECKING_HOLD,
  purchased_verify: VERIFY_HOLD,
  purchased_checking_verify: BOTH_HOLDS,
  protected: NO_HOLD,
  protected_checking: CHECKING_HOLD,
  protected_verify: VERIFY_HOLD,
  protected_checking_verify: BOTH_HOLDS,
  checking: CHECKING_HOLD,
  verify: VERIFY_HOLD,
  checking_verify: BOTH_HOLDS,
  known_missing: NO_HOLD,
  unavailable: NO_HOLD,
} as const satisfies Record<ProAccessVerdict, { readonly checking: boolean; readonly verify: boolean }>;

/**
 * "Any Pro row checking / verifying", for the settings Still Pro cards. These are "any row" flags,
 * not precedence: a hold beside a purchased or protected row still reports.
 */
export function proAccessHolds(verdict: ProAccessVerdict): {
  readonly checking: boolean;
  readonly verify: boolean;
} {
  return HOLDS[verdict];
}

const CHECKING_LINE = {
  purchased: false,
  purchased_checking: false,
  purchased_verify: false,
  purchased_checking_verify: false,
  protected: false,
  protected_checking: false,
  protected_verify: false,
  protected_checking_verify: false,
  checking: true,
  verify: false,
  checking_verify: true,
  known_missing: false,
  unavailable: false,
} as const satisfies Record<ProAccessVerdict, boolean>;

/**
 * The popup and Safari hand-off "Checking your Still Pro access…" line (owner-approved design,
 * state S1): some Pro row is checking and none is purchased or protected.
 */
export function proAccessChecking(verdict: ProAccessVerdict): boolean {
  return CHECKING_LINE[verdict];
}

/** Which Still Pro tag the "Settings sync" heading carries (ISS-0105): "account" ("Still Pro User")
 * only when the signed-in account itself holds Still Pro, "device" ("Still Pro on this device")
 * when Still Pro is purchased but signed out or not held by the signed-in account. */
export type StillProTagKind = "account" | "device";

const TAGGED = {
  purchased: true,
  purchased_checking: false,
  purchased_verify: false,
  purchased_checking_verify: false,
  protected: false,
  protected_checking: false,
  protected_verify: false,
  protected_checking_verify: false,
  checking: false,
  verify: false,
  checking_verify: false,
  known_missing: false,
  unavailable: false,
} as const satisfies Record<ProAccessVerdict, boolean>;

/**
 * The tag shows only while Still Pro is verified as purchased (ISS-0073): released-free protection
 * alone, any hold, a locked offer and a paid-off build show none. Hosts pass the verdict of the real
 * snapshot, never the offer latch's. `account.holdsPro` is the host's answer for the signed-in
 * account; signed out it is never the account's.
 */
export function stillProTag(
  verdict: ProAccessVerdict,
  account: { readonly holdsPro?: boolean } | undefined,
): StillProTagKind | undefined {
  if (!TAGGED[verdict]) return undefined;
  return account?.holdsPro === true ? "account" : "device";
}

/**
 * The key the offer latch resets on: the account's identity, else its address, else null. The
 * popups' account carries no identity, so they key on the address; Settings keys on identity first.
 */
export function proOfferLatchKey(
  account: { readonly identity?: string; readonly address?: string } | null | undefined,
): string | null {
  return account?.identity ?? account?.address ?? null;
}

const ENDS_LATCH = {
  purchased: true,
  purchased_checking: true,
  purchased_verify: true,
  purchased_checking_verify: true,
  protected: true,
  protected_checking: true,
  protected_verify: true,
  protected_checking_verify: true,
  checking: false,
  verify: false,
  checking_verify: false,
  known_missing: false,
  unavailable: false,
} as const satisfies Record<ProAccessVerdict, boolean>;

/**
 * The access a Still Pro offer surface draws from (ISS-0032, reopened 15 Oct 2026). Once this view
 * has seen Still Pro conclusively missing (the verdict is `known_missing`), a later hold is Still
 * re-confirming the same answer, not a new one: the access cache holds Pro rows as `checking` or
 * `verification_required` whenever the account's access record changes, a freshness deadline passes
 * or one read fails, which happens during an ordinary sync or setting change. Shown raw, that hold
 * made the Still Pro card and every lock chip vanish until the popup was reopened.
 *
 * While latched, held Pro rows are drawn `locked`, so the card and the chips stay; other states
 * (free, unsupported) are drawn as they are. Any Pro row purchased or protected (verified
 * ownership) ends the latch at once and the real snapshot is drawn again; so does another account
 * (the host passes the account it shows). Display only: a locked row has no switch, so a hold can
 * never make a Pro row usable, and commands keep validating against the binding's own snapshot.
 * Purchase entries that take money must read the real snapshot instead. One latch per mounted
 * view; it never outlives the view.
 */
export function createProOfferLatch(): (
  access: BenefitAccessSnapshot,
  account?: string | null,
) => BenefitAccessSnapshot {
  let latched = false;
  let latchedFor: string | null = null;
  return (access, account = null) => {
    const verdict = proAccessVerdict(access);
    const ended = ENDS_LATCH[verdict];
    // Another account (signing in or out, or a switch) is a new answer, never a re-check.
    if (ended || account !== latchedFor) latched = false;
    latchedFor = account;
    if (verdict === "known_missing") latched = true;
    if (!latched) return access;
    const holds = proAccessHolds(verdict);
    if (!holds.checking && !holds.verify) return access;
    const states = { ...access.states };
    for (const id of PRO_ROWS)
      if (states[id] === "checking" || states[id] === "verification_required") states[id] = "locked";
    return { ...access, states };
  };
}
