import type { UiAnalytics } from "@still/core/ui";
import { proAccessVerdict, proOfferState, type OfferState } from "@still/core/ui/v3/pro-access-verdict";
import type { BenefitAccessSnapshot } from "@still/shared-types";

type Placement = "popup" | "trial_ending" | "trial_ended";
type Action = "start_trial" | "see_plans";

export function safariPopupReporter(analytics: Pick<UiAnalytics, "track">) {
  // One opening may cross an expiry, or refresh the same snapshot many times.
  const reported = new Set<string>();
  return {
    shown(placement: Placement, offer: "trial" | "plans") {
      const key = placement + offer;
      if (reported.has(key)) return;
      reported.add(key);
      try {
        analytics.track("offer_shown", { placement, offer, where: "popup" });
      } catch { /* Reporting must never interrupt the popup. */ }
    },
    tapped(placement: Placement | "locked_control", action: Action) {
      try {
        analytics.track("offer_tapped", { placement, action, where: "popup" });
      } catch { /* Even a failed analytics port must leave the app reachable. */ }
    },
  };
}

/** Native owns the signed projection. The extension never infers eligibility from a missing
 * account proof. Only the app knows whether a signed-in person already used their trial. */
export function safariPopupOffer(
  access: BenefitAccessSnapshot,
  userId: string | null | undefined,
  reachable: boolean,
  now: number,
  report: ReturnType<typeof safariPopupReporter>,
  openPro: () => void,
) {
  let offer: OfferState = proOfferState(access, userId, now);
  if (proAccessVerdict(access) === "known_missing" && !access.offer && (userId || !reachable)) {
    offer = { state: "plans_only", reason: "unavailable" };
  }
  const placement = offer.state === "trial_ended" || offer.state === "trial_ending" ? offer.state : "popup";
  const canTry = offer.state === "trial_available" || offer.state === "trial_available_signed_out";
  const handOff = (action: Action) => {
    report.tapped(placement, action);
    openPro();
  };
  return {
    model: {
      offer,
      onTrial: canTry ? () => handOff("start_trial") : undefined,
      onPlans: () => handOff("see_plans"),
    },
    onShown: () => report.shown(placement, canTry ? "trial" : "plans"),
  };
}
