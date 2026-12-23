import { describe, expect, it, vi } from "vitest";
import {
  NativeBridge,
  NATIVE_PURCHASE_DEADLINE_MS,
  type NativeLifetimeOffering,
} from "../bridge.js";
import type { StillBridgeWindow } from "../../storage/wkwebview-adapter.js";

const offer: NativeLifetimeOffering = {
  productId: "still_pro_v3",
  offeringId: "still_pro_v3",
  packageId: "$rc_lifetime",
  package: "still-pro-v3",
  kind: "lifetime",
  price: "9,99 €",
  currencyCode: "EUR",
};
function host(
  reply: (message: { kind: string; offer?: unknown }) => Promise<unknown>,
) {
  const post = vi.fn(reply);
  const bridge = new NativeBridge({
    webkit: { messageHandlers: { still: { postMessage: post } } },
  } as StillBridgeWindow);
  return { bridge, post };
}

describe("native scoped Pro feedback", () => {
  it("retains closed new-purchase evidence only on verified purchase outcomes", async () => {
    const evidence = {productId:"still_pro_v3",bundleId:"com.chartash.still",signedTransaction:"a.b.c"};
    const base = {outcome:"purchased",receipt:"entitled",productId:"still_pro_v3"};
    const valid = host(async () => ({...base,newPurchaseEvidence:evidence}));
    expect((await valid.bridge.purchasePro(offer)).newPurchaseEvidence).toEqual(evidence);
    for (const value of [{...evidence,extra:"untrusted"},{...evidence,productId:"still_sync"},{...evidence,signedTransaction:"x".repeat(24_001)}]) {
      const bad = host(async () => ({...base,newPurchaseEvidence:value}));
      const result = await bad.bridge.purchasePro(offer);
      expect(result.outcome).toBe("purchased");
      expect(result.newPurchaseEvidence).toBeUndefined();
    }
    const restored=host(async()=>({...base,outcome:"restored",newPurchaseEvidence:evidence}));
    expect((await restored.bridge.restorePro()).newPurchaseEvidence).toBeUndefined();
  });

  it("preserves the exact localized lifetime tuple and posts that displayed offer", async () => {
    const { bridge, post } = host(async (message) =>
      message.kind === "proOffering"
        ? { offer }
        : {
            outcome: "purchased",
            receipt: "entitled",
            productId: "still_pro_v3",
          },
    );
    expect(await bridge.proOffering()).toEqual(offer);
    expect(await bridge.purchasePro(offer)).toEqual({
      outcome: "purchased",
      receipt: "entitled",
      productId: "still_pro_v3",
    });
    expect(post).toHaveBeenLastCalledWith({ kind: "purchasePro", offer });
  });

  it.each([
    { ...offer, offeringId: "default" },
    { ...offer, packageId: "$rc_annual" },
    { ...offer, productId: "still_sync" },
    { ...offer, kind: "subscription" },
    { ...offer, price: " " },
    { ...offer, currencyCode: "eur" },
    { ...offer, entitled: true },
  ])("rejects unavailable or arbitrary offer metadata %j", async (invalid) => {
    const { bridge, post } = host(async () => ({ offer: invalid }));
    expect(await bridge.proOffering()).toBeNull();
    expect(
      await bridge.purchasePro(invalid as NativeLifetimeOffering),
    ).toMatchObject({ outcome: "unavailable" });
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([
    { outcome: "purchased", receipt: "noSignal" },
    { outcome: "purchased", receipt: "entitled", productId: "still_sync" },
    {
      outcome: "restored",
      receipt: "verifiedNotEntitled",
      productId: "still_sync",
    },
  ])("never promotes unverified feedback to success %j", async (reply) => {
    const { bridge } = host(async () => reply);
    expect((await bridge.purchasePro(offer)).outcome).toBe("pending");
  });

  it.each([
    "cancelled",
    "pending",
    "unavailable",
    "staleIdentity",
    "failed",
    "nothing",
  ] as const)("preserves the conclusive native outcome %s", async (outcome) => {
    const { bridge } = host(async () => ({ outcome, receipt: "noSignal" }));
    expect(await bridge.restorePro()).toEqual({ outcome, receipt: "noSignal" });
  });

  it("restores a verified historical product without calling account attachment", async () => {
    const { bridge, post } = host(async () => ({
      outcome: "restored",
      receipt: "entitled",
      productId: "still_sync",
    }));
    expect((await bridge.restorePro()).outcome).toBe("restored");
    expect(post).toHaveBeenCalledExactlyOnceWith({ kind: "restorePro" });
  });

  it("rejects contradictory nothing-to-restore and fabricated boolean grants", async () => {
    for (const reply of [
      { outcome: "nothing", receipt: "entitled", productId: "still_pro_v3" },
      {
        outcome: "purchased",
        receipt: "entitled",
        productId: "still_pro_v3",
        entitled: true,
      },
    ]) {
      expect((await host(async () => reply).bridge.restorePro()).outcome).toBe(
        "failed",
      );
    }
  });

  it("bounds a silent purchase as unsettled and a silent restore as failed, never nothing or pending", async () => {
    // ISS-0134: a purchase reply that never comes means nothing is known, so nothing goes to
    // verification; the host waits for the same purchase again instead.
    vi.useFakeTimers();
    try {
      const { bridge } = host(() => new Promise(() => {}));
      const buy = bridge.purchasePro(offer),
        restore = bridge.restorePro();
      await vi.advanceTimersByTimeAsync(NATIVE_PURCHASE_DEADLINE_MS);
      expect(await buy).toEqual({ outcome: "unsettled", receipt: "noSignal" });
      expect(await restore).toEqual({ outcome: "failed", receipt: "noSignal" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a join waits for the purchase native already started and never re-posts a plain buy (ISS-0134)", async () => {
    const { bridge, post } = host(async (message) =>
      "join" in message
        ? { outcome: "cancelled", receipt: "noSignal" }
        : { outcome: "unsettled", receipt: "noSignal" },
    );
    expect(await bridge.purchasePro(offer)).toEqual({ outcome: "unsettled", receipt: "noSignal" });
    expect(post).toHaveBeenLastCalledWith({ kind: "purchasePro", offer });
    expect(await bridge.purchasePro(offer, { join: true })).toEqual({ outcome: "cancelled", receipt: "noSignal" });
    expect(post).toHaveBeenLastCalledWith({ kind: "purchasePro", offer, join: true });
    // Only an actual join carries the flag; a plain buy posts exactly what it always did.
    expect(await bridge.purchasePro(offer, { join: false })).toEqual({ outcome: "unsettled", receipt: "noSignal" });
    expect(post).toHaveBeenLastCalledWith({ kind: "purchasePro", offer });
  });

  it("a refused purchase or join reply is pending, never a wait to repeat", async () => {
    // Native refused the reply (the revocation fence) after the purchase may have completed. The
    // host must verify the device, not join again: a join would meet the same refusal at once.
    const refused = host(async () => { throw new Error("still: Apple revocation commit requires verification"); });
    expect(await refused.bridge.purchasePro(offer)).toEqual({ outcome: "pending", receipt: "noSignal" });
    expect(await refused.bridge.purchasePro(offer, { join: true })).toEqual({ outcome: "pending", receipt: "noSignal" });
    expect(refused.post).toHaveBeenCalledTimes(2);
    // A refused Restore keeps its own failed answer.
    expect(await refused.bridge.restorePro()).toEqual({ outcome: "failed", receipt: "noSignal" });
  });

  it("a failed store action with a verified sellable receipt awaits local verification (ISS-0136)", async () => {
    for (const outcome of ["failed", "staleIdentity"]) {
      const rescued = host(async () => ({ outcome, receipt: "entitled", productId: "still_pro_v3" }));
      expect(await rescued.bridge.purchasePro(offer)).toEqual({ outcome: "pending", receipt: "entitled", productId: "still_pro_v3" });
      // The Still Pro Restore takes the same rule: an entitled device receipt is verified, not failed.
      expect(await rescued.bridge.restorePro()).toEqual({ outcome: "pending", receipt: "entitled", productId: "still_pro_v3" });
      // Without a sellable receipt the store's answer stands; the historical product rescues nothing.
      expect((await host(async () => ({ outcome, receipt: "noSignal" })).bridge.purchasePro(offer)).outcome).toBe(outcome);
      expect((await host(async () => ({ outcome, receipt: "verifiedNotEntitled", productId: "still_pro_v3" })).bridge.purchasePro(offer)).outcome).toBe(outcome);
      expect((await host(async () => ({ outcome, receipt: "entitled", productId: "still_sync" })).bridge.purchasePro(offer)).outcome).toBe(outcome);
    }
    // The waited answer passes through as itself, with nothing to verify.
    expect(await host(async () => ({ outcome: "unsettled", receipt: "noSignal" })).bridge.purchasePro(offer)).toEqual({ outcome: "unsettled", receipt: "noSignal" });
  });

  it("only transports bounded functional JWS evidence without caller identity or access flags", async () => {
    const evidence = {
      productId: "still_pro_v3",
      bundleId: "org.example.Still",
      signedTransaction: "header.payload.signature",
    };
    const { bridge, post } = host(async () => ({ evidence }));
    expect(await bridge.applePurchaseEvidence()).toEqual(evidence);
    expect(post).toHaveBeenCalledExactlyOnceWith({
      kind: "applePurchaseEvidence",
    });
    expect(
      await host(async () => ({
        evidence: { ...evidence, entitled: true },
      })).bridge.applePurchaseEvidence(),
    ).toBeNull();
    expect(
      await host(async () => ({
        evidence: { ...evidence, signedTransaction: "plain receipt" },
      })).bridge.applePurchaseEvidence(),
    ).toBeNull();
  });

  it("reads only the fixed pending Pro route and acknowledges the exact displayed revision", async () => {
    const { bridge, post } = host(async (message) =>
      message.kind === "pendingAppRoute"
        ? { pending: { route: "pro", revision: 2 } }
        : { ok: true, revision: 2 },
    );
    expect(await bridge.pendingAppRoute()).toEqual({
      route: "pro",
      revision: 2,
    });
    expect(await bridge.acknowledgeAppRoute(2)).toBe(true);
    expect(await bridge.acknowledgeAppRoute(1)).toBe(false);
    expect(post).toHaveBeenLastCalledWith({
      kind: "acknowledgeAppRoute",
      revision: 1,
    });
    const count = post.mock.calls.length;
    expect(await bridge.acknowledgeAppRoute(NaN)).toBe(false);
    expect(post).toHaveBeenCalledTimes(count);
  });

  it("reads the fixed pending sync route", async () => {
    const { bridge } = host(async () => ({ pending: { route: "sync", revision: 7 } }));
    expect(await bridge.pendingAppRoute()).toEqual({ route: "sync", revision: 7 });
  });

  it.each([
    { route: "checkout", revision: 2 },
    { route: "sign-in", revision: 2 },
    { route: "still://sync", revision: 2 },
    { route: "sync", revision: -1 },
    { route: "sync", revision: 2, email: "other" },
    { route: "pro", revision: "2" },
    { route: "pro", revision: 1.5 },
    { route: "pro", revision: 2, accountId: "other" },
  ])("rejects arbitrary app navigation input %j", async (pending) => {
    expect(
      await host(async () => ({ pending })).bridge.pendingAppRoute(),
    ).toBeNull();
  });
});

describe("native historical purchase fact (ISS-0132)", () => {
  it("is true only for the exact closed reply", async () => {
    const { bridge, post } = host(async () => ({ historicalPurchase: true }));
    expect(await bridge.appleHistoricalPurchase()).toBe(true);
    expect(post).toHaveBeenCalledExactlyOnceWith({ kind: "appleHistoricalPurchase" });
    for (const reply of [
      { historicalPurchase: false },
      { historicalPurchase: "true" },
      { historicalPurchase: true, extra: 1 },
      {},
      null,
    ]) expect(await host(async () => reply).bridge.appleHistoricalPurchase()).toBe(false);
    expect(await host(async () => { throw new Error("refused"); }).bridge.appleHistoricalPurchase()).toBe(false);
  });
});

describe("Apple plan catalog and receipt binding", () => {
  const monthly = { ...offer, kind: "monthly", productId: "still_pro_monthly", packageId: "$rc_monthly", price: "0,99 €" } as const;
  const yearly = { ...offer, kind: "yearly", productId: "still_pro_yearly", packageId: "$rc_annual", price: "5,99 €" } as const;
  it("reads only a complete catalog of three consistent, correctly paired products", async () => {
    const { bridge } = host(async () => ({ offers: [yearly, offer, monthly] }));
    expect(await bridge.proOfferings()).toEqual({ lifetime: offer, monthly, yearly });
    for (const offers of [[yearly, monthly], [monthly, monthly, offer], [monthly, offer, { ...yearly, currencyCode: "USD" }],
      [offer, yearly, { ...monthly, packageId: "$rc_annual" }], [offer, yearly, { ...monthly, productId: "still_pro_trial_30d" }]]) {
      expect(await host(async () => ({ offers })).bridge.proOfferings()).toBeNull();
    }
  });
  it.each([monthly, yearly])("joins the selected $kind product and never counts another receipt as its sale", async selected => {
    const evidence = { productId: selected.productId, bundleId: "com.chartash.still", signedTransaction: "a.b.c" };
    const result = { outcome: "purchased", receipt: "entitled", productId: selected.productId, newPurchaseEvidence: evidence };
    const { bridge, post } = host(async () => result);
    expect(await bridge.purchasePro(selected, { join: true })).toEqual(result);
    expect(post).toHaveBeenCalledWith({ kind: "purchasePro", offer: selected, join: true });
    const other = await bridge.purchasePro(offer);
    expect(other.outcome).toBe("pending");
    expect(other.newPurchaseEvidence).toBeUndefined();
  });
  it("keeps the displayed lifetime price tuple stable across single-offer and catalog replies", async () => {
    const single = await host(async () => ({ offer })).bridge.proOffering();
    const catalog = await host(async () => ({ offers: [monthly, yearly, offer] })).bridge.proOffering();
    // The host compares the serialized tuples again before dispatching a purchase.
    expect(single).toEqual(offer);
    expect(JSON.stringify(single)).toBe(JSON.stringify(catalog));
  });
  it.each([monthly, yearly, offer])("does not turn a $kind receipt returned by restore into a new sale", async selected => {
    const evidence = { productId: selected.productId, bundleId: "com.chartash.still", signedTransaction: "a.b.c" };
    const result = { outcome: "purchased", receipt: "entitled", productId: selected.productId, newPurchaseEvidence: evidence };
    const { bridge } = host(async () => result);
    expect(await bridge.restorePro()).toEqual({ outcome: "pending", receipt: "entitled", productId: selected.productId });
  });
  it("does not reuse a monthly transaction as evidence for a yearly purchase", async () => {
    const evidence = { productId: monthly.productId, bundleId: "com.chartash.still", signedTransaction: "a.b.c" };
    const { bridge } = host(async () => ({
      outcome: "purchased", receipt: "entitled", productId: yearly.productId, newPurchaseEvidence: evidence,
    }));
    expect(await bridge.purchasePro(yearly)).toEqual({ outcome: "purchased", receipt: "entitled", productId: yearly.productId });
    expect(await bridge.purchasePro(monthly)).toEqual({ outcome: "pending", receipt: "entitled", productId: yearly.productId });
  });
  it("only forwards the exact zero-price backup evidence for an identified session", async () => {
    const transaction = { productId: "still_pro_trial_30d", bundleId: "com.chartash.still", signedTransaction: "a.b.c" };
    const { bridge, post } = host(async () => ({ outcome: "purchased", evidence: transaction }));
    const account = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const session = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    expect(await bridge.purchaseTrial(account, "")).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(await bridge.purchaseTrial(account, session)).toEqual(transaction);
    expect(post).toHaveBeenCalledWith({ kind: "purchaseTrial", accountId: account, sessionId: session });
    const wrong = host(async () => ({ outcome: "purchased", evidence: { ...transaction, productId: "still_pro_v3" } }));
    expect(await wrong.bridge.purchaseTrial(account, session)).toBeNull();
  });
  it("limits the device renewal reminder to display facts about an Apple subscription", async () => {
    const subscription = { store: "apple", term: "yearly", expires_at: 1800000000000, billing_retry: false, auto_renew: true };
    expect(await host(async () => ({ subscription })).bridge.appleDeviceSubscription()).toEqual(subscription);
    for (const invalid of [{ ...subscription, store: "web" }, { ...subscription, transaction: "unexpected" }, { ...subscription, expires_at: -1 }]) {
      expect(await host(async () => ({ subscription: invalid })).bridge.appleDeviceSubscription()).toBeNull();
    }
  });
});

describe("Apple subscription management after a lifetime upgrade", () => {
  it("asks native to consume the authorization without supplying purchase or account data", async () => {
    const { bridge, post } = host(async () => ({ ok: true }));
    expect(await bridge.manageSubscriptionsAfterPurchase()).toBe(true);
    expect(post).toHaveBeenCalledExactlyOnceWith({ kind: "manageSubscriptionsAfterPurchase" });
  });

  it("rejects denied, unrecognized and unavailable native replies without retrying", async () => {
    for (const reply of [null, true, { ok: false }, { ok: "true" }, { ok: true, extra: "unknown" }]) {
      const { bridge, post } = host(async () => reply);
      expect(await bridge.manageSubscriptionsAfterPurchase()).toBe(false);
      expect(post).toHaveBeenCalledOnce();
    }
    const unavailable = host(async () => { throw new Error("closed"); });
    expect(await unavailable.bridge.manageSubscriptionsAfterPurchase()).toBe(false);
    expect(unavailable.post).toHaveBeenCalledOnce();
  });
});
