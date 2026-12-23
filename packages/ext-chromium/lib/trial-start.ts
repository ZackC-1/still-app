import type { TrialOutcome } from "@still/core/entitlement";
import type { AnalyticsEventProps } from "@still/core/analytics";
import type { DataPermission } from "@still/core/ui/data-permission";
import { dataPermission } from "./data-permission.js";

export const TRIAL_MESSAGE = "still:pro-offer";
export type ManagementReason = AnalyticsEventProps<"manage_subscriptions_opened">["reason"];
export type ManagementOutcome = "opened" | "stale" | "permission" | "unavailable";
export type OfferRequest =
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
