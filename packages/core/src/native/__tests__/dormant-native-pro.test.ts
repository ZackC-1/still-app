import { expect, it, vi } from "vitest";
import { NativeBridge, type NativeLifetimeOffering } from "../bridge.js";
import type { StillBridgeWindow } from "../../storage/wkwebview-adapter.js";

vi.mock("@still/shared-types", async importOriginal => ({
  ...await importOriginal<typeof import("@still/shared-types")>(),
  PAID_TIER_ENABLED: false,
}));

it("keeps the old lifetime read but refuses trial, recurring purchase and management messages", async () => {
  const offer: NativeLifetimeOffering = {
    kind: "lifetime", package: "still-pro-v3", offeringId: "still_pro_v3", productId: "still_pro_v3",
    packageId: "$rc_lifetime", currencyCode: "USD", price: "$9.99",
  };
  const post = vi.fn(async () => ({ offer }));
  const bridge = new NativeBridge({
    webkit: { messageHandlers: { still: { postMessage: post } } },
  } as StillBridgeWindow);
  expect(await bridge.purchaseTrial(crypto.randomUUID(), crypto.randomUUID())).toBeNull();
  expect(await bridge.proOfferings()).toBeNull();
  expect(await bridge.proBuild()).toBeNull();
  expect(await bridge.appleDeviceSubscription()).toBeNull();
  expect(await bridge.manageSubscriptionsAfterPurchase()).toBe(false);
  expect(await bridge.manageWebSubscription("https://billing.stripe.com/p/session/example")).toBe(false);
  expect(await bridge.purchasePro({
    ...offer, productId: "still_pro_monthly", packageId: "$rc_monthly", kind: "monthly",
  })).toMatchObject({ receipt: "noSignal" });
  expect(post).not.toHaveBeenCalled();
  expect(await bridge.proOffering()).toEqual(offer);
  expect(post).toHaveBeenCalledExactlyOnceWith({ kind: "proOffering" });
});
