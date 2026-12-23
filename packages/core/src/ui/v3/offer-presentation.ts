import type { OfferState } from "./offer-state.js";

export const planTerms = ["monthly", "yearly", "lifetime"] as const;
export type PlanTerm = typeof planTerms[number];
export type PlanPrices = Readonly<Record<PlanTerm, string>>;

export interface OfferPresentation {
  offer: OfferState;
  trial?: "idle" | "busy" | "failed";
  onTrial?: () => void;
  onPlans?: () => void;
  onDismissEnding?: () => void;
  endingDismissed?: boolean;
  onManage?: () => void;
  onManageOther?: () => void;
  managementFailed?: boolean;
  twoRenewals?: boolean;
}

/** V3 hosts supply the card with the offer. The shared popup and settings also run in 2.x. */
export interface CardPresentation extends OfferPresentation {
  card: typeof import("./TrialStatusCard.svelte").default;
}

export interface PlanPresentation extends OfferPresentation {
  /** The host supplies the complete verified price set or omits it. */
  prices?: PlanPrices;
  /** Only a resumed choice overrides the first visit’s lifetime default. */
  initialTerm?: PlanTerm;
  onSelect?: (term: PlanTerm) => void;
  onBuyPlan?: (term: PlanTerm) => void;
  variant?: "control" | "lifetime_first";
}

export function trialAvailable(offer: OfferState): boolean {
  return offer.state === "trial_available" || offer.state === "trial_available_signed_out";
}
