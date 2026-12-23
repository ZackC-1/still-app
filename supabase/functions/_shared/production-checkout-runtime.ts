import type postgres from "postgres";
import { importPKCS8 } from "jose";
import { bytesToHex } from "@noble/hashes/utils.js";
import { authenticatedClaims } from "./jwt.ts";
import { withAuthenticatedUser } from "./auth.ts";
import { jsonResponse } from "./store.ts";
import { createWriterSql, PgRateLimiter } from "./pg-store.ts";
import { readAppleFulfillmentRuntimeConfig, createAppleFulfillmentRuntimeFromConfig } from "./apple-access-runtime.ts";
import { createAccessSigner } from "./access-issuer.ts";
import { createAppleAccessVerifier } from "./apple-access.ts";
import { PgAppleAccessStore } from "./apple-access-store.ts";
import { VerifiedAppleAccountRefresher } from "./apple-account-access.ts";
import { PgAccessRightStore } from "./pg-access-store.ts";
import { HttpRevenueCatAccessClient, type AccessProductMapping } from "./revenuecat-access.ts";
import { ManagedCheckout, STRIPE_API_VERSION } from "./managed-checkout.ts";
import { createWebSubscriptions } from "./web-subscriptions.ts";
import { RECURRING_PRICE_INPUTS, readManagedCheckoutBindings } from "./managed-checkout-config.ts";
import { adoptProductionCheckoutBinding, PgPurchaseOperationStore, type PurchaseOperationStore } from "./purchase-operation-store.ts";
import { handleManagedCheckout, type ManagedCheckoutRequestDeps } from "./managed-checkout-handler.ts";

// The configuration every checkout operation is bound to (operation configuration_hash). Order and
// membership of LEGACY_INPUTS are frozen: they reproduce the fingerprint operations carried before
// prices were recorded per operation, so those operations stay resolvable after this code deploys.
const LEGACY_INPUTS = ["STRIPE_SECRET_API_KEY", "STRIPE_ACCOUNT_ID", "STRIPE_API_VERSION", "STRIPE_PRICE_ID", "STRIPE_PRODUCT_ID",
  "REVENUECAT_STRIPE_PUBLIC_API_KEY", "WEB_RETURN_ORIGIN", "WEB_RETURN_PATHS_JSON", "REVENUECAT_PROJECT_ID",
  "REVENUECAT_ACCESS_SECRET_API_KEY", "ACCESS_PROVIDER_PRODUCTS_JSON", "ACCESS_PROOF_ENVIRONMENT", "ACCESS_PROOF_KEY_ID",
  "ACCESS_PROOF_PRIVATE_KEY_PKCS8_BASE64", "ACCESS_PROOF_PUBLIC_KEY_HEX", "ACCESS_APPLE_PRODUCTS_JSON",
  "APP_STORE_SERVER_PRIVATE_KEY", "APP_STORE_SERVER_KEY_ID", "APP_STORE_SERVER_ISSUER_ID", "ENTITLEMENT_WRITER_DB_URL",
  "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_JWT_SECRET"] as const;
// The legacy fingerprint also hashed the then-fixed amount. It is a historical hash input only; the
// amount a checkout charges now comes from STRIPE_PRICE_AMOUNT_MINOR.
const LEGACY_FINGERPRINT_AMOUNT = 999;
/** Price settings. They are outside the configuration fingerprint, because each operation records its
 * own Price: switching the active Price must not strand checkouts that are already open. */
export const PRICE_INPUTS = ["STRIPE_PRICE_ID", "STRIPE_PRICE_AMOUNT_MINOR", "STRIPE_RETIRED_PRICE_IDS"] as const;
const INPUTS = [...LEGACY_INPUTS, ...RECURRING_PRICE_INPUTS, "STRIPE_PRICE_AMOUNT_MINOR", "STRIPE_RETIRED_PRICE_IDS"] as const;

async function sha256Hex(parts: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const digest = await crypto.subtle.digest("SHA-256",bytes);
  bytes.fill(0);
  return bytesToHex(new Uint8Array(digest));
}

/** Fingerprint of everything except the Price settings. The provider mapping list contributes only its
 * non-Stripe entries (canonically ordered): a Price switch adds a Stripe entry and must not change it. */
export async function productionConfigurationHash(values: Readonly<Record<string,string>>, mappings: readonly AccessProductMapping[]): Promise<string> {
  const fixed = Object.fromEntries(LEGACY_INPUTS.filter(name => !(PRICE_INPUTS as readonly string[]).includes(name) && name !== "ACCESS_PROVIDER_PRODUCTS_JSON")
    .map(name => [name, values[name] ?? ""]));
  const nonStripe = mappings.filter(mapping => mapping.store !== "stripe")
    .map(mapping => [mapping.product_id, mapping.app_id, mapping.store, mapping.store_identifier, mapping.entitlement_lookup_key])
    .sort((a, b) => a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0);
  return await sha256Hex(["still-production-checkout-binding-v2","production",STRIPE_API_VERSION,fixed,nonStripe]);
}

/** The fingerprint operations created before this change carry, computed from the CURRENT values. It
 * matches only while none of those values (the Price included) has changed since. The runtime moves
 * such operations to the current fingerprint while it still matches (bindingAdopter), and the
 * purchase-secrets rotation refuses a Price switch until no operation is left on an unadopted one. */
export async function legacyProductionConfigurationHash(values: Readonly<Record<string,string>>): Promise<string> {
  const legacy = Object.fromEntries(LEGACY_INPUTS.map(name => [name, values[name] ?? ""]));
  return await sha256Hex(["still-production-checkout-binding-v1","production",STRIPE_API_VERSION,LEGACY_FINGERPRINT_AMOUNT,legacy]);
}

// How often one function instance repeats the adoption sweep. It also runs on the instance's first
// operation read or prepare, so an operation the old code wrote during the deploy is picked up soon.
const ADOPTION_INTERVAL_MS = 10 * 60_000;

/**
 * Runs the adoption sweep (production_adopt_checkout_binding) before an operation is read or prepared:
 * on the instance's first use and then at most every ten minutes. A failed sweep is retried on the next
 * use and never fails the request: until it succeeds both fingerprints stay accepted, exactly as before.
 */
export function bindingAdopter(sql: ReturnType<typeof postgres>, current: string, legacy: string,
  clock: () => number = () => performance.now()): () => Promise<void> {
  let due = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | null = null;
  return () => {
    if (clock() < due) return Promise.resolve();
    running ??= adoptProductionCheckoutBinding(sql,current,legacy)
      .then(() => { due = clock() + ADOPTION_INTERVAL_MS; }, () => {})
      .finally(() => { running = null; });
    return running;
  };
}

/** The operation store with the adoption sweep run before every read and prepare. The sweep never
 * fails the request: whatever it throws, the read or prepare still runs (both fingerprints stay
 * accepted until a sweep succeeds). */
export function adopting<E extends "production">(store: PurchaseOperationStore<E>, adopt: () => Promise<void>): PurchaseOperationStore<E> {
  const sweep = async () => { try { await adopt(); } catch { /* Retried on the next use. */ } };
  const closeUnstarted = store.closeUnstarted?.bind(store);
  return {
    prepare: async (...args) => { await sweep(); return await store.prepare(...args); },
    read: async (...args) => { await sweep(); return await store.read(...args); },
    claimCreation: (...args) => store.claimCreation(...args),
    bindSession: (...args) => store.bindSession(...args),
    recordStatus: (...args) => store.recordStatus(...args),
    recordDeletedAccountRefund: (...args) => store.recordDeletedAccountRefund(...args),
    ...(closeUnstarted ? { closeUnstarted } : {}),
  };
}

/** Fixed live namespace. Incomplete configuration cannot fall back to QA or the legacy link. */
export async function readProductionCheckoutConfig(read: (name: string) => string | undefined) {
  const values: Record<string, string> = {};
  for (const name of INPUTS) values[name] = read(name) ?? "";
  if (values.ACCESS_PROOF_ENVIRONMENT !== "production") return null;
  const get = (name: string) => values[name] ?? "";
  const bindings = readManagedCheckoutBindings(get,"production");
  if (!bindings) return null;
  const apple = readAppleFulfillmentRuntimeConfig(get);
  try {
    const db = new URL(apple.writerDbUrl), auth = new URL(apple.auth.supabaseUrl);
    const writer = decodeURIComponent(db.username);
    const project = /^([a-z0-9]{20})\.supabase\.co$/.exec(auth.hostname)?.[1];
    // Supabase poolers select the project through the username; bind that suffix to Auth.
    const poolerWriter = project && !auth.port &&
      /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(db.hostname) &&
      ["", "5432", "6543"].includes(db.port) && writer === `still_entitlement_writer.${project}`;
    if (!["postgres:","postgresql:"].includes(db.protocol) || !db.hostname || !db.password || db.hash || db.pathname.length < 2 ||
      (writer !== "still_entitlement_writer" && !poolerWriter) || auth.protocol !== "https:" || auth.username || auth.password ||
      auth.search || auth.hash || auth.pathname !== "/" || !apple.auth.publicApiKey) return null;
    if (!await createAccessSigner({ ...apple.signer,environment: "production" }) ||
      !createAppleAccessVerifier({ ...apple.apple,environment: "production" })) return null;
    await importPKCS8(apple.apple.apiPrivateKey!,"ES256");
    const configurationHash = await productionConfigurationHash(values,bindings.mappings);
    // New operations carry the new fingerprint; operations created before this change keep resolving
    // while their legacy fingerprint still matches the current configuration.
    const legacyConfigurationHash = await legacyProductionConfigurationHash(values);
    const acceptedConfigurationHashes = Object.freeze([configurationHash,legacyConfigurationHash]);
    return Object.freeze({ ...bindings,apple,configurationHash,legacyConfigurationHash,acceptedConfigurationHashes });
  } catch { return null; }
}

export async function readProductionCheckoutRuntime(read: (name: string) => string | undefined,
  createSql: (url: string) => ReturnType<typeof postgres> = createWriterSql): Promise<ManagedCheckoutRequestDeps | null> {
  const config = await readProductionCheckoutConfig(read);
  if (!config) return null;
  const sql = createSql(config.apple.writerDbUrl);
  const limiter = new PgRateLimiter(sql);
  const appleStore = new PgAppleAccessStore(sql,"production");
  const adopt = bindingAdopter(sql,config.configurationHash,config.legacyConfigurationHash);
  const apple = await createAppleFulfillmentRuntimeFromConfig(config.apple,{ limiter,createStore: () => appleStore });
  if (!apple.accounts || !apple.access || apple.access.signer.environment !== "production") return null;
  // Optional analytics configuration is deliberately outside the payment configuration hash.
  const key = read("POSTHOG_PROJECT_KEY")?.trim();
  const analyticsDigest = key && read("ANALYTICS_SUBJECTS_ENABLED") === "true"
    ? bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(key)))) : null;
  const billing = new ManagedCheckout(config.billing);
  return { jwtSecret: apple.jwtSecret,jwksUrl: apple.jwksUrl,expected: apple.expected,accounts: apple.accounts,limiter,
    environment: "production",configurationHash: config.configurationHash,acceptedConfigurationHashes: config.acceptedConfigurationHashes,
    operationStore: (admission,analytics) => adopting(new PgPurchaseOperationStore(sql,"production",admission,
      analyticsDigest && analytics?.projectKeySha256 === analyticsDigest ? analytics.originProof : undefined),adopt),
    billing, subscriptions: createWebSubscriptions(sql, billing),
    // Stopped sales blocks new SQL admission, not fulfilment of already-paid purchases.
    // Confirmed Auth, canonical provider evidence and SQL observations still fence every proof.
    canGrant: () => Promise.resolve(true),admissionError: "sales_unavailable",
    access: { signer: apple.access.signer,trialEnabled: read("TRIAL_ENABLED") === "true", appleBackupTrialEnabled: read("APPLE_BACKUP_TRIAL_ENABLED") === "true",rights: new PgAccessRightStore(sql),
      provider: new HttpRevenueCatAccessClient(config.revenueCatSecret,config.project,config.mappings,"production"),
      apple: new VerifiedAppleAccountRefresher(appleStore,apple.access.verifier) } };
}

export function handleProductionCheckout(req: Request, deps: ManagedCheckoutRequestDeps, complete: boolean): Promise<Response> {
  // The route cannot be switched to sandbox through a supplied composition object.
  if (deps.environment !== "production") return Promise.resolve(jsonResponse(502,{ error: "checkout_unavailable" }));
  return handleManagedCheckout(req,deps,complete);
}

export function handleProductionCheckoutUnavailable(req: Request, read: (name: string) => string | undefined): Promise<Response> {
  const url = read("SUPABASE_URL")?.replace(/\/$/,"") ?? "";
  return withAuthenticatedUser(req,{ jwtSecret: read("SUPABASE_JWT_SECRET") ?? "",jwksUrl: url ? `${url}/auth/v1/.well-known/jwks.json` : undefined,
    expected: authenticatedClaims(url || undefined) },() => Promise.resolve(jsonResponse(502,{ error: "checkout_unavailable" })));
}
