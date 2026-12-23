import type { TrialOutcome } from "@still/core/entitlement";
import type { AnalyticsEventProps } from "@still/core/analytics";
import type { DataPermission } from "@still/core/ui/data-permission";
import { dataPermission } from "./data-permission.js";

export const TRIAL_MESSAGE = "still:pro-offer";
export type ManagementReason = AnalyticsEventProps<"manage_subscriptions_opened">["reason"];
export type ManagementOutcome = "opened" | "stale" | "permission" | "unavailable";
type Experiment = "E1" | "E2";
type Variant = "control" | "holdout" | "lifetime_first";
export type OfferRequest =
  | { kind: typeof TRIAL_MESSAGE; action: "assign"; experiment: Experiment }
  | { kind: typeof TRIAL_MESSAGE; action: "expose"; experiment: Experiment; ticket: string }
  | { kind: typeof TRIAL_MESSAGE; action: "prepareTrial" }
  | { kind: typeof TRIAL_MESSAGE; action: "startTrial"; accountId: string }
  | { kind: typeof TRIAL_MESSAGE; action: "manage"; accountId: string; reason: ManagementReason };

type Send = (request: OfferRequest) => Promise<unknown>;
const send: Send = message => {
  const api = (globalThis as { browser?: { runtime?: { sendMessage: Send } } }).browser?.runtime;
  return api ? api.sendMessage(message) : chrome.runtime.sendMessage(message);
};

/** Call on Try free before opening sign-in. The background retains the observation, never the page. */
export async function prepareBrowserTrial(dispatch: Send = send): Promise<void> {
  try { await dispatch({ kind: TRIAL_MESSAGE, action: "prepareTrial" }); } catch { /* Analytics is optional. */ }
}

export async function startBrowserTrial(accountId: string, dispatch: Send = send): Promise<TrialOutcome> {
  try {
    const response = await dispatch({ kind: TRIAL_MESSAGE, action: "startTrial", accountId }) as TrialOutcome | null;
    if (response?.status === "active" || response?.status === "stale") return { status: response.status };
    if (response?.status === "failed" && ["already_used", "not_eligible", "confirmed_account_required",
      "not_available", "rate_limited", "network"].includes(response.reason)) return { status: "failed", reason: response.reason };
  } catch { /* Closed or restarting worker. */ }
  return { status: "failed", reason: "not_available" };
}

/** Call directly from the click. Only the background sees and opens the short-lived portal URL. */
export async function manageBrowserSubscription(accountId: string, reason: ManagementReason = "manage",
  dispatch: Send = send, permission: DataPermission | undefined = dataPermission): Promise<ManagementOutcome> {
  try {
    if (permission && !(await permission.ask("purchase"))) return "permission";
    const result = await dispatch({ kind: TRIAL_MESSAGE, action: "manage", accountId, reason });
    if (result === "opened" || result === "permission" || result === "stale") return result;
  } catch { /* No URL or provider error is exposed to the page. */ }
  return "unavailable";
}

/** The worker keeps the original consent-aware exposure callback. A page can acknowledge
 * only the assignment it received, never submit its own variant or analytics identity. */
export async function browserOfferExperiment(experiment: Experiment, dispatch: Send = send):
  Promise<{ variant: Variant; exposed(): Promise<void> }> {
  const fallback = { variant: "control" as const, exposed: async () => {} };
  try {
    const result = await dispatch({ kind: TRIAL_MESSAGE, action: "assign", experiment }) as { variant?: unknown; ticket?: unknown } | null;
    const variant = result?.variant, ticket = result?.ticket;
    if (typeof ticket !== "string" || (variant !== "control" && variant !== (experiment === "E1" ? "holdout" : "lifetime_first"))) return fallback;
    return { variant: variant as Variant, async exposed() {
      try { await dispatch({ kind: TRIAL_MESSAGE, action: "expose", experiment, ticket }); } catch { /* Optional. */ }
    } };
  } catch { return fallback; }
}
