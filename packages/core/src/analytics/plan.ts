import type { BenefitAccessSnapshot } from "@still/shared-types";
import { proAccessVerdict } from "../ui/v3/pro-access-verdict.js";
import type { AnalyticsPlan } from "./events.js";

export function analyticsPlanForAccess(access: Pick<BenefitAccessSnapshot, "states">): AnalyticsPlan | undefined {
  const verdict = proAccessVerdict(access);
  if (verdict === "purchased") return "pro";
  if (verdict === "protected") return "grandfathered";
  if (verdict === "known_missing") return "free";
}
