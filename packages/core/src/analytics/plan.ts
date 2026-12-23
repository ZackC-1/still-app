import type { BenefitAccessSnapshot } from "@still/shared-types";
import { proAccessVerdict } from "../ui/v3/pro-access-verdict.js";
import type { AnalyticsPlan, AnalyticsTerm } from "./events.js";

/** Only a resolved winning term can refine a purchased verdict. Legacy lifetime stays "pro". */
export function analyticsPlanForAccess(
  access: Pick<BenefitAccessSnapshot, "states">,
  term?: AnalyticsTerm,
): AnalyticsPlan | undefined {
  const verdict = proAccessVerdict(access);
  if (verdict === "purchased") return term === "trial" || term === "monthly" || term === "yearly" ? term : "pro";
  if (verdict === "protected") return "grandfathered";
  if (verdict === "known_missing") return "free";
}
