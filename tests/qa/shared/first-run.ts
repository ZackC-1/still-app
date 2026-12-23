import { expect } from "@playwright/test";
import { PAID_TIER_ENABLED } from "../../../packages/shared-types/src/entitlement.js";

// The V3 journeys load the local build by default. A separate paid-tier fixture can
// opt in explicitly, as in the locked-row tests. Never infer the profile from the UI.
export const paidTierEnabled = PAID_TIER_ENABLED || process.env.STILL_TEST_PAID_TIER === "true";

export function expectFreshInstallStorage(dump: Record<string, unknown>): void {
  const keys = ["still:originalInstall", "still:settings"];
  if (paidTierEnabled) {
    keys.push("still:entitlement");
    // The paid build initializes its access cache even without a signed-in account.
    expect(dump["still:entitlement"]).toStrictEqual({
      access: { schema: 1, accountId: null, generation: 0, rights: [], revocations: [] },
    });
  }
  expect(Object.keys(dump).sort()).toEqual(keys.sort());
}
