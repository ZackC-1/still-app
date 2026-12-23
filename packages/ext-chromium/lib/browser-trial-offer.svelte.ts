import type { UiAnalytics, UiController } from "@still/core/ui";
import type { DesktopPopupProps } from "@still/core/ui/v3/presentation";
import { proOfferState } from "@still/core/ui/v3/pro-access-verdict";
import { createTrialDismissal } from "@still/core/ui/v3/trial-dismissal";
import { dataPermission } from "./data-permission.js";
import { manageBrowserSubscription, prepareBrowserTrial, startBrowserTrial } from "./trial-start.js";

type Plans = Omit<NonNullable<DesktopPopupProps["plans"]>, "card">;
type Controller = Pick<UiController, "userId" | "accountRevision" | "openSignIn" | "onTrialVerified" | "recheckAccess">;
const dismissalKey = "still:trial-ending-dismissed";

/** One per page. A verified trial-purpose code can complete after the sign-in sheet replaces
 * the popup, so the continuation lives with the controller, outside the presentation. */
export function browserTrialOffer(c: Controller, analytics: UiAnalytics, surface: "setup" | "popup") {
  const where = surface === "popup" ? "popup" : "options";
  const dismissal = createTrialDismissal({
    read: () => localStorage.getItem(dismissalKey),
    write: value => localStorage.setItem(dismissalKey, value),
  });
  type Attempt = { account: string; revision: number; status: "busy" | "failed" | "already_used" | "not_eligible" };
  let attempt = $state.raw<Attempt>();
  const currentAttempt = () => attempt && attempt.account === c.userId && attempt.revision === c.accountRevision
    ? attempt.status : "idle";
  let dismissed = $state<number>();
  let manageFailedFor = $state<string>();
  const shown: string[] = [];
  const track: UiAnalytics["track"] = (name, props) => {
    try { analytics.track(name, props); } catch { /* Optional reporting never blocks an action. */ }
  };

  async function start(account: string) {
    const status = currentAttempt();
    if (account !== c.userId || (status !== "idle" && status !== "failed")) return;
    const revision = c.accountRevision;
    attempt = { account, revision, status: "busy" };
    const outcome = await startBrowserTrial(account);
    if (account !== c.userId || revision !== c.accountRevision) return;
    if (outcome.status === "failed" && (outcome.reason === "already_used" || outcome.reason === "not_eligible")) {
      // A definitive refusal closes this attempt. Only the verified access read can show ownership.
      attempt = { account, revision, status: outcome.reason };
      await c.recheckAccess?.().catch(() => {});
    } else {
      attempt = outcome.status === "failed" ? { account, revision, status: "failed" } : undefined;
    }
  }
  c.onTrialVerified = start;

  return {
    locked() {
      track("offer_tapped", { placement: "locked_control", action: "see_plans", where });
    },
    present(access: DesktopPopupProps["access"], openPlans: () => void) {
      const account = c.userId;
      const revision = c.accountRevision;
      const status = currentAttempt();
      const trial = status === "busy" || status === "failed" ? status : "idle";
      let offer = proOfferState(access, account, Date.now());
      if (offer.state === "trial_available") {
        if (status === "already_used") offer = { state: "plans_only", reason: "used" };
        if (status === "not_eligible") offer = { state: "unknown" };
      }
      const eligible = offer.state === "trial_available" || offer.state === "trial_available_signed_out";
      const ending = offer.state === "trial_ending" && dismissed !== offer.endsAt && !dismissal.dismissed(offer.endsAt);
      const placement = ending ? "trial_ending" : offer.state === "trial_ended" ? "trial_ended" : surface;
      const tap = (action: "see_plans" | "start_trial" | "not_now") =>
        track("offer_tapped", { placement, action, where });
      const plans: Plans = {
        offer, trial, endingDismissed: !ending,
        onDismissEnding: offer.state === "trial_ending" ? () => {
          tap("not_now");
          dismissal.dismiss(offer.endsAt);
          dismissed = offer.endsAt;
        } : undefined,
        onTrial: eligible ? async () => {
          const current = currentAttempt();
          if (account !== c.userId || revision !== c.accountRevision || (current !== "idle" && current !== "failed")) return;
          tap("start_trial");
          void prepareBrowserTrial();
          if (account) return start(account);
          // Firefox's permission request must begin before the click loses activation.
          if (dataPermission && !await dataPermission.ask("email")) return;
          if (c.userId === null && revision === c.accountRevision) c.openSignIn("trial");
        } : undefined,
        onPlans: () => { tap("see_plans"); openPlans(); },
        managementFailed: manageFailedFor === account,
        onManage: account && offer.state === "subscribed" && offer.subscription ? async () => {
          if (c.userId !== account) return;
          manageFailedFor = undefined;
          if (offer.subscription?.store === "apple") {
            window.open("https://apps.apple.com/account/subscriptions", "_blank", "noopener,noreferrer");
            track("manage_subscriptions_opened", { where, reason: "manage" });
          } else if (await manageBrowserSubscription(account) !== "opened" && c.userId === account) {
            manageFailedFor = account;
          }
        } : undefined,
      };
      return {
        plans,
        onOfferShown() {
          const key = JSON.stringify([account, offer.state]);
          if (shown.includes(key) || account !== c.userId || offer.state === "owned_lifetime" || offer.state === "unknown") return;
          shown.push(key);
          track("offer_shown", { placement, offer: eligible ? "trial" : "plans", where });
        },
      };
    },
  };
}
