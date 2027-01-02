import type { BenefitAccessSnapshot } from "@still/shared-types";
import { describe, expect, it } from "vitest";
import { initialAccessSnapshot } from "../../entitlement/access-policy.js";
import { analyticsPlanForAccess } from "../plan.js";

const absent = initialAccessSnapshot({ paidMode: false, supported: new Set() });

describe("analytics plan from the access verdict", () => {
  it.each([
    ["purchased", "pro"],
    ["protected", "grandfathered"],
    ["locked", "free"],
    ["checking", undefined],
    ["verification_required", undefined],
    ["free", undefined],
    ["unsupported", undefined],
  ] as const)("maps %s to %s", (state, plan) => {
    const states = { ...absent.states, "youtube.related": state };
    for (const key of Object.keys(states) as (keyof typeof states)[]) {
      if (key !== "youtube.related") states[key] = "unsupported";
    }
    expect(analyticsPlanForAccess({ states })).toBe(plan);
  });

  it("leaves mixed hold verdicts unlabeled", () => {
    const states = { ...absent.states, "youtube.related": "purchased", "youtube.autoplay": "checking" } as const;
    expect(analyticsPlanForAccess({ states })).toBeUndefined();
  });
});

it("uses the winning access term and never infers a purchase from an offer alone", () => {
  const states = { ...absent.states, "youtube.related": "purchased" } as const;
  for (const term of ["monthly", "yearly"] as const) {
    const offer: NonNullable<BenefitAccessSnapshot["offer"]> = {
      trial: "used", apple_backup_trial_enabled: false,
      subscription: { store: "web", term, expires_at: Date.now() + 60_000, auto_renew: true, billing_retry: false },
    };
    const access = { states, offer, term: "subscription" } as const;
    expect(analyticsPlanForAccess(access)).toBe(term);
    expect(analyticsPlanForAccess({ ...access, term: "trial" })).toBe("trial");
    expect(analyticsPlanForAccess({ ...access, term: "lifetime" })).toBe("pro");
    expect(analyticsPlanForAccess({ states, offer })).toBe("pro");
    expect(analyticsPlanForAccess({ ...access, states: { ...states, "youtube.autoplay": "checking" } })).toBeUndefined();
    expect(analyticsPlanForAccess({ ...access, states: { ...states, "youtube.related": "locked" } })).toBe("free");
  }
  expect(analyticsPlanForAccess({ states, term: "trial" })).toBe("trial");
  expect(analyticsPlanForAccess({ states, term: "subscription" })).toBe("pro");
});
