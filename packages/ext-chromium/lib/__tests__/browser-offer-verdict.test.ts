import { describe, expect, it, vi } from "vitest";
import { accessCapabilities, initialAccessSnapshot } from "@still/core/entitlement";
import type { BrowserProOwnership } from "@still/core/ui/v3/pro-access-verdict";
import { INITIAL_BROWSER_PRO_STATE, type BrowserProState } from "../browser-pro.js";
import {
  NO_BROWSER_OFFER_ACTIONS,
  browserOfferState,
  browserOfferVerdict,
  type BrowserOfferActions,
  type BrowserOfferInput,
  type BrowserPriceStepStatus,
} from "../browser-offer-verdict.js";

// #625: the browser offer verdict. Every expected value is written as a literal, never by
// re-running the rules.
const CHECKED: BrowserProState = { ...INITIAL_BROWSER_PRO_STATE, accountChecked: true };
const READY: BrowserProState = { ...CHECKED, channel: "ready", knownAnswer: true };
const FIXTURES = {
  NO_FLOW: undefined,
  INITIAL: INITIAL_BROWSER_PRO_STATE,
  CHECKING: { ...CHECKED, channel: "checking" },
  READY,
  OPENING: { ...READY, purchase: "opening" },
  WAITING: { ...READY, purchase: "waiting" },
  FAILED: { ...READY, purchase: "failed" },
  UNAVAILABLE: { ...CHECKED, channel: "unavailable" },
  OFFLINE: { ...CHECKED, channel: "offline" },
  RESTORE_CHECKING: { ...READY, restore: { state: "checking" } },
  RESTORE_VERIFY: { ...READY, restore: { state: "verify" } },
  RESTORE_PERMISSION: { ...READY, restore: { state: "permission" } },
  RENEWING: { ...READY, renewing: true },
  OFFLINE_NONE: { ...READY, offlineNone: true },
  UNCHECKED: { ...READY, accountChecked: false, knownAnswer: false },
  SPENT: { ...READY, knownAnswer: false },
} as const satisfies Record<string, BrowserProState | undefined>;
type Fixture = keyof typeof FIXTURES;
const OWNERSHIPS = ["owned", "hidden", "none", "checking", "verify"] as const satisfies readonly BrowserProOwnership[];

function actions(): BrowserOfferActions {
  return { buy: vi.fn(), restore: vi.fn(), retry: vi.fn(), signIn: vi.fn() };
}

function input(ownership: BrowserProOwnership, fixture: Fixture, over: Partial<BrowserOfferInput> = {}): BrowserOfferInput {
  return {
    ownership,
    flow: FIXTURES[fixture],
    userId: "u1",
    observedUserId: "u1",
    canSignIn: true,
    priceLine: "$9.99 · one-time",
    ...over,
  };
}

describe("the price step", () => {
  // Columns none, checking, verify; owned and hidden are closed for every fixture.
  const STEP: Record<Fixture, [BrowserPriceStepStatus, BrowserPriceStepStatus, BrowserPriceStepStatus]> = {
    NO_FLOW: ["closed", "closed", "closed"],
    INITIAL: ["checking", "checking", "checking"],
    CHECKING: ["checking", "checking", "closed"],
    READY: ["ready", "checking", "checking"],
    OPENING: ["waiting", "waiting", "waiting"],
    WAITING: ["waiting", "waiting", "waiting"],
    FAILED: ["closed", "closed", "closed"],
    UNAVAILABLE: ["closed", "checking", "closed"],
    OFFLINE: ["closed", "checking", "closed"],
    RESTORE_CHECKING: ["checking", "checking", "checking"],
    RESTORE_VERIFY: ["checking", "checking", "checking"],
    RESTORE_PERMISSION: ["closed", "closed", "closed"],
    RENEWING: ["ready", "checking", "checking"],
    OFFLINE_NONE: ["ready", "checking", "closed"],
    UNCHECKED: ["ready", "checking", "checking"],
    SPENT: ["ready", "checking", "closed"],
  };

  it("covers all 16 fixtures", () => {
    expect(Object.keys(STEP)).toEqual(Object.keys(FIXTURES));
  });

  for (const ownership of OWNERSHIPS)
    it.each(Object.keys(FIXTURES) as Fixture[])(`${ownership} × %s`, (fixture) => {
      const [none, checking, verify] = STEP[fixture];
      const expected = { owned: "closed", hidden: "closed", none, checking, verify }[ownership];
      expect(browserOfferVerdict(input(ownership, fixture), actions()).priceStep).toBe(expected);
    });
});

describe("the card", () => {
  type Callbacks = "" | "R" | "BSRT";
  type CardRow = undefined | [ownership: string, channel: string, state?: "idle" | "pending" | "failed", callbacks?: Callbacks];
  // B onBuy, S onSignIn, R onRestore, T onRetry (Try again); a missing letter is undefined.
  const OWNED: CardRow = ["owned", "unverified", undefined, ""];
  const NONE_READY = (state: "idle" | "pending" | "failed"): CardRow => ["none", "ready", state, "BSRT"];
  const CARD: Record<Fixture, Record<Exclude<BrowserProOwnership, "owned" | "hidden">, CardRow>> = {
    NO_FLOW: { none: ["none", "unverified", undefined, ""], checking: ["checking", "unverified", undefined, ""], verify: ["verify", "unverified", undefined, ""] },
    INITIAL: { none: ["none", "unverified", undefined, "R"], checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    CHECKING: { none: ["checking", "unverified", undefined, "R"], checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    READY: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    OPENING: { none: NONE_READY("pending"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    WAITING: { none: NONE_READY("pending"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    FAILED: { none: NONE_READY("failed"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    UNAVAILABLE: { none: ["none", "unverified", undefined, "R"], checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    OFFLINE: { none: ["none", "offline", undefined, "R"], checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    RESTORE_CHECKING: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    RESTORE_VERIFY: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    RESTORE_PERMISSION: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    RENEWING: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["checking", "unverified", undefined, "R"] },
    OFFLINE_NONE: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["none", "offline", undefined, "R"] },
    UNCHECKED: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
    SPENT: { none: NONE_READY("idle"), checking: ["checking", "unverified", undefined, "R"], verify: ["verify", "unverified", undefined, "R"] },
  };

  it("covers all 16 fixtures", () => {
    expect(Object.keys(CARD)).toEqual(Object.keys(FIXTURES));
  });

  for (const ownership of OWNERSHIPS)
    it.each(Object.keys(FIXTURES) as Fixture[])(`${ownership} × %s`, (fixture) => {
      const a = actions();
      const { card, sellable } = browserOfferVerdict(input(ownership, fixture), a);
      const row: CardRow =
        ownership === "hidden" ? undefined : ownership === "owned" ? OWNED : CARD[fixture][ownership];
      if (row === undefined) {
        expect(card).toBeUndefined();
        expect(sellable).toBe(false);
        return;
      }
      const [own, channel, state, callbacks = ""] = row;
      expect(card).toBeDefined();
      expect(card!.ownership).toBe(own);
      expect(card!.channel).toBe(channel);
      expect(card!.state).toBe(state);
      if (own === "none" && channel === "ready")
        expect(card!.offer).toEqual({ price: "", checkoutPriced: true, priceLine: "$9.99 · one-time" });
      else expect(card!.offer).toBeUndefined();
      expect(card!.onBuy).toBe(callbacks.includes("B") ? a.buy : undefined);
      expect(card!.onSignIn).toBe(callbacks.includes("S") ? a.signIn : undefined);
      expect(card!.onRestore).toBe(callbacks.includes("R") ? a.restore : undefined);
      expect(card!.onRetry).toBe(callbacks.includes("T") ? a.retry : undefined);
      expect(sellable).toBe(own === "none" && channel === "ready");
    });
});

describe("the account", () => {
  it("signed out, a ready offer: no price step; Get Still Pro signs in, and Restore needs sign-in", () => {
    const a = actions();
    const verdict = browserOfferVerdict(input("none", "READY", { userId: null, observedUserId: null }), a);
    expect(verdict.priceStep).toBe("closed");
    expect(verdict.card).toMatchObject({ ownership: "none", channel: "ready" });
    expect(verdict.card!.onSignIn).toBe(a.signIn);
    expect(verdict.card!.onRestore).toBe(a.restore);
    expect(verdict.sellable).toBe(true);
    const noSignIn = browserOfferVerdict(
      input("none", "READY", { userId: null, observedUserId: null, canSignIn: false }),
      a,
    );
    expect(noSignIn.card!.onSignIn).toBeUndefined();
    expect(noSignIn.card!.onRestore).toBeUndefined();
  });

  it.each(["u0", undefined] as const)(
    "an account the flow has not observed yet (last seen %s): checking, unless owned or no flow",
    (observedUserId) => {
      const a = actions();
      expect(browserOfferVerdict(input("none", "READY", { observedUserId }), a).priceStep).toBe("checking");
      expect(browserOfferVerdict(input("owned", "READY", { observedUserId }), a).priceStep).toBe("closed");
      expect(browserOfferVerdict(input("none", "NO_FLOW", { observedUserId }), a).priceStep).toBe("closed");
    },
  );
});

describe("purity", () => {
  it("with no price line, the offer has no priceLine key", () => {
    const { card } = browserOfferVerdict(input("none", "READY", { priceLine: undefined }), actions());
    expect(card!.offer).toEqual({ price: "", checkoutPriced: true });
    expect(card!.offer).not.toHaveProperty("priceLine");
  });

  it("a card rebuild is a no-op by construction: equal inputs give equal verdicts with the same callbacks", () => {
    const a = actions();
    const first = browserOfferVerdict(input("none", "READY"), a);
    const second = browserOfferVerdict(input("none", "READY"), a);
    expect(second).toEqual(first);
    expect(second.card!.onBuy).toBe(first.card!.onBuy);
    expect(second.card!.onSignIn).toBe(first.card!.onSignIn);
    expect(second.card!.onRestore).toBe(first.card!.onRestore);
    expect(second.card!.onRetry).toBe(first.card!.onRetry);
  });

  it("the no-op actions are frozen and do nothing", () => {
    expect(Object.isFrozen(NO_BROWSER_OFFER_ACTIONS)).toBe(true);
    for (const action of Object.values(NO_BROWSER_OFFER_ACTIONS)) expect(action()).toBeUndefined();
  });
});

it("holds the offer across sign-in until the page has observed the same account", () => {
  const snapshot = initialAccessSnapshot({ paidMode:true, supported:accessCapabilities({ paidMode:true }) });
  const access = { ...snapshot, states:{ ...snapshot.states, "youtube.comments":"purchased" as const },
    term:"trial" as const, endsAt:1_800_000_000_000 };
  expect(browserOfferState(access, "new", "old", access.endsAt - 200).state).toBe("unknown");
  expect(browserOfferState(access, "new", "new", access.endsAt - 200).state).toBe("trial_ending");
  expect(browserOfferState(access, "new", "new", access.endsAt).state).toBe("trial_ended");
});
