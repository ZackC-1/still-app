import type { AccountOfferFacts } from "@still/shared-types";
import { isSafeAccessInteger } from "./access-proof.js";

export function readOffer(value: unknown): AccountOfferFacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const offer = value as Record<string, unknown>;
  if (Object.keys(offer).sort().join(",") !== "apple_backup_trial_enabled,subscription,trial" ||
      typeof offer.apple_backup_trial_enabled !== "boolean" ||
      (offer.trial !== "never" && offer.trial !== "running" && offer.trial !== "used" && offer.trial !== "unavailable")) return null;
  let subscription: AccountOfferFacts["subscription"] = null;
  if (offer.subscription !== null) {
    if (!offer.subscription || typeof offer.subscription !== "object" || Array.isArray(offer.subscription)) return null;
    const s = offer.subscription as Record<string, unknown>;
    if (Object.keys(s).sort().join(",") !== "auto_renew,billing_retry,expires_at,store,term" ||
        (s.store !== "apple" && s.store !== "web") || (s.term !== "monthly" && s.term !== "yearly") ||
        !isSafeAccessInteger(s.expires_at) || typeof s.auto_renew !== "boolean" || typeof s.billing_retry !== "boolean") return null;
    subscription = Object.freeze({ store: s.store, term: s.term, expires_at: s.expires_at, auto_renew: s.auto_renew, billing_retry: s.billing_retry });
  }
  return Object.freeze({ trial: offer.trial, apple_backup_trial_enabled: offer.apple_backup_trial_enabled, subscription });
}
