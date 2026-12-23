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

it("uses the verified winning term only for unambiguous access", () => {
  const states = { ...absent.states, "youtube.related": "purchased" } as const;
  for (const term of ["trial", "monthly", "yearly"] as const) {
    expect(analyticsPlanForAccess({ states }, term)).toBe(term);
    expect(analyticsPlanForAccess({ states: { ...states, "youtube.autoplay": "checking" } }, term)).toBeUndefined();
    expect(analyticsPlanForAccess({ states: { ...states, "youtube.related": "locked" } }, term)).toBe("free");
  }
  expect(analyticsPlanForAccess({ states }, "lifetime")).toBe("pro");
});
