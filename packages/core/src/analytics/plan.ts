import type { BenefitAccessSnapshot } from "@still/shared-types";
import { proAccessVerdict } from "../ui/v3/pro-access-verdict.js";
import { OFFER_ANALYTICS_ENABLED, type AnalyticsPlan } from "./events.js";

/** Only a resolved winning term can refine a purchased verdict. Legacy lifetime stays "pro". */
export function analyticsPlanForAccess(
  access: Pick<BenefitAccessSnapshot, "states" | "term" | "offer">,
): AnalyticsPlan | undefined {
  const verdict = proAccessVerdict(access);
  if (verdict === "purchased") {
    if (OFFER_ANALYTICS_ENABLED && access.term === "trial") return "trial";
    if (OFFER_ANALYTICS_ENABLED && access.term === "subscription") {
      const term = access.offer?.subscription?.term;
      if (term === "monthly" || term === "yearly") return term;
    }
    return "pro";
  }
  if (verdict === "protected") return "grandfathered";
  if (verdict === "known_missing") return "free";
}
