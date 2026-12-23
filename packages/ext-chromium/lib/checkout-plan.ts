import type { UiCheckout } from "@still/core/ui";

export type WebPlanTerm = "monthly" | "yearly" | "lifetime";
export interface PlanCheckout {
  createPlanCheckout(term: WebPlanTerm, amountMinor: number): ReturnType<UiCheckout["createCheckout"]>;
}

export function isWebPlanTerm(value: unknown): value is WebPlanTerm {
  return value === "monthly" || value === "yearly" || value === "lifetime";
}

export function isWebAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000;
}
