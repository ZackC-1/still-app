import { FEATURE_REGISTRY, PAID_TIER_ENABLED, type BenefitAccessSnapshot } from "@still/shared-types";
import type { OfferPresentation } from "./offer-presentation.js";

/** Presentation only. An expired trial can explain an otherwise unresolved Pro row.
 * Never write this projection back to the command binding or to saved settings. */
export function popupOfferAccess(access: BenefitAccessSnapshot, plans?: OfferPresentation): BenefitAccessSnapshot {
  if (!PAID_TIER_ENABLED || plans?.offer.state !== "trial_ended" || access.term !== "trial" ||
      access.endsAt !== plans.offer.endsAt || access.endsAt > Date.now()) return access;
  const states = { ...access.states };
  for (const row of FEATURE_REGISTRY) {
    if (row.tier === "pro" && states[row.id] === "verification_required") states[row.id] = "locked";
  }
  return { ...access, states };
}

/** A dated status remains useful when the app is offline and sync shows an error. */
export function popupOfferVisible(plans: OfferPresentation | undefined, locked: boolean, clear: boolean) {
  if (!PAID_TIER_ENABLED || !plans) return locked && clear;
  switch (plans.offer.state) {
    case "unknown":
    case "owned_lifetime":
      return false;
    case "trial_available":
    case "trial_available_signed_out":
    case "plans_only":
      return locked && clear;
    default:
      return true;
  }
}

/** Observe the actual card inside the scrolling popup, including after a hidden tab returns. */
export function observePopupOffer(root: HTMLElement | undefined, shown: (() => void) | undefined) {
  if (!PAID_TIER_ENABLED) return;
  const card = root?.querySelector(".pro-entry");
  if (!card || !shown || typeof IntersectionObserver === "undefined") return;
  let live = true;
  let visible = false;
  const report = () => {
    if (!live || !visible || !card.isConnected || document.visibilityState !== "visible") return;
    live = false;
    shown();
  };
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.target === card) visible = entry.isIntersecting;
    report();
  });
  observer.observe(card);
  document.addEventListener("visibilitychange", report);
  return () => {
    live = false;
    observer.disconnect();
    document.removeEventListener("visibilitychange", report);
  };
}
