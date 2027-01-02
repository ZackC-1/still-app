import { createAppleFulfillmentRuntimeFromConfig, readAppleFulfillmentRuntimeConfig } from "../_shared/apple-access-runtime.ts";
import { createAppleAccessVerifier, verifyAppleBackupTrial } from "../_shared/apple-access.ts";
import { PgAppleAccessStore } from "../_shared/apple-access-store.ts";
import { VerifiedAppleAccountRefresher } from "../_shared/apple-account-access.ts";
import { PgAccessRightStore } from "../_shared/pg-access-store.ts";
import { createWriterSql, PgRateLimiter } from "../_shared/pg-store.ts";
import { HttpRevenueCatAccessClient } from "../_shared/revenuecat-access.ts";
import { readWebSubscriptionRefresher } from "../_shared/web-subscriptions.ts";
import { handleStartTrial, type TrialDeps } from "./handler.ts";
import { trialProductMappings } from "./products.ts";
import { trialPolicy, unavailableTrial } from "./runtime.ts";

const read = (name: string) => Deno.env.get(name);

async function productionTrial(): Promise<TrialDeps | null> {
  const config = readAppleFulfillmentRuntimeConfig(read);
  if (config.environment !== "production" || !config.writerDbUrl || read("TRIAL_ENABLED") !== "true") return null;
  const policy = trialPolicy(read);
  const products = trialProductMappings(read("ACCESS_PROVIDER_PRODUCTS_JSON") ?? "",
    read("STRIPE_PRICE_ID") ?? "", read("STRIPE_RETIRED_PRICE_IDS") ?? "");
  const project = read("REVENUECAT_PROJECT_ID");
  const secret = read("REVENUECAT_ACCESS_SECRET_API_KEY");
  if (!policy || !products || !secret || !project) return null;

  const sql = createWriterSql(config.writerDbUrl);
  const store = new PgAppleAccessStore(sql, "production");
  const apple = await createAppleFulfillmentRuntimeFromConfig(config, {
    limiter: new PgRateLimiter(sql), createStore: () => store,
  });
  if (!apple.accounts || apple.access?.signer.environment !== "production") return null;
  const { signer, verifier } = apple.access;
  const appleBackupTrialEnabled = read("APPLE_BACKUP_TRIAL_ENABLED") === "true";
  const review = appleBackupTrialEnabled && config.sandboxReviewEnabled
    ? createAppleAccessVerifier({ ...config.apple, environment: "sandbox" }) : null;
  return { ...apple, accounts: apple.accounts, policy, environment: "production",
    access: { signer, trialEnabled: true, appleBackupTrialEnabled, rights: new PgAccessRightStore(sql),
      web: readWebSubscriptionRefresher(sql, "production", read),
      provider: new HttpRevenueCatAccessClient(secret, project, products, "production"),
      apple: new VerifiedAppleAccountRefresher(store, verifier) },
    verifyBackup: evidence => verifyAppleBackupTrial(evidence, verifier, review),
  };
}

const deps = await productionTrial().catch(() => null);
Deno.serve(req => deps ? handleStartTrial(req, deps) : unavailableTrial(req, read));
