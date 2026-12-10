import { describe, expect, it, vi } from "vitest";
import type { BenefitAccessSnapshot } from "@still/shared-types";
import { initialAccessSnapshot } from "../../entitlement/access-policy.js";
import { analyticsPlanForAccess, backgroundAnalyticsPlan } from "../plan.js";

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

  it("does not use a cold authority's result until the authority publishes it", async () => {
    let current: BenefitAccessSnapshot | null = null;
    const observed = { ...absent, states: { ...absent.states, "youtube.related": "purchased" } } as const;
    const authority = {
      currentBenefits: () => current,
      observeBenefits: vi.fn(async () => observed),
    };
    expect(backgroundAnalyticsPlan(authority)).toBeUndefined();
    expect(authority.observeBenefits).toHaveBeenCalledOnce();
    current = await authority.observeBenefits.mock.results[0]!.value;
    expect(backgroundAnalyticsPlan(authority)).toBe("pro");
    current = null;
    expect(backgroundAnalyticsPlan(authority)).toBeUndefined();
  });
});
