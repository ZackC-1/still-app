import { PAID_ACCESS_WINDOW_MS, PAID_TIER_ENABLED, type AccountOfferFacts, type BenefitAccessSnapshot } from "@still/shared-types";
import { boundedAccessRead, parseBenefitAccessSnapshot } from "../entitlement/access-policy.js";
import type { AccountSyncStatus } from "../sync/account-status.js";
import type { StillBridgeWindow, StillMessagePort } from "../storage/wkwebview-adapter.js";
import { safeParse } from "../storage/settings-validation.js";
import { isDeviceClass, isVersion, type AnalyticsDevice } from "../analytics/events.js";
import { isAnalyticsId } from "../analytics/identity.js";
import { readAnalyticsPermission, type AnalyticsPermission } from "../analytics/consent.js";
import { parseAccessCacheRecord, type AccessCacheRecord } from "../entitlement/access-record.js";
import { readOffer, isAccessUUID, isSafeAccessInteger, validPaidWindow } from "../entitlement/access-proof.js";

// The native action client (U19): the web→native calls beyond settings get/set, posted through the
// same `window.webkit.messageHandlers.still` port the storage adapter uses (WebBridgeRouter.swift
// routes by `kind`). Present only inside the Apple app's WKWebView — on other hosts `available` is
// false and the UI hides the Apple sign-in / buy CTAs (the Chromium extension keeps the email
// magic-link path).
//
// Reply shapes (JSON objects from the native router):
//   signInWithApple    → { identityToken, nonce, email?, fullName? } | { error }
//   configurePurchases → { ok: true }
//   purchase           → { outcome, entitled, error? }
//   restore / status   → { entitled }
//   safariSetupState   → SafariSetupObservation (read-only; see observeSafariSetup)
//   onboardingState    → { ok: true, shouldShow, platform, osMajorVersion }
//   completeOnboarding → { ok: true } | rejected when the web view is not the onboarding presenter
//   openDestination    → { ok: true, destination } | rejected (see openNativeDestination; not a
//                        NativeBridge method, so builds that never open anything stay unchanged)
//   presentSafariSetup → { ok: true } | rejected (see presentNativeSafariSetup; also standalone)
//   setAnalyticsConsent → { ok: true, enabled, answered }
//   analyticsContext   → { …, consent, consentAnswered, … } (see AnalyticsContextReply)
//   recordAnalyticsInstall → { ok }

export interface AppleCredential {
  readonly identityToken: string;
  readonly nonce: string;
  readonly email?: string;
  readonly fullName?: string;
}

export type PurchaseOutcome =
  | "purchased"
  | "cancelled"
  | "pending"
  | "unavailable"
  | "staleIdentity" // signed out but the SDK identity isn't verifiably anonymous (R15) — retryable
  | "failed";

export interface PurchaseResult {
  readonly outcome: PurchaseOutcome;
  readonly entitled: boolean;
  readonly error?: string;
}

/** The device receipt oracle's tri-state verdict (ADR 0003). `noSignal` is ambiguity (cold cache,
 * offline, no native host) and never downgrades anything. */
export type ReceiptStatusValue = "entitled" | "verifiedNotEntitled" | "noSignal";

/** Native store metadata for the one approved lifetime tuple; never an access grant. */
export interface NativeLifetimeOffering {
  readonly productId: "still_pro_v3";
  readonly offeringId: "still_pro_v3";
  readonly packageId: "$rc_lifetime";
  readonly package: "still-pro-v3";
  readonly kind: "lifetime";
  readonly price: string;
  readonly currencyCode: string;
}

export type NativePlanOffering = NativeLifetimeOffering | (
  Pick<NativeLifetimeOffering, "offeringId" | "package" | "price" | "currencyCode"> &
    ({ readonly kind: "monthly"; readonly productId: "still_pro_monthly"; readonly packageId: "$rc_monthly" }
    | { readonly kind: "yearly"; readonly productId: "still_pro_yearly"; readonly packageId: "$rc_annual" })
);
export type NativePlanCatalog = {
  readonly [K in NativePlanOffering["kind"]]: Extract<NativePlanOffering, { kind: K }>;
};
export type BackupTrialEvidence = {
  readonly productId: "still_pro_trial_30d";
  readonly bundleId: string;
  readonly signedTransaction: string;
};

/** `unsettled` (ISS-0134): one bounded native wait ended while StoreKit had not answered (Apple's
 * sheet still up). Not an outcome: nothing was bought and nothing is there to verify; the host waits
 * for the same purchase again (`purchasePro(offer, { join: true })`), which never starts a charge. */
export type NativeProOutcome =
  | "purchased" | "restored" | "cancelled" | "pending" | "unavailable"
  | "staleIdentity" | "nothing" | "failed" | "unsettled";

/** Local verified store feedback. Scoped account/local proof is a separate authority. */
export interface NativeProResult {
  readonly outcome: NativeProOutcome;
  readonly receipt: ReceiptStatusValue;
  readonly productId?: NativeApplePurchaseEvidence["productId"];
  /** Actual native SDK completion evidence; only the canonical backend may interpret it. */
  readonly newPurchaseEvidence?: NativeApplePurchaseEvidence;
}

/** Sensitive evidence for canonical Apple verification only; never a PostHog payload or log. */
export interface NativeApplePurchaseEvidence {
  readonly productId: "still_pro_v3" | "still_sync" | "still_pro_monthly" | "still_pro_yearly";
  readonly bundleId: string;
  readonly signedTransaction: string;
}

/** Signed functional evidence only. Native independently verifies the current StoreKit holder. */
export interface NativeAppleAccessInstall {
  readonly nativeBinding: string;
  readonly localProof: string;
  readonly issuerTime: number;
  readonly accountProof?: string;
  /** Used transiently by native's compiled auth endpoint; never stored or logged. */
  readonly accessToken?: string;
}
export interface NativeAccountAccessCommit {
  readonly offer?: AccountOfferFacts;
  readonly schema: 1;
  readonly status: "committed";
  readonly accountStatus: "verified" | "none" | "conflict" | "unavailable";
  readonly generation: number;
  readonly accountId: string;
  readonly sessionId: string;
  readonly issuerTime: number;
  readonly proofIdentities: readonly string[];
}
export interface NativeAppleAccessCommit {
  readonly schema: 1 | 2;
  readonly status: "committed";
  readonly generation: number;
  readonly localRight: string;
  readonly ownershipRevision: number;
  readonly verifiedAt: number;
  readonly expiresAt: number;
  readonly localProofIdentity: string;
  readonly accountProofIdentity: string | null;
}
export interface NativeAppleAccessRight {
  readonly localRight: string;
  readonly ownershipRevision: number;
  readonly verifiedAt: number;
  readonly expiresAt: number;
  readonly localProofIdentity: string;
  readonly status: "purchased" | "verification_required";
  /** The account this right is linked to, as a current server-signed account proof held by the
   * account native bound from a verified session says; null when native holds no such proof.
   * Display only (ISS-0081): it hides the link offer and never grants or links anything. */
  readonly linkedAccount: string | null;
}
export interface NativeAppleAccessObservation {
  readonly schema: 1 | 2;
  readonly generation: number;
  readonly rights: readonly NativeAppleAccessRight[];
}
const APPLE_ACCESS_IDENTITY = /^[a-z0-9][a-z0-9._-]{0,95}:[0-9a-f]{128}$/;
export function parseNativeAppleAccessCommit(value: unknown): NativeAppleAccessCommit {
  const r = asObject(value);
  if (!r || Object.keys(r).sort().join(",") !== "accountProofIdentity,expiresAt,generation,localProofIdentity,localRight,ownershipRevision,schema,status,verifiedAt" ||
    (r.schema !== 1 && (!PAID_TIER_ENABLED || r.schema !== 2)) || r.status !== "committed" || !isAccessUUID(r.localRight) ||
    ![r.generation, r.ownershipRevision, r.verifiedAt, r.expiresAt].every(isSafeAccessInteger) ||
    (PAID_TIER_ENABLED
      ? !validPaidWindow(r.schema, r.verifiedAt as number, r.expiresAt as number)
      : (r.expiresAt as number) - (r.verifiedAt as number) !== PAID_ACCESS_WINDOW_MS) ||
    typeof r.localProofIdentity !== "string" || !APPLE_ACCESS_IDENTITY.test(r.localProofIdentity) ||
    !(r.accountProofIdentity === null || (typeof r.accountProofIdentity === "string" && APPLE_ACCESS_IDENTITY.test(r.accountProofIdentity)))) {
    throw new Error("Native Apple access commit requires verification");
  }
  return r as unknown as NativeAppleAccessCommit;
}

export const NATIVE_PURCHASE_DEADLINE_MS = 150_000;
/** The app's fixed destinations (StillKit StillAppRoute spells the same two URLs). */
export const STILL_PRO_APP_URL = "still://pro";
/** Settings sync card; signed out, the app opens sign-in over it. */
export const STILL_SYNC_APP_URL = "still://sync";
export type NativeAppRouteName = "pro" | "sync";
export interface NativeAppRoute { readonly route: NativeAppRouteName; readonly revision: number }

/** Native extension state only; this never proves site permission or onboarding completion.
 * Before iOS 26.2 the iPhone cannot read it ("unknown", Still's app page); from iOS 26.2 the status
 * is real and comes with Still's Safari extension page (SafariSetupObservation.swift). */
export type SafariSetupObservation =
  | {
      readonly ok: true;
      readonly platform: "ios";
      readonly extensionStatus: "unknown";
      readonly enableLocation: "settingsAppStillPage";
    }
  | {
      readonly ok: true;
      readonly platform: "ios";
      readonly extensionStatus: "enabled" | "disabled" | "unknown";
      readonly enableLocation: "settingsAppSafariExtensionPage";
    }
  | {
      readonly ok: true;
      readonly platform: "macos";
      readonly extensionStatus: "enabled" | "disabled" | "unknown";
      readonly enableLocation: "safariExtensionSettings";
    };

/** The one native onboarding gate, as the web view sees it (OnboardingGatePresenter.swift).
 * `shouldShow` is true only when the app hands onboarding to the web view and it is not complete. */
export interface OnboardingStateReply {
  readonly ok: true;
  readonly shouldShow: boolean;
  readonly platform: "ios" | "macos";
  /** The OS major version from the host (iOS 18 moved Safari's settings under Apps). */
  readonly osMajorVersion: number;
}

/** The committed native usage-sharing consent. `answered` is false while it is only the default. */
export interface AnalyticsConsentObservation {
  readonly consent: boolean;
  readonly answered: boolean;
}

/** Null permission is a successfully observed legacy/unasked slot; null observation is failure. */
export interface AnalyticsPermissionObservation {
  readonly permission: AnalyticsPermission | false | null;
}

/** Deadline for a native read whose caller must never hang (onboarding, Safari setup). */
export const NATIVE_READ_DEADLINE_MS = 3_000;

/** Resolve `read()` or `fallback`, whichever comes first: a reply slower than `deadlineMs` becomes
 * `fallback`, and a rejection or a throw becomes `rejected(error)` (by default `fallback` too), so a
 * silent or refusing native host can never stall the caller. Callers that must tell "no answer yet"
 * from "native refused" pass a distinct `rejected` value. */
export function boundedNativeRead<T>(
  read: () => Promise<T>,
  fallback: T,
  deadlineMs: number = NATIVE_READ_DEADLINE_MS,
  rejected: (error: unknown) => T = () => fallback,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), deadlineMs);
    Promise.resolve()
      .then(read)
      .then(finish, (error: unknown) => finish(rejected(error)));
  });
}

/** The fixed places native may open for the web view (NativeOpenDestination.swift). The names
 * match `SafariSetupObservation.enableLocation`. macOS opens Safari's Extensions settings and
 * Safari; iOS opens Still's page in the Settings app and, from iOS 26.2, Still's Safari extension
 * page there. */
export type NativeOpenDestination =
  | "safariExtensionSettings"
  | "settingsAppStillPage"
  | "settingsAppSafariExtensionPage"
  | "manageSubscriptions"
  | "safari";

const NATIVE_OPEN_DESTINATIONS: readonly NativeOpenDestination[] = [
  "safariExtensionSettings",
  "settingsAppStillPage",
  "settingsAppSafariExtensionPage",
  ...(PAID_TIER_ENABLED ? ["manageSubscriptions" as const] : []),
  "safari",
];

const SAFARI_EXTENSION_STATUSES: readonly string[] = ["enabled", "disabled", "unknown"];

export interface OpenNativeDestinationOptions {
  /** The host window (default: globalThis). */
  readonly win?: StillBridgeWindow;
  /** The page's user activation (default: navigator.userActivation, where WebKit has it). */
  readonly userActivation?: { readonly isActive?: boolean } | null;
  readonly deadlineMs?: number;
}

/**
 * Ask native to open one fixed destination, from a tap. Posts exactly
 * `{ kind: "openDestination", destination }`: nothing else, and never a URL. Resolves true only
 * for `{ ok: true, destination: <the same one> }` within the deadline; no host, an unknown
 * destination, a page without user activation (where WebKit reports it), a refusal, a malformed
 * reply or a late one are all false, and nothing is posted for the first three.
 *
 * Native re-checks everything that matters (bundled main frame, platform support, app active);
 * WebKit gives native no gesture flag, so the activation check lives here.
 *
 * A standalone function, not a NativeBridge method: the class is in every Apple web bundle and a
 * method is never tree-shaken, while this is reachable only from the D12 onboarding wiring.
 */
export function openNativeDestination(
  destination: NativeOpenDestination,
  options: OpenNativeDestinationOptions = {},
): Promise<boolean> {
  if (!NATIVE_OPEN_DESTINATIONS.includes(destination)) return Promise.resolve(false);
  const port = tappedNativePort(options);
  if (!port) return Promise.resolve(false);
  const message: NativeMessage = { kind: "openDestination", destination };
  return boundedNativeRead(
    async () => {
      const obj = asObject(await port.postMessage(message));
      return (
        !!obj && !Array.isArray(obj) && obj.ok === true && obj.destination === destination
      );
    },
    false,
    options.deadlineMs ?? (destination === "manageSubscriptions" ? NATIVE_PURCHASE_DEADLINE_MS : NATIVE_READ_DEADLINE_MS),
  );
}

/**
 * Ask native to show the Safari setup sheet, from the settings Help card's "Safari setup" link
 * (ISS-0075): onboarding's "Turn on Still in Safari" screen again, closable, with the same steps
 * and the same Open Settings destination. Posts exactly `{ kind: "presentSafariSetup" }` and
 * nothing else. Resolves true only for `{ ok: true }` within the deadline; no host, a page without
 * user activation (where WebKit reports it), a refusal, a malformed reply or a late one are all
 * false, and nothing is posted for the first two.
 *
 * Native re-checks the bundled main frame and that the app is active (SafariSetupSheet.swift).
 * Standalone like `openNativeDestination`, so only the settings screen's wiring reaches it.
 */
export function presentNativeSafariSetup(
  options: OpenNativeDestinationOptions = {},
): Promise<boolean> {
  const port = tappedNativePort(options);
  if (!port) return Promise.resolve(false);
  const message: NativeMessage = { kind: "presentSafariSetup" };
  return boundedNativeRead(
    async () => {
      const obj = asObject(await port.postMessage(message));
      return !!obj && !Array.isArray(obj) && obj.ok === true;
    },
    false,
    options.deadlineMs ?? NATIVE_READ_DEADLINE_MS,
  );
}

/** The native port for a tap-only action, or null when there is no host or, where WebKit reports
 * it, the page has no user activation. */
function tappedNativePort(options: OpenNativeDestinationOptions): StillMessagePort | null {
  const activation =
    options.userActivation !== undefined
      ? options.userActivation
      : (globalThis.navigator as { userActivation?: { isActive?: boolean } } | undefined)
          ?.userActivation;
  if (activation && activation.isActive !== true) return null;
  const win = options.win ?? (globalThis as unknown as StillBridgeWindow);
  return win.webkit?.messageHandlers?.still ?? null;
}

export interface SharedSyncSessionMessage {
  readonly kind: "sharedSyncSession";
  readonly origin: string;
  readonly profile: string;
  readonly operation: "read" | "renew" | "write" | "remove";
  readonly revision?: string | null;
  readonly session?: string;
}

export type NativeMessage =
  | SharedSyncSessionMessage
  | { readonly kind: "safariSetupState" }
  | { readonly kind: "presentSafariSetup" }
  | { readonly kind: "openDestination"; readonly destination: NativeOpenDestination }
  | { readonly kind: "onboardingState" }
  | { readonly kind: "completeOnboarding" }
  | { readonly kind: "signInWithApple" }
  | { readonly kind: "configurePurchases"; readonly appUserID: string }
  | { readonly kind: "purchase" }
  | { readonly kind: "proOffering" }
  | { readonly kind: "proBuild" }
  | { readonly kind: "manageSubscriptionsAfterPurchase" }
  | { readonly kind: "manageWebSubscription"; readonly url: string }
  | { readonly kind: "appleDeviceSubscription" }
  | { readonly kind: "purchaseTrial"; readonly accountId: string; readonly sessionId: string }
  | { readonly kind: "purchasePro"; readonly offer: NativePlanOffering; readonly join?: true }
  | { readonly kind: "restorePro" }
  | { readonly kind: "appleHistoricalPurchase" }
  | { readonly kind: "applePurchaseEvidence" }
  | { readonly kind: "appleLocalPurchaseEvidence" }
  | ({ readonly kind: "installAppleAccess" } & NativeAppleAccessInstall)
  | { readonly kind: "reconcileAccountAccess"; readonly accessToken: string }
  | { readonly kind: "observeAppleAccess" }
  | { readonly kind: "observeAppleLinkAccess" }
  | { readonly kind: "pendingAppRoute" }
  | { readonly kind: "acknowledgeAppRoute"; readonly revision: number }
  | { readonly kind: "restore" }
  | { readonly kind: "purchaseStatus" }
  | { readonly kind: "receiptStatus" }
  | { readonly kind: "attachPurchases" }
  | { readonly kind: "price" }
  | { readonly kind: "setAccountSyncStatus"; readonly status: AccountSyncStatus | null }
  | { readonly kind: "signOut" }
  | { readonly kind: "setEntitlement"; readonly entitled: boolean }
  | { readonly kind: "getAccess" }
  | { readonly kind: "getBenefitAccess" }
  | { readonly kind: "analyticsContext" }
  | { readonly kind: "setAnalyticsConsent"; readonly enabled: boolean }
  | { readonly kind: "acknowledgeAnalyticsNotice" }
  | { readonly kind: "recordAnalyticsInstall"; readonly at: number; readonly deviceId: string };

/** The app's analytics launch context (AnalyticsIdentity.swift / WebBridgeRouter). */
export interface AnalyticsContextReply {
  readonly platform: "ios" | "macos";
  readonly appVersion: string;
  readonly installId: string;
  readonly anchorId: string;
  /** This launch created the device's install record. */
  readonly created: boolean;
  /** A new install whose iCloud person anchor already existed. */
  readonly returning: boolean;
  /** The version this device last ran, when it differs (an update). */
  readonly previousVersion: string | null;
  readonly consent: boolean;
  readonly noticeSeen: boolean;
  /** Whether Safari reports the extension on; null where the app cannot know (iPhone). */
  readonly extensionEnabled: boolean | null;
  /** Phone, tablet or desktop, from the device itself. */
  readonly device: AnalyticsDevice | null;
}

export class NativeBridgeBase {
  private safariSetupReadGeneration = 0;
  private onboardingStateReadGeneration = 0;
  private onboardingCompletionGeneration = 0;
  private analyticsConsentReadGeneration = 0;
  private analyticsConsentWriteGeneration = 0;
  private analyticsPermissionReadGeneration = 0;
  private analyticsPermissionWriteGeneration = 0;
  constructor(
    private readonly win: StillBridgeWindow = globalThis as unknown as StillBridgeWindow,
  ) {}

  private get port(): StillMessagePort | null {
    return this.win.webkit?.messageHandlers?.still ?? null;
  }

  /** True only inside the Apple WKWebView host. The UI gates Apple sign-in / purchase on this. */
  get available(): boolean {
    return this.port !== null;
  }

  /** Read the current host without opening settings. Unobserved A-B-A port swaps
   * cannot be distinguished by identity; overlapping observed reads are fenced. */
  async observeSafariSetup(): Promise<SafariSetupObservation | null> {
    const generation = ++this.safariSetupReadGeneration;
    const port = this.port;
    if (!port) return null;
    try {
      const reply = await port.postMessage({ kind: "safariSetupState" });
      if (generation !== this.safariSetupReadGeneration || port !== this.port)
        return null;
      const obj = asObject(reply);
      if (!obj || Array.isArray(obj) || obj.ok !== true) return null;
      if (
        obj.platform === "ios" &&
        obj.extensionStatus === "unknown" &&
        obj.enableLocation === "settingsAppStillPage"
      ) {
        return {
          ok: true,
          platform: "ios",
          extensionStatus: "unknown",
          enableLocation: "settingsAppStillPage",
        };
      }
      if (
        obj.platform === "ios" &&
        SAFARI_EXTENSION_STATUSES.includes(obj.extensionStatus as string) &&
        obj.enableLocation === "settingsAppSafariExtensionPage"
      ) {
        return {
          ok: true,
          platform: "ios",
          extensionStatus: obj.extensionStatus as
            "enabled" | "disabled" | "unknown",
          enableLocation: "settingsAppSafariExtensionPage",
        };
      }
      if (
        obj.platform === "macos" &&
        SAFARI_EXTENSION_STATUSES.includes(obj.extensionStatus as string) &&
        obj.enableLocation === "safariExtensionSettings"
      ) {
        return {
          ok: true,
          platform: "macos",
          extensionStatus: obj.extensionStatus as
            "enabled" | "disabled" | "unknown",
          enableLocation: "safariExtensionSettings",
        };
      }
      return null;
    } catch {
      return null;
    }
  }
  /** Ask the one native onboarding gate whether the web view should show onboarding. Null (never
   * a guessed `shouldShow`) outside the app, on any malformed reply, on a failed post, after a port
   * swap, or when a newer read was started. Callers bound it with `boundedNativeRead`. */
  async onboardingState(): Promise<OnboardingStateReply | null> {
    const generation = ++this.onboardingStateReadGeneration;
    const port = this.port;
    if (!port) return null;
    try {
      const reply = await port.postMessage({ kind: "onboardingState" });
      if (generation !== this.onboardingStateReadGeneration || port !== this.port) return null;
      const obj = asObject(reply);
      if (!obj || Array.isArray(obj) || obj.ok !== true) return null;
      if (typeof obj.shouldShow !== "boolean") return null;
      if (obj.platform !== "ios" && obj.platform !== "macos") return null;
      const major = obj.osMajorVersion;
      if (typeof major !== "number" || !Number.isInteger(major) || major < 1) return null;
      return { ok: true, shouldShow: obj.shouldShow, platform: obj.platform, osMajorVersion: major };
    } catch {
      return null;
    }
  }

  /** Mark the one native onboarding gate complete. True only for an explicit `{ ok: true }` from
   * the port this call posted to, while no newer completion was started; anything else (no host,
   * refusal, malformed reply, port swap) is false so the caller keeps onboarding visible. */
  async completeOnboarding(): Promise<boolean> {
    const generation = ++this.onboardingCompletionGeneration;
    const port = this.port;
    if (!port) return false;
    try {
      const reply = await port.postMessage({ kind: "completeOnboarding" });
      if (generation !== this.onboardingCompletionGeneration || port !== this.port) return false;
      const obj = asObject(reply);
      return !!obj && !Array.isArray(obj) && obj.ok === true;
    } catch {
      return false;
    }
  }

  /** Read back the usage-sharing consent the native App Group actually holds, and whether it is
   * an explicit answer. Sharing reads on until a choice is written (AnalyticsIdentity.swift), so
   * only `answered: true` may ever be presented as a saved choice. Strict: both fields must be
   * booleans, otherwise null (never "off"). Null outside the app, on a failed post, after a port
   * swap, or when a newer read was started. Callers bound it with `boundedNativeRead`.
   *
   * `answered` cannot tell an answer to the older 2.1 usage switch from an answer to the new
   * combined email-plus-usage question (owner decision 21): never link email from it alone. */
  async observeAnalyticsConsent(): Promise<AnalyticsConsentObservation | null> {
    const generation = ++this.analyticsConsentReadGeneration;
    const port = this.port;
    if (!port) return null;
    try {
      const reply = await port.postMessage({ kind: "analyticsContext" });
      if (generation !== this.analyticsConsentReadGeneration || port !== this.port) return null;
      const obj = asObject(reply);
      if (!obj || Array.isArray(obj)) return null;
      if (typeof obj.consent !== "boolean" || typeof obj.consentAnswered !== "boolean") return null;
      return { consent: obj.consent, answered: obj.consentAnswered };
    } catch {
      return null;
    }
  }

  /** Write the person's explicit usage-sharing choice straight to the native App Group (the
   * existing `setAnalyticsConsent` writer). True only for `{ ok: true, enabled: <choice>,
   * answered: true }` from the port this call posted to, while no newer write was started;
   * anything else (no host, refusal, an older native reply without `answered`, a stored value
   * that differs, a port swap) is false. Unlike `setAnalyticsConsent`, it never reports a value
   * it did not see stored. */
  async commitAnalyticsConsent(enabled: boolean): Promise<boolean> {
    const generation = ++this.analyticsConsentWriteGeneration;
    const port = this.port;
    if (!port) return false;
    try {
      const reply = await port.postMessage({ kind: "setAnalyticsConsent", enabled });
      if (generation !== this.analyticsConsentWriteGeneration || port !== this.port) return false;
      const obj = asObject(reply);
      return (
        !!obj &&
        !Array.isArray(obj) &&
        obj.ok === true &&
        obj.enabled === enabled &&
        obj.answered === true
      );
    } catch {
      return false;
    }
  }

  /** Read only the combined permission slot; this never asks native to create analytics ids. */
  async observeAnalyticsPermission(): Promise<AnalyticsPermissionObservation | null> {
    const generation = ++this.analyticsPermissionReadGeneration;
    const write = this.analyticsPermissionWriteGeneration;
    const port = this.port;
    if (!port) return null;
    try {
      const reply = await port.postMessage({ kind: "analyticsPermission" });
      if (
        generation !== this.analyticsPermissionReadGeneration ||
        write !== this.analyticsPermissionWriteGeneration ||
        port !== this.port
      )
        return null;
      const obj = asObject(reply);
      if (
        !obj ||
        Array.isArray(obj) ||
        Object.keys(obj).length !== 2 ||
        obj.ok !== true
      )
        return null;
      if (obj.permission === null || obj.permission === false) return { permission: obj.permission };
      const permission = readAnalyticsPermission(obj.permission);
      return permission ? { permission } : null;
    } catch {
      return null;
    }
  }

  /** Existing consent authority's storage write, acknowledged from native committed readback. */
  async commitAnalyticsPermission(
    value: AnalyticsPermission | false,
  ): Promise<boolean> {
    const wanted = value === false ? false : readAnalyticsPermission(value);
    if (wanted === null) return false;
    const generation = ++this.analyticsPermissionWriteGeneration;
    this.analyticsPermissionReadGeneration += 1;
    const port = this.port;
    if (!port) return false;
    try {
      const reply = await port.postMessage({
        kind: "commitAnalyticsPermission",
        permission: wanted,
      });
      if (
        generation !== this.analyticsPermissionWriteGeneration ||
        port !== this.port
      )
        return false;
      const obj = asObject(reply);
      if (
        !obj ||
        Array.isArray(obj) ||
        Object.keys(obj).length !== 2 ||
        obj.ok !== true
      )
        return false;
      const stored =
        obj.permission === null
          ? null
          : readAnalyticsPermission(obj.permission);
      if (wanted === false)
        return obj.permission === false || stored?.state === "stopped";
      return (
        stored !== null && JSON.stringify(stored) === JSON.stringify(wanted)
      );
    } catch {
      return false;
    }
  }

  /**
   * Present native Sign in with Apple. Returns the identity token + raw nonce to exchange via Supabase
   * `signInWithIdToken({ provider: "apple", token, nonce })`. Throws on cancel/failure with the
   * native message.
   */
  async signInWithApple(): Promise<AppleCredential> {
    const obj = asObject(await this.post({ kind: "signInWithApple" }));
    if (!obj || typeof obj.identityToken !== "string") {
      throw new Error(typeof obj?.error === "string" ? obj.error : "Sign in with Apple failed");
    }
    return {
      identityToken: obj.identityToken,
      nonce: typeof obj.nonce === "string" ? obj.nonce : "",
      email: typeof obj.email === "string" ? obj.email : undefined,
      fullName: typeof obj.fullName === "string" ? obj.fullName : undefined,
    };
  }

  /** Re-key RevenueCat to the signed-in Supabase UUID (KTD5 — the timing moved to sign-in;
   * purchase itself runs anonymously, plan 2026-07-15-001). Call when a session exists/appears. */
  async configurePurchases(appUserID: string): Promise<void> {
    await this.post({ kind: "configurePurchases", appUserID });
  }

  /** Buy Still Pro natively. `.entitled` means local StoreKit/RevenueCat purchase feedback succeeded;
   * Pro authority still waits on the RevenueCat→Supabase webhook (U14) and the next reconcile. */
  async purchaseStillPro(): Promise<PurchaseResult> {
    const obj = asObject(await this.post({ kind: "purchase" })) ?? {};
    return {
      outcome: isOutcome(obj.outcome) ? obj.outcome : "failed",
      entitled: obj.entitled === true,
      error: typeof obj.error === "string" ? obj.error : undefined,
    };
  }

  async proOffering(): Promise<NativeLifetimeOffering | null> {
    const reply = asObject(await boundedNativeRead(() => this.post({ kind: "proOffering" }), null));
    if (!PAID_TIER_ENABLED) return parseLifetimeOffering(reply?.offer);
    const legacy = parsePlanOffering(reply?.offer);
    return legacy?.kind === "lifetime" ? legacy : parsePlanCatalog(reply)?.lifetime ?? null;
  }

  /** Buy Still Pro, or with `join` wait again for the purchase native already started (ISS-0134).
   * A reply slower than the deadline is `unsettled`, not `pending`: nothing is known yet, so nothing
   * is sent to verification; the host joins the same purchase instead. A refused reply is not a
   * wait: native answered, after the purchase may already have completed, so it is `pending` and
   * the host verifies the device rather than joining again (which would spin on the same refusal). */
  async purchasePro(offer: NativePlanOffering, options: { readonly join?: boolean } = {}): Promise<NativeProResult> {
    const validated = PAID_TIER_ENABLED ? parsePlanOffering(offer) : parseLifetimeOffering(offer);
    if (!validated || !this.available) return { outcome: "unavailable", receipt: "noSignal" };
    const reply = await boundedNativeRead(
      () => this.post({ kind: "purchasePro", offer: validated, ...(options.join ? { join: true } : {}) }),
      { outcome: "unsettled", receipt: "noSignal" }, NATIVE_PURCHASE_DEADLINE_MS,
      () => ({ outcome: "pending", receipt: "noSignal" }),
    );
    return PAID_TIER_ENABLED ? selectedPlanResult(reply, validated.productId) : parseProResult(reply);
  }

  async restorePro(): Promise<NativeProResult> {
    if (!this.available) return { outcome: "unavailable", receipt: "noSignal" };
    return (PAID_TIER_ENABLED ? selectedPlanResult : parseProResult)(await boundedNativeRead(
      () => this.post({ kind: "restorePro" }),
      { outcome: "failed", receipt: "noSignal" }, NATIVE_PURCHASE_DEADLINE_MS,
    ));
  }

  /** ISS-0132: whether this device holds a verified historical `still_sync` purchase its person
   * bought. Display only: it picks the signed-out "Sign in to restore it" prompt and never grants
   * anything. Any other reply (exactly one boolean member) is false: the ordinary offer shows. */
  async appleHistoricalPurchase(): Promise<boolean> {
    if (!this.available) return false;
    const reply = asObject(await boundedNativeRead(() => this.post({ kind: "appleHistoricalPurchase" }), null, 10_000));
    return reply !== null && Object.keys(reply).join(",") === "historicalPurchase" &&
      reply.historicalPurchase === true;
  }

  async applePurchaseEvidence(): Promise<NativeApplePurchaseEvidence | null> {
    return this.readApplePurchaseEvidence("applePurchaseEvidence");
  }

  async appleLocalPurchaseEvidence(): Promise<NativeApplePurchaseEvidence | null> {
    return this.readApplePurchaseEvidence("appleLocalPurchaseEvidence");
  }

  private async readApplePurchaseEvidence(kind: "applePurchaseEvidence" | "appleLocalPurchaseEvidence"): Promise<NativeApplePurchaseEvidence | null> {
    const reply = asObject(await boundedNativeRead(() => this.post({ kind }), null, 10_000));
    const value = asObject(reply?.evidence);
    if (!value || Object.keys(value).sort().join(",") !== "bundleId,productId,signedTransaction" ||
      (value.productId !== "still_pro_v3" && value.productId !== "still_sync" && (!PAID_TIER_ENABLED || (value.productId !== "still_pro_monthly" && value.productId !== "still_pro_yearly"))) ||
      typeof value.bundleId !== "string" || !value.bundleId || value.bundleId.length > 255 ||
      typeof value.signedTransaction !== "string" || value.signedTransaction.length > 65_536 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.signedTransaction)) return null;
    return { productId: value.productId, bundleId: value.bundleId, signedTransaction: value.signedTransaction };
  }

  async pendingAppRoute(): Promise<NativeAppRoute | null> {
    const reply = asObject(await boundedNativeRead(() => this.post({ kind: "pendingAppRoute" }), null));
    const pending = asObject(reply?.pending);
    if (!pending || Object.keys(pending).sort().join(",") !== "revision,route" ||
      (pending.route !== "pro" && pending.route !== "sync") ||
      typeof pending.revision !== "number" || !Number.isSafeInteger(pending.revision) || pending.revision < 0) return null;
    return { route: pending.route, revision: pending.revision };
  }

  async acknowledgeAppRoute(revision: number): Promise<boolean> {
    if (!Number.isSafeInteger(revision) || revision < 0) return false;
    const reply = asObject(await boundedNativeRead(() => this.post({ kind: "acknowledgeAppRoute", revision }), null));
    return reply?.ok === true && reply.revision === revision;
  }

  /** Restore purchases; returns whether Still Pro is now active per RevenueCat. */
  async restore(): Promise<boolean> {
    return asObject(await this.post({ kind: "restore" }))?.entitled === true;
  }

  /** Current RevenueCat entitlement (the immediate local-UI gate only). */
  async purchaseStatus(): Promise<boolean> {
    return asObject(await this.post({ kind: "purchaseStatus" }))?.entitled === true;
  }

  /** The device receipt oracle (ADR 0003): identity-independent StoreKit 2 truth, refreshed
   * natively as a side effect of this read. Malformed/absent replies are `noSignal` — ambiguity
   * never downgrades. This is how a signed-out purchaser's UI learns it owns Pro (R17). */
  async receiptStatus(): Promise<ReceiptStatusValue> {
    const receipt = asObject(await this.post({ kind: "receiptStatus" }))?.receipt;
    return receipt === "entitled" || receipt === "verifiedNotEntitled" ? receipt : "noSignal";
  }

  /** Attach the device receipt to the signed-in Still account (R7 — RevenueCat syncPurchases,
   * natively gated on session + SDK-identity equality + purchased ownership). Returns whether the
   * entitlement is active on the account identity afterwards. */
  async attachPurchases(): Promise<boolean> {
    return asObject(await this.post({ kind: "attachPurchases" }))?.entitled === true;
  }

  /** The localized store price string for Still Pro (e.g. "$1.99"), from StoreKit via RevenueCat, or
   * null when unavailable (offering not loaded, not configured). The paywall shows the real price
   * instead of a hardcoded one. */
  async price(): Promise<string | null> {
    const price = asObject(await this.post({ kind: "price" }))?.price;
    return typeof price === "string" && price.length > 0 ? price : null;
  }

  /** Reset the native RevenueCat identity on sign-out (RevenueCat logOut + clear the configured user).
   * After this, purchase/restore/status reject until a new session reconfigures (KTD5). No-op on a
   * host with no native port. */
  async signOut(): Promise<void> {
    const reply = asObject(await this.post({ kind: "signOut" }));
    if (reply?.access === "verification_required") throw new Error("Account access requires verification");
  }

  /** Propose the server-reconciled entitlement into the App Group (a SERVER-LANE proposal — the
   * native StampPolicy decides; a downgrade over receipt-proven Pro is blocked there, R13). The
   * Safari extension's background pulls the stamp so paid Pro blocking activates in Safari. Call
   * only with server-confirmed values (a cached offline value must not refresh the TTL stamp). */
  async setEntitlement(entitled: boolean): Promise<void> {
    await this.post({ kind: "setEntitlement", entitled });
  }

  /** Modern scoped cache observation. Native commits time/latches under its actual shared lock.
   * A missing/failed host is recovery, never a conclusive never-owned result. No proof is installed
   * or signed by this read, and caller timestamps/flags are not sent. */
  async observeAccess(): Promise<AccessCacheRecord> {
    const reply = asObject(await this.post({ kind: "getAccess" }));
    if (reply?.ok !== true) throw new Error("Native access requires verification");
    return parseAccessCacheRecord(reply.record);
  }

  /** Native independently obtains the server snapshot; JS supplies no proof, removal or endpoint. */
  async reconcileAccountAccess(accessToken: string): Promise<NativeAccountAccessCommit> {
    if (typeof accessToken !== "string" || !accessToken || new TextEncoder().encode(accessToken).length > 16384) {
      throw new Error("Invalid account access token");
    }
    const result = asObject(await boundedNativeRead(
      () => this.post({ kind: "reconcileAccountAccess", accessToken }), null, 30_000,
    ));
    const offer = PAID_TIER_ENABLED ? readOffer(result?.offer) : null;
    const keys = offer ? "accountId,accountStatus,generation,issuerTime,offer,proofIdentities,schema,sessionId,status"
      : "accountId,accountStatus,generation,issuerTime,proofIdentities,schema,sessionId,status";
    if (!result || Array.isArray(result) || Object.keys(result).sort().join(",") !== keys ||
      (offer && result.accountStatus === "unavailable") || result.schema !== 1 ||
      result.status !== "committed" || !isSafeAccessInteger(result.generation) ||
      !["verified", "none", "conflict", "unavailable"].includes(result.accountStatus as string) ||
      !isSafeAccessInteger(result.issuerTime) || !isAccessUUID(result.accountId) || !isAccessUUID(result.sessionId) ||
      !Array.isArray(result.proofIdentities) || result.proofIdentities.length > 16 ||
      result.proofIdentities.some(value => typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}:[0-9a-f]{128}$/.test(value)) ||
      new Set(result.proofIdentities).size !== result.proofIdentities.length ||
      (result.accountStatus === "verified" && result.proofIdentities.length === 0) ||
      (["none", "unavailable"].includes(result.accountStatus as string) && result.proofIdentities.length !== 0)) {
      throw new Error("Native account access requires verification");
    }
    return (offer ? { ...result, offer } : result) as unknown as NativeAccountAccessCommit;
  }

  async installAppleAccess(value: NativeAppleAccessInstall): Promise<NativeAppleAccessCommit> {
    const linked = value.accountProof !== undefined || value.accessToken !== undefined;
    const expected = ["issuerTime", "localProof", "nativeBinding", ...(linked ? ["accountProof", "accessToken"] : [])].sort().join(",");
    if (Object.keys(value).sort().join(",") !== expected || !isSafeAccessInteger(value.issuerTime) ||
      ![value.nativeBinding, value.localProof].every(v => typeof v === "string" && v.length > 0 && v.length <= 6144) ||
      (linked && !(typeof value.accountProof === "string" && value.accountProof.length > 0 && value.accountProof.length <= 6144 &&
        typeof value.accessToken === "string" && value.accessToken.length > 0 && value.accessToken.length <= 16384))) {
      throw new Error("Invalid native Apple access installation");
    }
    const result = parseNativeAppleAccessCommit(await boundedNativeRead(
      () => this.post({ kind: "installAppleAccess", ...value }), null, 30_000,
    ));
    if (result.verifiedAt !== value.issuerTime || linked !== (result.accountProofIdentity !== null)) {
      throw new Error("Mismatched native Apple access commit");
    }
    return result;
  }

  async observeAppleAccess(): Promise<NativeAppleAccessObservation> {
    return this.readAppleAccess("observeAppleAccess");
  }

  /** Native filters signed local bindings against current independently verified purchaser identity. */
  async observeAppleLinkAccess(): Promise<NativeAppleAccessObservation> {
    return this.readAppleAccess("observeAppleLinkAccess");
  }

  private async readAppleAccess(kind: "observeAppleAccess" | "observeAppleLinkAccess"): Promise<NativeAppleAccessObservation> {
    const r = asObject(await boundedAccessRead(() => this.post({ kind })));
    if (!r || Object.keys(r).sort().join(",") !== "generation,rights,schema" || (r.schema !== 1 && (!PAID_TIER_ENABLED || r.schema !== 2)) ||
      !isSafeAccessInteger(r.generation) || !Array.isArray(r.rights) || r.rights.length > 32) {
      throw new Error("Native Apple access observation requires verification");
    }
    const rights = r.rights.map(value => {
      const right = asObject(value);
      if (!right || Object.keys(right).sort().join(",") !== "expiresAt,linkedAccount,localProofIdentity,localRight,ownershipRevision,status,verifiedAt" ||
        !["purchased", "verification_required"].includes(right.status as string) ||
        !(right.linkedAccount === null || isAccessUUID(right.linkedAccount))) {
        throw new Error("Invalid native Apple right observation");
      }
      const { linkedAccount: _linkedAccount, ...signed } = right;
      parseNativeAppleAccessCommit({ ...signed, schema: PAID_TIER_ENABLED ? r.schema : 1, status: "committed", generation: r.generation, accountProofIdentity: null });
      return right as unknown as NativeAppleAccessRight;
    });
    if (new Set(rights.map(r => r.localRight)).size !== rights.length) throw new Error("Duplicate native Apple right");
    return { schema: PAID_TIER_ENABLED ? r.schema : 1, generation: r.generation, rights };
  }

  /** Resolved native projection only. The native host owns account/mapping/trust/time context. */
  async observeBenefits(): Promise<BenefitAccessSnapshot> {
    const reply = asObject(await boundedAccessRead(() => this.post({ kind: "getBenefitAccess" })));
    if (reply?.ok !== true) throw new Error("Native benefit access requires verification");
    return parseBenefitAccessSnapshot(reply.snapshot);
  }

  async setAccountSyncStatus(status: AccountSyncStatus | null): Promise<void> {
    const reply = asObject(await this.post({ kind: "setAccountSyncStatus", status }));
    if (this.available && reply?.ok !== true) throw new Error("Account status could not be saved");
  }

  async sharedSyncSession(message: SharedSyncSessionMessage): Promise<Record<string, unknown> | null> {
    return asObject(await this.post(message));
  }

  /** The analytics launch context, or null outside the app or on a malformed reply. */
  async analyticsContext(): Promise<AnalyticsContextReply | null> {
    const o = asObject(await this.post({ kind: "analyticsContext" }));
    if (!o) return null;
    // Validated at the boundary: only Still ids and a version number may reach an event.
    const id = (v: unknown) => (isAnalyticsId(v) ? v : null);
    const version = (v: unknown) => (isVersion(v) ? v : null);
    const platform = o.platform === "ios" || o.platform === "macos" ? o.platform : null;
    const appVersion = version(o.appVersion);
    const installId = id(o.installId);
    const anchorId = id(o.anchorId);
    if (!platform || !appVersion || !installId || !anchorId) return null;
    return {
      platform,
      appVersion,
      installId,
      anchorId,
      created: o.created === true,
      returning: o.returning === true,
      previousVersion: version(o.previousVersion),
      consent: o.consent === true, // fails closed if the field is ever missing
      noticeSeen: o.noticeSeen === true,
      extensionEnabled: typeof o.extensionEnabled === "boolean" ? o.extensionEnabled : null,
      device: isDeviceClass(o.device) ? o.device : null,
    };
  }

  /** Save the app's "Share usage data" switch (the Safari extension follows it). Resolves to the
   * stored value. */
  async setAnalyticsConsent(enabled: boolean): Promise<boolean> {
    const reply = asObject(await this.post({ kind: "setAnalyticsConsent", enabled }));
    return typeof reply?.enabled === "boolean" ? reply.enabled : !enabled;
  }

  async acknowledgeAnalyticsNotice(): Promise<void> {
    await this.post({ kind: "acknowledgeAnalyticsNotice" });
  }

  /** Save when the app stamped `installed`, so the Safari extension never stamps setup before it. */
  async recordAnalyticsInstall(at: number, deviceId: string): Promise<void> {
    await this.post({ kind: "recordAnalyticsInstall", at, deviceId });
  }

  protected async post(message: NativeMessage): Promise<unknown> {
    // No native host (e.g. the bundle opened in a plain browser) → null, so callers degrade rather
    // than throw.
    const port = this.port;
    return port ? port.postMessage(message) : null;
  }
}

// Keep plan-specific methods out of the host when offers are disabled.
export class NativeBridge extends NativeBridgeBase {
  async proOfferings(): Promise<NativePlanCatalog | null> {
    if (!PAID_TIER_ENABLED) return null;
    return parsePlanCatalog(await boundedNativeRead(() => this.post({ kind: "proOffering" }), null));
  }

  /** Functional build admission is independent of usage sharing and carries no analytics identity. */
  async proBuild(): Promise<{ surface: "apple_mobile_host" | "apple_macos_host"; build: string } | null> {
    if (!PAID_TIER_ENABLED) return null;
    const result = asObject(await boundedNativeRead(() => this.post({ kind: "proBuild" }), null));
    if (!result || Object.keys(result).sort().join() !== "build,surface" ||
      (result.surface !== "apple_mobile_host" && result.surface !== "apple_macos_host") ||
      typeof result.build !== "string" || !/^\d+\.\d+\.\d+$/.test(result.build)) return null;
    return { surface: result.surface, build: result.build };
  }

  /** Native consumes a single, recent lifetime-purchase authorization. */
  async manageSubscriptionsAfterPurchase(): Promise<boolean> {
    if (!PAID_TIER_ENABLED) return false;
    if (!this.available) return false;
    const reply = asObject(await boundedNativeRead(
      () => this.post({ kind: "manageSubscriptionsAfterPurchase" }), null, NATIVE_PURCHASE_DEADLINE_MS,
    ));
    return !!reply && Object.keys(reply).length === 1 && reply.ok === true;
  }

  async manageWebSubscription(url: string): Promise<boolean> {
    if (!PAID_TIER_ENABLED) return false;
    if (!/^https:\/\/billing\.stripe\.com\/p\/session\/[a-zA-Z0-9_-]{1,2048}$/.test(url)) return false;
    const reply = asObject(await boundedNativeRead(() => this.post({ kind: "manageWebSubscription", url }), null));
    return reply?.opened === true && Object.keys(reply).length === 1;
  }

  async appleDeviceSubscription(): Promise<AccountOfferFacts["subscription"]> {
    if (!PAID_TIER_ENABLED) return null;
    const reply = asObject(await boundedNativeRead(() => this.post({ kind: "appleDeviceSubscription" }), null));
    if (!reply || Object.keys(reply).join() !== "subscription") return null;
    const facts = readOffer({ trial: "unavailable", subscription: reply.subscription, apple_backup_trial_enabled: false });
    return facts?.subscription?.store === "apple" ? facts.subscription : null;
  }

  async purchaseTrial(accountId: string, sessionId: string): Promise<BackupTrialEvidence | "cancelled" | null> {
    if (!PAID_TIER_ENABLED) return null;
    if (!this.available || !isAccessUUID(accountId) || !isAccessUUID(sessionId)) return null;
    const reply = asObject(await boundedNativeRead(
      () => this.post({ kind: "purchaseTrial", accountId, sessionId }), null, NATIVE_PURCHASE_DEADLINE_MS,
    ));
    if (reply?.outcome === "cancelled") return "cancelled";
    if (!reply || reply.outcome !== "purchased" || Object.keys(reply).sort().join() !== "evidence,outcome") return null;
    const raw = asObject(reply.evidence);
    return raw?.productId === "still_pro_trial_30d" && validTransaction(raw)
      ? { productId: raw.productId, signedTransaction: raw.signedTransaction, bundleId: raw.bundleId } : null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (value == null || value === "") return null;
  const obj: unknown = typeof value === "string" ? safeParse(value) : value;
  return obj && typeof obj === "object" ? (obj as Record<string, unknown>) : null;
}

function isOutcome(value: unknown): value is PurchaseOutcome {
  return (
    value === "purchased" ||
    value === "cancelled" ||
    value === "pending" ||
    value === "unavailable" ||
    value === "staleIdentity" ||
    value === "failed"
  );
}

function parseLifetimeOffering(raw: unknown): NativeLifetimeOffering | null {
  const value = asObject(raw);
  if (!value || Array.isArray(value) || Object.keys(value).sort().join(",") !==
    "currencyCode,kind,offeringId,package,packageId,price,productId" ||
    value.productId !== "still_pro_v3" || value.offeringId !== "still_pro_v3" ||
    value.packageId !== "$rc_lifetime" || value.package !== "still-pro-v3" ||
    value.kind !== "lifetime" || typeof value.price !== "string" || !value.price.trim() ||
    typeof value.currencyCode !== "string" || !/^[A-Z]{3}$/.test(value.currencyCode)) return null;
  return { productId: "still_pro_v3", offeringId: "still_pro_v3", packageId: "$rc_lifetime",
    package: "still-pro-v3", kind: "lifetime", price: value.price, currencyCode: value.currencyCode };
}

function parsePlanOffering(raw: unknown): NativePlanOffering | null {
  const value = asObject(raw);
  if (!value || Array.isArray(value) || Object.keys(value).sort().join(",") !==
    "currencyCode,kind,offeringId,package,packageId,price,productId" ||
    value.offeringId !== "still_pro_v3" || value.package !== "still-pro-v3" ||
    typeof value.price !== "string" || !value.price.trim() ||
    typeof value.currencyCode !== "string" || !/^[A-Z]{3}$/.test(value.currencyCode)) return null;
  const base = { offeringId: "still_pro_v3", package: "still-pro-v3",
    price: value.price, currencyCode: value.currencyCode } as const;
  if (value.kind === "lifetime" && value.productId === "still_pro_v3" && value.packageId === "$rc_lifetime")
    return { ...base, kind: value.kind, productId: value.productId, packageId: value.packageId };
  if (!PAID_TIER_ENABLED) return null;
  if (value.kind === "monthly" && value.productId === "still_pro_monthly" && value.packageId === "$rc_monthly")
    return { ...base, kind: value.kind, productId: value.productId, packageId: value.packageId };
  if (value.kind === "yearly" && value.productId === "still_pro_yearly" && value.packageId === "$rc_annual")
    return { ...base, kind: value.kind, productId: value.productId, packageId: value.packageId };
  return null;
}

function parsePlanCatalog(raw: unknown): NativePlanCatalog | null {
  if (!PAID_TIER_ENABLED) return null;
  const reply = asObject(raw);
  if (!reply || Object.keys(reply).join() !== "offers" || !Array.isArray(reply.offers) || reply.offers.length !== 3) return null;
  const offers = reply.offers.map(parsePlanOffering);
  const monthly = offers.find(item => item?.kind === "monthly");
  const yearly = offers.find(item => item?.kind === "yearly");
  const lifetime = offers.find(item => item?.kind === "lifetime");
  return monthly && yearly && lifetime && monthly.currencyCode === yearly.currencyCode && yearly.currencyCode === lifetime.currencyCode
    ? { monthly, yearly, lifetime } : null;
}

function validTransaction(value: Record<string, unknown>): value is Record<string, unknown> & { bundleId: string; signedTransaction: string } {
  return Object.keys(value).sort().join(",") === "bundleId,productId,signedTransaction" &&
    typeof value.bundleId === "string" && /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(value.bundleId) && value.bundleId.length <= 160 &&
    typeof value.signedTransaction === "string" && value.signedTransaction.length <= 24_000 &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.signedTransaction);
}

// A restore has no selected product, so it must never count as a new purchase.
function selectedPlanResult(raw: unknown, expected?: NativePlanOffering["productId"]): NativeProResult {
  const result = parseProResult(raw);
  if (result.outcome !== "purchased" || result.productId === expected) return result;
  return { outcome: "pending", receipt: result.receipt, ...(result.productId ? { productId: result.productId } : {}) };
}

function parseProResult(raw: unknown): NativeProResult {
  const value = asObject(raw);
  const failed: NativeProResult = { outcome: "failed", receipt: "noSignal" };
  if (!value || Array.isArray(value) || Object.keys(value).some((key) =>
    !["outcome", "receipt", "productId", "newPurchaseEvidence"].includes(key))) return failed;
  const outcomes: readonly NativeProOutcome[] = ["purchased", "restored", "cancelled", "pending",
    "unavailable", "staleIdentity", "nothing", "failed", "unsettled"];
  if (!outcomes.includes(value.outcome as NativeProOutcome) ||
    !["entitled", "verifiedNotEntitled", "noSignal"].includes(value.receipt as string)) return failed;
  const receipt = value.receipt as ReceiptStatusValue;
  const productId = value.productId === "still_pro_v3" || value.productId === "still_sync" ||
    (PAID_TIER_ENABLED && (value.productId === "still_pro_monthly" || value.productId === "still_pro_yearly")) ? value.productId : undefined;
  if (value.productId !== undefined && !productId) return failed;
  let outcome = value.outcome as NativeProOutcome;
  if ((outcome === "purchased" || outcome === "restored") &&
    (receipt !== "entitled" || !productId || (outcome === "purchased" && !PAID_TIER_ENABLED && productId !== "still_pro_v3"))) outcome = "pending";
  // ISS-0136: a store action that did not conclude while the device holds a verified, unrevoked
  // receipt for the sellable product is a purchase awaiting verification, never "not confirmed".
  // The same rule as native's ApplePurchaseActionResult, kept here too so an older app build gets it.
  if ((outcome === "failed" || outcome === "staleIdentity") && receipt === "entitled" &&
    (PAID_TIER_ENABLED ? productId && productId !== "still_sync" : productId === "still_pro_v3")) outcome = "pending";
  if (outcome === "nothing" && receipt === "entitled") return failed;
  const evidence = asObject(value.newPurchaseEvidence);
  const newPurchaseEvidence: NativeApplePurchaseEvidence | undefined = outcome === "purchased" && evidence &&
    Object.keys(evidence).sort().join(",") === "bundleId,productId,signedTransaction" &&
    (PAID_TIER_ENABLED ? !!productId && evidence.productId === productId : evidence.productId === "still_pro_v3") && typeof evidence.bundleId === "string" &&
    /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(evidence.bundleId) && evidence.bundleId.length <= 160 &&
    typeof evidence.signedTransaction === "string" && evidence.signedTransaction.length <= 24_000 &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(evidence.signedTransaction)
      ? PAID_TIER_ENABLED
        ? { productId: productId!, bundleId: evidence.bundleId, signedTransaction: evidence.signedTransaction }
        : evidence as unknown as NativeApplePurchaseEvidence
      : undefined;
  return { outcome, receipt, ...(productId ? { productId } : {}), ...(newPurchaseEvidence ? { newPurchaseEvidence } : {}) };
}
