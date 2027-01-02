import { Environment, Status, type JWSRenewalInfoDecodedPayload, type StatusResponse,
  type JWSTransactionDecodedPayload } from "@apple/app-store-server-library";
import { acceptsAppleProduct, isAppleSubscription, isAppleReviewProduct, type AppleProductId } from "./apple-products.ts";
import type { AccessEnvironment } from "@still/shared-types";
import { APPLE_ROOT_CERTIFICATES } from "./apple-roots.ts";
import { EdgeAppleSignedDataVerifier, EdgeAppleTransactionClient } from "./apple-edge-verifier.ts";

export interface AppleEvidence { readonly productId: string; readonly bundleId: string; readonly signedTransaction: string; }
export interface AppleProduct { readonly bundleId: string; readonly appAppleId: number; readonly productId: "still_pro_v3"; }
export interface VerifiedAppleTransaction {
  readonly key: string; readonly environment: AccessEnvironment; readonly bundleId: string;
  readonly productId: AppleProductId; readonly originalTransactionId: string; readonly transactionId: string;
  readonly active: boolean;
  readonly subscriptionGroupId?: string;
  /** Only a fresh canonical lookup supplies period authority. */
  readonly subscription?: {
    readonly expiresAt: number; readonly autoRenew: boolean; readonly billingRetry: boolean;
    readonly signedAt: number; readonly refunded: boolean; readonly renewal: boolean;
  };
  /** Family Sharing establishes native local possession only; it cannot link/transfer an account. */
  readonly localOnly?: true;
  /** Canonical Apple facts for optional analytics; absent on older persisted access observations. */
  readonly purchasedAt?: number;
  readonly fullRefundAt?: number;
}
export interface AppleAccessVerifier {
  authenticate(evidence: AppleEvidence): Promise<VerifiedAppleTransaction | null>;
  refresh(transaction: VerifiedAppleTransaction): Promise<VerifiedAppleTransaction | null>;
}
export interface AppleSignedDataPort {
  verifyAndDecodeTransaction(jws: string): Promise<JWSTransactionDecodedPayload>;
  verifyAndDecodeRenewalInfo?(jws: string): Promise<JWSRenewalInfoDecodedPayload>;
}
export interface AppleTransactionPort {
  getTransactionInfo(id: string): Promise<{ signedTransactionInfo?: string }>;
  getAllSubscriptionStatuses?(id: string): Promise<StatusResponse>;
}
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const identifier = (v: unknown): v is string => typeof v === "string" && /^[1-9][0-9]{0,39}$/.test(v);
const bundle = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(v) && v.length <= 160;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseAppleProducts(text: string): readonly AppleProduct[] | null {
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value) || value.length < 1 || value.length > 4) return null;
    if (value.some(p => !record(p) || Object.keys(p).sort().join(",") !== "appAppleId,bundleId,productId" ||
      !bundle(p.bundleId) || !integer(p.appAppleId) || p.appAppleId === 0 || p.productId !== "still_pro_v3") ||
      new Set(value.map(p => p.bundleId)).size !== value.length) return null;
    return value as AppleProduct[];
  } catch { return null; }
}

export function isAppleEvidence(v: unknown): v is AppleEvidence {
  return record(v) && Object.keys(v).sort().join(",") === "bundleId,productId,signedTransaction" &&
    bundle(v.bundleId) && isAppleReviewProduct(v.productId) && typeof v.signedTransaction === "string" &&
    v.signedTransaction.length <= 24_000 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v.signedTransaction);
}

/** All payload fields below have already passed the official Apple chain/OID/OCSP/JWS verifier.
 * A device proof is only an identity hint. A fresh API response establishes current revocation.
 * Numeric-looking Apple IDs remain strings; original transaction identifies one lifetime right. */
export class VerifiedAppleAccessClient implements AppleAccessVerifier {
  constructor(readonly environment: AccessEnvironment, private readonly products: readonly AppleProduct[],
    private readonly ports: ReadonlyMap<string, { readonly verifier: AppleSignedDataPort; readonly api: AppleTransactionPort }>,
    private readonly now: () => number = Date.now) {}

  private async decoded(jws: string, product: AppleProduct, requested: AppleProductId, current: boolean): Promise<VerifiedAppleTransaction | null> {
    try {
      // Explicitly restrict alg before the official library: no library algorithm negotiation.
      const header: unknown = JSON.parse(atob(jws.split(".")[0]!.replaceAll("-", "+").replaceAll("_", "/")));
      if (!record(header) || header.alg !== "ES256" || header.crit !== undefined) return null;
      const decoded = await this.ports.get(product.bundleId)!.verifier.verifyAndDecodeTransaction(jws);
      const expected = this.environment === "sandbox" ? Environment.SANDBOX : Environment.PRODUCTION;
      const subscription = isAppleSubscription(requested);
      const backup = requested === "still_pro_trial_30d";
      const id = decoded.productId;
      if (decoded.bundleId !== product.bundleId || decoded.environment !== expected || !isAppleReviewProduct(id) ||
        (current && subscription ? !isAppleSubscription(id) : id !== requested) ||
        decoded.type !== (subscription ? "Auto-Renewable Subscription" : "Non-Consumable") ||
        (decoded.inAppOwnershipType !== "PURCHASED" && !(requested === "still_pro_v3" && decoded.inAppOwnershipType === "FAMILY_SHARED")) ||
        decoded.quantity !== 1 || !identifier(decoded.originalTransactionId) || !identifier(decoded.transactionId) ||
        !integer(decoded.purchaseDate) || !integer(decoded.originalPurchaseDate) ||
        decoded.purchaseDate < decoded.originalPurchaseDate || decoded.purchaseDate > this.now() + 60_000 ||
        !integer(decoded.signedDate) || decoded.signedDate > this.now() + 60_000 ||
        (current && decoded.signedDate < this.now() - 300_000) ||
        (decoded.revocationDate !== undefined && !integer(decoded.revocationDate))) return null;
      if (subscription) {
        if (!identifier(decoded.subscriptionGroupIdentifier) || !integer(decoded.expiresDate) || decoded.expiresDate <= decoded.purchaseDate ||
          (current && decoded.isUpgraded === true)) return null;
      } else if (decoded.expiresDate !== undefined || decoded.isUpgraded === true) return null;
      const revoked = decoded.revocationDate !== undefined || decoded.revocationReason !== undefined ||
        decoded.revocationType !== undefined || decoded.revocationPercentage !== undefined;
      if (backup ? (decoded.price !== 0 || revoked) : (!revoked &&
        (!integer(decoded.price) || decoded.price <= 0 || !/^[A-Z]{3}$/.test(decoded.currency ?? "")))) return null;
      const identity = JSON.stringify(["apple", this.environment, product.bundleId,
        subscription ? decoded.subscriptionGroupIdentifier : id, decoded.originalTransactionId]);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)));
      return { key: Array.from(hash, b => b.toString(16).padStart(2, "0")).join(""), environment: this.environment,
        bundleId: product.bundleId, productId: id, originalTransactionId: decoded.originalTransactionId,
        transactionId: decoded.transactionId, ...(decoded.inAppOwnershipType === "FAMILY_SHARED" ? { localOnly: true as const } : {}),
        purchasedAt: decoded.purchaseDate,
        ...(subscription ? { subscriptionGroupId: decoded.subscriptionGroupIdentifier } : {}),
        ...(subscription && current ? { subscription: {
          expiresAt: decoded.expiresDate!, autoRenew: false, billingRetry: false, signedAt: decoded.signedDate,
          refunded: revoked, renewal: decoded.transactionReason === "RENEWAL",
        } } : {}),
        ...(decoded.inAppOwnershipType === "PURCHASED" && decoded.revocationType === "REFUND_FULL" &&
          integer(decoded.revocationDate) ? { fullRefundAt: decoded.revocationDate } : {}),
        active: !revoked && !decoded.isUpgraded };
    } catch { return null; }
  }
  async authenticate(evidence: AppleEvidence): Promise<VerifiedAppleTransaction | null> {
    if (!isAppleEvidence(evidence)) return null;
    const product = this.products.find(p => p.bundleId === evidence.bundleId);
    return product && isAppleReviewProduct(evidence.productId) ? await this.decoded(evidence.signedTransaction, product, evidence.productId, false) : null;
  }
  async refresh(transaction: VerifiedAppleTransaction): Promise<VerifiedAppleTransaction | null> {
    try {
      if (transaction.environment !== this.environment) return null;
      const product = this.products.find(p => p.bundleId === transaction.bundleId);
      if (!product) return null;
      if (isAppleSubscription(transaction.productId)) return await this.refreshSubscription(transaction, product);
      const response = await this.ports.get(product.bundleId)!.api.getTransactionInfo(transaction.transactionId);
      if (!response.signedTransactionInfo || response.signedTransactionInfo.length > 24_000) return null;
      const current = await this.decoded(response.signedTransactionInfo, product, transaction.productId, true);
      return current && current.key === transaction.key && current.transactionId === transaction.transactionId &&
        current.localOnly === transaction.localOnly ? current : null;
    } catch { return null; }
  }
  private async refreshSubscription(tx: VerifiedAppleTransaction, product: AppleProduct): Promise<VerifiedAppleTransaction | null> {
    const { api, verifier } = this.ports.get(product.bundleId)!;
    const response = await api.getAllSubscriptionStatuses?.(tx.originalTransactionId);
    const environment = this.environment === "sandbox" ? Environment.SANDBOX : Environment.PRODUCTION;
    if (!response || response.bundleId !== product.bundleId || response.environment !== environment ||
      (response.appAppleId !== undefined && response.appAppleId !== product.appAppleId) || !Array.isArray(response.data)) return null;
    const matches = response.data.flatMap(group => (group.lastTransactions ?? [])
      .filter(item => item.originalTransactionId === tx.originalTransactionId)
      .map(item => ({ item, group: group.subscriptionGroupIdentifier })));
    if (matches.length !== 1) return null;
    const { item, group } = matches[0]!;
    if (!identifier(group) || !item.signedTransactionInfo || !item.signedRenewalInfo ||
      !Object.values(Status).includes(item.status!) || !integer(item.status)) return null;
    const [current, renewal] = await Promise.all([
      this.decoded(item.signedTransactionInfo, product, tx.productId, true),
      verifier.verifyAndDecodeRenewalInfo?.(item.signedRenewalInfo),
    ]);
    if (!current?.subscription || current.key !== tx.key || current.subscriptionGroupId !== group ||
      current.originalTransactionId !== tx.originalTransactionId || !renewal || renewal.productId !== current.productId ||
      renewal.originalTransactionId !== tx.originalTransactionId || renewal.environment !== environment ||
      (renewal.autoRenewStatus !== 0 && renewal.autoRenewStatus !== 1) ||
      !integer(renewal.signedDate) || renewal.signedDate > this.now() + 60_000 || renewal.signedDate < this.now() - 300_000) return null;
    const grace = item.status === Status.BILLING_GRACE_PERIOD;
    const expiresAt = grace ? renewal.gracePeriodExpiresDate : current.subscription.expiresAt;
    if (!integer(expiresAt) || (grace && expiresAt <= current.subscription.expiresAt)) return null;
    const refunded = item.status === Status.REVOKED || current.subscription.refunded;
    return { ...current, active: !refunded && item.status !== Status.EXPIRED && expiresAt > this.now(),
      subscription: { ...current.subscription, expiresAt, refunded, autoRenew: renewal.autoRenewStatus === 1,
        billingRetry: grace || item.status === Status.BILLING_RETRY || renewal.isInBillingRetryPeriod === true,
        signedAt: Math.max(current.subscription.signedAt, renewal.signedDate) } };
  }
}

/** Renewals change transaction ID and may switch monthly/yearly. The signed group,
 * original transaction, bundle and environment are all part of the stable key. */
export function sameAppleRight(tx: VerifiedAppleTransaction, current: VerifiedAppleTransaction): boolean {
  if (current.key !== tx.key || current.environment !== tx.environment || current.bundleId !== tx.bundleId ||
    current.originalTransactionId !== tx.originalTransactionId || current.localOnly !== tx.localOnly) return false;
  if (isAppleSubscription(tx.productId)) return isAppleSubscription(current.productId) && !!current.subscription &&
    !!current.subscriptionGroupId && (!tx.subscriptionGroupId || current.subscriptionGroupId === tx.subscriptionGroupId);
  return current.productId === tx.productId && current.transactionId === tx.transactionId && !current.subscription;
}

/** The unsigned hint only chooses the verifier. It cannot authorize a trial or cause a retry. */
export function sandboxHint(evidence: AppleEvidence): boolean {
  try {
    const payload = evidence.signedTransaction.split(".")[1]!;
    return JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))).environment === "Sandbox";
  } catch { return false; }
}

export async function verifyAppleBackupTrial(evidence: unknown, verifier: AppleAccessVerifier,
  reviewVerifier?: AppleAccessVerifier | null): Promise<string | null> {
  if (!isAppleEvidence(evidence) || !acceptsAppleProduct(evidence.productId, 2, "backup")) return null;
  const selected = reviewVerifier && sandboxHint(evidence) ? reviewVerifier : verifier;
  const tx = await selected.authenticate(evidence);
  if (!tx || !tx.active || tx.localOnly || tx.productId !== evidence.productId || tx.bundleId !== evidence.bundleId) return null;
  const current = await selected.refresh(tx);
  return current && current.active && !current.localOnly && current.key === tx.key && current.productId === tx.productId &&
    current.environment === tx.environment && current.bundleId === tx.bundleId && current.transactionId === tx.transactionId &&
    current.originalTransactionId === tx.originalTransactionId ? current.key : null;
}


export function createAppleAccessVerifier(config: {
  environment?: string; productsJson?: string; apiPrivateKey?: string; apiKeyId?: string; apiIssuerId?: string;
}): AppleAccessVerifier | null {
  const products = parseAppleProducts(config.productsJson ?? "");
  if ((config.environment !== "sandbox" && config.environment !== "production") || !products ||
    !config.apiPrivateKey?.startsWith("-----BEGIN PRIVATE KEY-----") || !/^[A-Z0-9]{10}$/.test(config.apiKeyId ?? "") ||
    !/^[0-9a-f-]{36}$/.test(config.apiIssuerId ?? "")) return null;
  const environment = config.environment === "sandbox" ? Environment.SANDBOX : Environment.PRODUCTION;
  try {
    const ports = new Map(products.map(p => [p.bundleId, {
      verifier: new EdgeAppleSignedDataVerifier(APPLE_ROOT_CERTIFICATES, environment, p.bundleId, p.appAppleId),
      api: new EdgeAppleTransactionClient({ privateKey: config.apiPrivateKey!, keyId: config.apiKeyId!, issuerId: config.apiIssuerId!, bundleId: p.bundleId, environment }),
    }]));
    return new VerifiedAppleAccessClient(config.environment, products, ports);
  } catch { return null; }
}
