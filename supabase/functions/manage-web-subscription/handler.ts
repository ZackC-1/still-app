import { accountFence, withAuthenticatedUser } from "../_shared/auth.ts";
import { checkoutJson, type ManagedCheckoutRequestDeps } from "../_shared/managed-checkout-handler.ts";
import { enforceRateLimit } from "../_shared/rate-limit.ts";
import { jsonResponse } from "../_shared/store.ts";
import type { WebSubscriptions } from "../_shared/web-subscriptions.ts";

type Deps = Pick<ManagedCheckoutRequestDeps, "jwtSecret" | "jwksUrl" | "expected" | "accounts" | "limiter" | "canGrant" | "environment"> & {
  readonly subscriptions?: Pick<WebSubscriptions, "environment" | "portal">;
};

export function handleManageSubscription(req: Request, deps: Deps): Promise<Response> {
  return withAuthenticatedUser(req, deps, async holder => {
    const limited = await enforceRateLimit(deps.limiter, "checkout", holder, req, { maxPerUser: 5, maxPerIp: 20, windowSeconds: 60 });
    if (limited) return limited;
    const input = req.body ? await checkoutJson(req) : {};
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 0) {
      return jsonResponse(400, { error: "invalid_portal_request" });
    }
    const unavailable = () => jsonResponse(502, { error: "portal_unavailable" });
    if (deps.subscriptions?.environment !== deps.environment) return unavailable();
    const fence = accountFence(deps, { holder, token: req.headers.get("Authorization")!.slice(7) }, () => deps.canGrant(holder));
    try {
      if (!await fence.grant()) return jsonResponse(403, { error: "confirmed_account_required" });
      const url = await deps.subscriptions.portal(holder);
      if (!await fence.grant()) return jsonResponse(403, { error: "confirmed_account_required" });
      return url ? jsonResponse(200, { url }) : jsonResponse(404, { error: "subscription_not_found" });
    } catch { return unavailable(); }
  });
}
