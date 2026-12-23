import type { AccessEnvironment } from "@still/shared-types";
import {
  parseProductPolicy, PRODUCT_POLICY_BUILD_PATTERN, PRODUCT_POLICY_FRESH_WINDOW_MS,
  type ProductPolicyBuild, SALES_CHANNEL_BY_SURFACE,
} from "../../../packages/shared-types/src/product-policy.ts";
import { accountRightsSnapshot, signedAccountRights } from "../_shared/account-rights.ts";
import { accountFence, type AuthDeps, type ConfirmedAccountPort, withAuthenticatedUser } from "../_shared/auth.ts";
import type { QaSandboxMembership } from "../_shared/qa-sandbox-auth.ts";
import { enforceRateLimit, type RateLimiter } from "../_shared/rate-limit.ts";
import { readBoundedBody } from "../_shared/request-body.ts";
import { jsonResponse } from "../_shared/store.ts";
import type { PolicyReader } from "../product-policy/handler.ts";
import { reconcileScopedAccess, RECONCILE_RATE_LIMIT, type ScopedReconcileAccess } from "../reconcile-entitlement/handler.ts";

export interface TrialDeps extends AuthDeps {
  readonly environment: AccessEnvironment;
  readonly accounts: ConfirmedAccountPort;
  readonly limiter: RateLimiter;
  readonly policy: PolicyReader;
  readonly access?: ScopedReconcileAccess;
  readonly membership?: QaSandboxMembership;
  readonly verifyBackup?: (evidence: unknown) => Promise<string | null>;
}

type TrialRequest = ProductPolicyBuild & { readonly apple_transaction?: unknown };

async function trialRequest(req: Request): Promise<TrialRequest | null> {
  try {
    const value = JSON.parse(await readBoundedBody(req, { maxBytes: 36_000 }));
    if (value?.access_schema !== 2 || Object.keys(value).some(k => !["access_schema", "surface", "build", "apple_transaction"].includes(k)) ||
      !["chrome_desktop", "firefox_desktop", "apple_mobile_host", "apple_macos_host"].includes(value.surface) ||
      typeof value.build !== "string" || !PRODUCT_POLICY_BUILD_PATTERN.test(value.build)) return null;
    return value;
  } catch { return null; }
}

async function admitted(deps: TrialDeps, input: ProductPolicyBuild): Promise<boolean> {
  try {
    const start = performance.now();
    const raw = await deps.policy.read("sales", deps.environment);
    if (!raw) return false;
    const policy = parseProductPolicy("sales", new TextEncoder().encode(raw));
    const channel = SALES_CHANNEL_BY_SURFACE[input.surface];
    return performance.now() - start <= PRODUCT_POLICY_FRESH_WINDOW_MS && policy.environment === deps.environment &&
      policy.salesEnabled && channel !== null && policy.channels[channel].enabled &&
      policy.channels[channel].offer === "still-pro-v3" && policy.builds.some(b => b.surface === input.surface && b.build === input.build);
  } catch { return false; }
}

const unavailable = () => jsonResponse(503, { error: "not_available" });
const closed = () => jsonResponse(403, { error: "not_available" });

export function handleStartTrial(req: Request, deps: TrialDeps): Promise<Response> {
  return withAuthenticatedUser(req, deps, async holder => {
    const input = await trialRequest(req);
    if (!input) return jsonResponse(400, { error: "invalid_access_request" });
    const { access, environment } = deps;
    if (!await admitted(deps, input) || !access?.trialEnabled || access.signer.environment !== environment) return closed();
    const backup = SALES_CHANNEL_BY_SURFACE[input.surface] === "apple" && access.appleBackupTrialEnabled === true;
    if (backup !== (input.apple_transaction !== undefined)) return closed();
    const { rights, signer } = access;
    if (!rights.readAccountRights || !rights.startAccountTrial || !signer.signV2 || !access.apple) return unavailable();
    const member = () => environment === "production" ? Promise.resolve(true) : deps.membership?.enabled(holder) ?? Promise.resolve(false);
    const fence = accountFence(deps, { holder, token: req.headers.get("Authorization")!.slice(7) }, member);
    try {
      if (!await fence.grant()) return jsonResponse(403, { error: "confirmed_account_required" });
      // A trial performs the same provider reconciliation. Share its quota so the two
      // endpoints cannot be alternated to double the account or IP budget.
      const limited = await enforceRateLimit(deps.limiter, "reconcile", holder, req, RECONCILE_RATE_LIMIT);
      if (limited) return limited;
      const token = await rights.begin(holder, environment);
      // A historical refund can have no local right yet. Even then, it counts as paid history.
      let history: "unknown" | "empty" | "paid" = "unknown";
      const provider = { getRights: async () => {
        const result = await access.provider.getRights(holder, environment);
        if (result.status === "verified" && result.complete === true) {
          const purchases = "purchaseHistory" in result ? result.purchaseHistory : undefined;
          if (result.rights.length || purchases === "paid") history = "paid";
          else if (purchases === "none" || (purchases === undefined && result.customerMissing === true)) history = "empty";
        }
        return result;
      } };
      const reply = await reconcileScopedAccess(holder, { ...access, provider }, token, {}, fence, 2);
      const { access: current } = await reply.json();
      if (current?.schema !== 2 || current.environment !== environment || !current.offer || !fence.current()) return unavailable();
      if (current.status === "verified" || current.status === "conflict") {
        if (current.status === "verified" && current.offer.trial === "running" && !current.offer.subscription && current.proofs.length === 1) {
          return jsonResponse(200, { started: false, access: current });
        }
        return jsonResponse(409, { error: "not_eligible", access: current });
      }
      if (current.status !== "none" || current.proofs.length || history === "unknown") return unavailable();
      if (history === "paid") return jsonResponse(409, { error: "not_eligible" });
      if (current.offer.trial === "used") return jsonResponse(409, { error: "already_used", access: current });
      if (current.offer.trial !== "never" || current.revocations.length) return unavailable();

      const key = backup ? await deps.verifyBackup?.(input.apple_transaction) : undefined;
      if (backup && (!key || !/^[0-9a-f]{64}$/.test(key))) return jsonResponse(409, { error: "not_eligible" });
      // The provider read can take seconds. Check the account and live policy again
      // immediately before the atomic grant. The RPC rechecks ownership and history.
      if (!await fence.grant() || !await admitted(deps, input) || !fence.current()) return closed();
      // Only the request that commits the grant may emit a trial_started event.
      // Database totals still count a grant if the response never reaches the device.
      let started = false;
      let snapshot;
      try {
        const grant = await rights.startAccountTrial(holder, environment, key ?? undefined);
        snapshot = grant.snapshot;
        started = grant.counted && environment === "production";
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "PT409") throw error;
        // Another device may have won the request, or this backup transaction is spent.
        snapshot = await rights.readAccountRights(holder, environment);
      }
      const observed = accountRightsSnapshot(snapshot, holder, environment);
      if (observed.trial !== "running" || observed.rights.length !== 1 || observed.rights[0]?.term !== "trial") {
        return jsonResponse(409, { error: observed.trial === "used" && !observed.rights.length ? "already_used" : "not_eligible" });
      }
      const signed = await signedAccountRights(observed, signer, {
        trialEnabled: true, appleBackupTrialEnabled: access.appleBackupTrialEnabled === true,
      });
      if (signed.proofs.length !== 1 || !await fence.grant()) return unavailable();
      const final = accountRightsSnapshot(await rights.readAccountRights(holder, environment), holder, environment);
      if (final.issuer_time < observed.issuer_time || JSON.stringify(final.rights) !== JSON.stringify(observed.rights) ||
        !fence.current()) return unavailable();
      return jsonResponse(200, { started, access: { schema: 2, status: "verified", environment, issuer_time: final.issuer_time,
        revocations: [], ...signed } });
    } catch { return unavailable(); }
  });
}
