import { type AccessEnvironment, type AccountOfferFacts, PAID_ACCESS_WINDOW_MS } from "@still/shared-types";
import type { AccountRight, AccessSigner } from "./access-issuer.ts";

export type ServerAccountRight = AccountRight & (
  | { readonly term: "lifetime"; readonly provider_source: "revenuecat" | "apple";
      readonly provider_product: "still_sync" | "still_pro_v3"; readonly expires_at: null;
      readonly auto_renew: null; readonly billing_retry: null }
  | { readonly term: "trial"; readonly provider_source: "still"; readonly provider_product: "still_pro_v3";
      readonly expires_at: number; readonly auto_renew: null; readonly billing_retry: null }
  | { readonly term: "subscription"; readonly provider_source: "revenuecat" | "apple";
      readonly provider_product: "still_pro_monthly" | "still_pro_yearly"; readonly expires_at: number;
      readonly auto_renew: boolean; readonly billing_retry: boolean }
);

export interface AccountRightsSnapshot {
  readonly holder: string;
  readonly environment: AccessEnvironment;
  readonly issuer_time: number;
  readonly trial: "never" | "used" | "running";
  readonly rights: readonly ServerAccountRight[];
}

const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const safe = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function validServerRight(r: unknown): r is ServerAccountRight {
  if (!object(r) || !uuid(r.right) || !uuid(r.holder) || !safe(r.revision) || !safe(r.verified_at) ||
    !safe(r.verified_at + PAID_ACCESS_WINDOW_MS)) return false;
  const paid = r.provider_source === "apple" || r.provider_source === "revenuecat";
  if (r.term === "subscription") return paid && (r.provider_product === "still_pro_monthly" || r.provider_product === "still_pro_yearly") &&
    safe(r.expires_at) && r.expires_at > r.verified_at && typeof r.auto_renew === "boolean" && typeof r.billing_retry === "boolean";
  if (r.auto_renew !== null || r.billing_retry !== null) return false;
  if (r.term === "trial") return r.provider_source === "still" && r.provider_product === "still_pro_v3" &&
    safe(r.expires_at) && r.expires_at > r.verified_at && r.expires_at <= r.verified_at + PAID_ACCESS_WINDOW_MS;
  return r.term === "lifetime" && paid && (r.provider_product === "still_pro_v3" || r.provider_product === "still_sync") && r.expires_at === null;
}

/** The trusted writer returns only the account's current rows. Refuse an ambiguous response. */
export function accountRightsSnapshot(value: unknown, holder: string, environment: AccessEnvironment): AccountRightsSnapshot {
  if (!object(value) || Object.keys(value).length !== 5 || !uuid(holder) || value.holder !== holder ||
    value.environment !== environment || !safe(value.issuer_time) ||
    (value.trial !== "never" && value.trial !== "used" && value.trial !== "running") ||
    !Array.isArray(value.rights) || value.rights.length > 64) throw new Error("Invalid account rights");
  const ids = new Set<string>();
  const rights: ServerAccountRight[] = [];
  for (const right of value.rights) {
    if (!validServerRight(right) || Object.keys(right).length !== 10 || right.holder !== holder ||
      right.verified_at > value.issuer_time || ids.has(right.right)) throw new Error("Invalid account right");
    ids.add(right.right);
    if (right.expires_at === null || right.expires_at > value.issuer_time) rights.push(right);
  }
  if ((value.trial === "running") !== rights.some(r => r.term === "trial") || (value.trial === "never" && value.rights.length)) {
    throw new Error("Invalid trial history");
  }
  return { holder, environment, issuer_time: value.issuer_time, trial: value.trial, rights };
}

/** Only a committed, non-review production grant can produce an opt-in trial event. */
export function trialGrant(value: unknown, holder: string, environment: AccessEnvironment) {
  if (!object(value)) throw new Error("Invalid trial grant");
  const { counted, ...facts } = value;
  if (typeof counted !== "boolean" || (counted && environment !== "production")) throw new Error("Invalid trial count");
  return { snapshot: accountRightsSnapshot(facts, holder, environment), counted };
}

/** Renewal can cross the period boundary offline. Retry and cancelled renewals cannot. */
export function proofDeadline(right: ServerAccountRight): number {
  const window = right.verified_at + PAID_ACCESS_WINDOW_MS;
  return right.term === "lifetime" || (right.term === "subscription" && right.auto_renew && !right.billing_retry)
    ? window : Math.min(window, right.expires_at);
}

export async function signedAccountRights(snapshot: AccountRightsSnapshot, signer: AccessSigner, options: {
  readonly trialEnabled: boolean;
  readonly appleBackupTrialEnabled: boolean;
  readonly checkoutTerm?: "lifetime" | "subscription";
}) {
  const { trialEnabled, appleBackupTrialEnabled, checkoutTerm } = options;
  const { rights, trial, issuer_time } = accountRightsSnapshot(snapshot, snapshot.holder, signer.environment);
  const subscription = rights.find(r => r.term === "subscription");
  const offer: AccountOfferFacts = {
    trial: trialEnabled ? trial : "unavailable",
    apple_backup_trial_enabled: trialEnabled && appleBackupTrialEnabled,
    subscription: subscription?.term === "subscription" ? {
      store: subscription.provider_source === "apple" ? "apple" : "web",
      term: subscription.provider_product === "still_pro_monthly" ? "monthly" : "yearly",
      expires_at: subscription.expires_at, auto_renew: subscription.auto_renew, billing_retry: subscription.billing_retry,
    } : null,
  };
  const sign = signer.signV2;
  if (!sign) throw new Error("Schema 2 signer unavailable");
  // A pre-existing trial is not evidence that an imported checkout granted the purchased term.
  const current = rights.filter(r => (!checkoutTerm || r.term === checkoutTerm) && proofDeadline(r) > issuer_time);
  return { proofs: await Promise.all(current.map(r => sign(r))), offer };
}
