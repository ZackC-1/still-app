import type { BenefitAccessSnapshot } from "@still/shared-types";
import type { ChromeEntitlementAdapter } from "../entitlement/chrome-adapter.js";
import { proAccessVerdict } from "../ui/v3/pro-access-verdict.js";
import type { AnalyticsPlan } from "./events.js";

export function analyticsPlanForAccess(access: Pick<BenefitAccessSnapshot, "states">): AnalyticsPlan | undefined {
  const verdict = proAccessVerdict(access);
  if (verdict === "purchased") return "pro";
  if (verdict === "protected") return "grandfathered";
  if (verdict === "known_missing") return "free";
}

/** Reuse the background authority's scoped projection. A cold or stale read only prepares the
 * next event: never delay the current observation or guess a plan while access is unknown. */
export function backgroundAnalyticsPlan(
  authority: Pick<ChromeEntitlementAdapter, "currentBenefits" | "observeBenefits">,
): AnalyticsPlan | undefined {
  const access = authority.currentBenefits();
  if (access) return analyticsPlanForAccess(access);
  void authority.observeBenefits().catch(() => {});
}
