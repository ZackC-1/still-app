import type { AccountOfferFacts, AccessTerm } from "@still/shared-types";

const DAY_MS = 86_400_000;
type Subscription = AccountOfferFacts["subscription"];
export type OfferAccess =
  | { readonly term: "lifetime"; readonly endsAt: null }
  | { readonly term: Exclude<AccessTerm, "lifetime">; readonly endsAt: number };

export type OfferState =
  | { readonly state: "owned_lifetime"; readonly subscription: Subscription; readonly renewalReminder: boolean }
  | { readonly state: "subscribed"; readonly endsAt: number; readonly subscription: Subscription }
  | { readonly state: "trial_active" | "trial_ending"; readonly endsAt: number; readonly daysLeft: number; readonly statusLine: string }
  | { readonly state: "trial_ended" | "plan_ended"; readonly endsAt: number }
  | { readonly state: "plans_only"; readonly reason: "used" | "unavailable" }
  | { readonly state: "trial_available" | "trial_available_signed_out" | "unknown" };

/** Display only. Null means confirmed absence. An unknown observation cannot establish eligibility. */
export function offerState(
  accountAccess: OfferAccess | "signed_out" | "unknown" | null,
  deviceAccess: OfferAccess | "unknown" | null,
  offerFacts: AccountOfferFacts | undefined,
  now: number,
): OfferState {
  if (!Number.isSafeInteger(now) || now < 0) return { state: "unknown" };
  const facts = accountAccess === "signed_out" ? undefined : offerFacts;
  const subscription = facts?.subscription ?? null;
  const rights = [accountAccess, deviceAccess].filter((right): right is OfferAccess =>
    typeof right === "object" && right !== null);
  if (rights.some(right => right.term === "lifetime")) {
    return { state: "owned_lifetime", subscription, renewalReminder: subscription?.auto_renew === true };
  }
  const dated = rights.filter(right => right.term !== "lifetime").sort((a, b) => b.endsAt - a.endsAt);
  const plan = dated.find(right => right.term === "subscription" && right.endsAt > now);
  if (plan) return { state: "subscribed", subscription, endsAt: subscription?.expires_at ?? plan.endsAt };
  const trial = dated.find(right => right.term === "trial" && right.endsAt > now);
  if (trial) {
    const daysLeft = Math.ceil((trial.endsAt - now) / DAY_MS);
    const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(trial.endsAt);
    return {
      state: daysLeft <= 4 ? "trial_ending" : "trial_active",
      endsAt: trial.endsAt, daysLeft,
      statusLine: `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left, ends ${date}`,
    };
  }
  if (accountAccess === "unknown" || deviceAccess === "unknown") return { state: "unknown" };
  // A renewing subscriber's proof can outlive the current billing period. An expired
  // verification window alone does not tell us whether the store renewed their plan.
  if (subscription && (subscription.auto_renew || subscription.billing_retry || subscription.expires_at > now)) {
    return { state: "unknown" };
  }
  const expired = dated[0];
  if (expired?.term === "trial") return { state: "trial_ended", endsAt: expired.endsAt };
  if (subscription) return { state: "plan_ended", endsAt: subscription.expires_at };
  if (expired) return facts ? { state: "plan_ended", endsAt: expired.endsAt } : { state: "unknown" };
  if (accountAccess === "signed_out") return { state: "trial_available_signed_out" };
  if (!facts || facts.trial === "running") return { state: "unknown" };
  if (facts.trial === "never") return { state: "trial_available" };
  return { state: "plans_only", reason: facts.trial };
}
