import {
  ANALYTICS_MESSAGE_KIND,
  CONSENT_KEY,
  createLegacyExtensionAnalyticsHost,
  createPageAnalytics as createSharedPageAnalytics,
  createStoredConsent,
  readAnalyticsPermission,
  resolveAnalyticsIdentity,
  USAGE_PERMISSION_VERSION,
  type AnalyticsConfig,
  type AnalyticsKeyValue,
  type AnalyticsSend,
  type ExtensionAnalyticsHost,
  type ExtensionAnalyticsHostDeps,
  type SubjectDeps,
} from "@still/core/analytics";
import type { UiAnalytics } from "@still/core/ui";
import { isExtensionPageSender } from "./session-messages.js";
import { isFirefoxAndroid, type RuntimePlatform } from "./runtime-platform.js";

// Product analytics for the Chrome and Firefox builds, over core's shared extension host
// (@still/core/analytics extension-host.ts). What is specific to these two browsers lives here:
//
//   * Ids: an install id in chrome.storage.local and a person anchor in chrome.storage.sync, which
//     follows the person's Google or Firefox account to their other computers.
//   * Consent. Intended: Chrome starts on, with the one-time notice and the settings switch as the
//     off path; Firefox follows the optional `technicalAndInteraction` data-collection permission.
//     This 2.x wrapper is kept byte-for-byte for the shipped 2.x bundles, but it supplies none of
//     the permission/policy inputs the current core client requires, so it reports nothing. V3
//     builds use default-on-analytics.ts, which implements the intended behaviour.

export { ANALYTICS_MESSAGE_KIND } from "@still/core/analytics";

const FIREFOX_DATA = { data_collection: ["technicalAndInteraction"] };

/** Firefox's data-collection permission calls, which @types/chrome does not describe. */
interface DataCollectionPermissions {
  contains(p: typeof FIREFOX_DATA): Promise<boolean>;
  request(p: typeof FIREFOX_DATA): Promise<boolean>;
  remove(p: typeof FIREFOX_DATA): Promise<boolean>;
}

function dataPermissions(): DataCollectionPermissions {
  return chrome.permissions as unknown as DataCollectionPermissions;
}

export function storageKeyValue(area: chrome.storage.StorageArea): AnalyticsKeyValue {
  return {
    async get(key) {
      return (await area.get(key))[key] ?? null;
    },
    async set(key, value) {
      await area.set({ [key]: value });
    },
  };
}

export interface BackgroundAnalyticsDeps {
  readonly isFirefox: boolean;
  /** The browser's own platform answer (lib/runtime-platform.ts). Absent means desktop. In Firefox
   * for Android it reports the existing closed surface "firefox-android"; nothing else changes. */
  readonly platform?: Promise<RuntimePlatform>;
  readonly config: AnalyticsConfig;
  /** Packaged context; QA builds label every event build_channel "test" (buildChannelEnvelope). */
  readonly envelope?: { readonly build_channel: "test" };
  readonly plan?: ExtensionAnalyticsHostDeps["plan"];
  readonly appVersion: string;
  readonly local: AnalyticsKeyValue;
  /** Where the queue waits: IndexedDB private to the background, never seen by content scripts. */
  readonly queue?: AnalyticsKeyValue | null;
  /** chrome.storage.sync: follows the person's Google or Firefox account between computers. */
  readonly shared: AnalyticsKeyValue | null;
  /** How long a fresh install waits for storage.sync to deliver an anchor (default 4s). */
  readonly sharedGraceMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Firefox permission check; injectable for tests. */
  readonly firefoxPermissionGranted?: () => Promise<boolean>;
  /** Firefox permission withdrawal (V3 default-on builds, default-on-analytics.ts); injectable for tests. */
  readonly firefoxPermissionRevoke?: () => Promise<unknown>;
  /** V3 default-on builds: request this device's identity for a signed-in account
   * (supabaseSubjectIssuer). Read only by default-on-analytics.ts. */
  readonly issueSubject?: SubjectDeps["issue"];
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly uuid?: () => string;
  /** Ask Still's server to put the signed-in account's email on its PostHog person
   * (analytics-identify). Absent on builds without Supabase. */
  readonly identifyOnServer?: () => Promise<void>;
  /** Random-time flush for quietly recorded events (chrome.alarms). */
  readonly requestQuietFlush?: () => void;
  readonly reportPurchases?: () => void;
}

export function createBackgroundAnalytics(
  deps: BackgroundAnalyticsDeps,
  runtimeId: string,
  extensionOrigin: string,
): ExtensionAnalyticsHost {
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const stored = createStoredConsent(deps.local, true);
  const granted =
    deps.firefoxPermissionGranted ?? (() => dataPermissions().contains(FIREFOX_DATA).catch(() => false));
  let identity: ReturnType<typeof resolveAnalyticsIdentity> | null = null;
  // Surface and device come from the browser's own platform answer. Firefox for Android is the
  // existing closed surface "firefox-android" (same "firefox" store) and reports no device class:
  // the platform cannot tell a phone from a tablet, and Still never guesses from the screen.
  // Desktop Firefox and every Chromium browser keep exactly what they reported before.
  let surface: "chrome" | "firefox" | "firefox-android" = deps.isFirefox ? "firefox" : "chrome";
  let device: "desktop" | undefined = "desktop";
  // Every event is built only after consent is read, and every send re-reads consent before it
  // checks queued events, so gating consent on this answer means no event is ever built or checked
  // against a surface that is about to change.
  const platformKnown = (deps.platform ?? Promise.resolve<RuntimePlatform>("desktop"))
    .catch((): RuntimePlatform => "desktop")
    .then((platform) => {
      if (isFirefoxAndroid(deps.isFirefox, platform)) {
        surface = "firefox-android";
        device = undefined;
      }
    });
  const firefoxConsent = granted;
  const storedConsent = () => stored.get();
  return createLegacyExtensionAnalyticsHost({
    get surface() {
      return surface;
    },
    get device() {
      return device;
    },
    config: deps.config,
    envelope: deps.envelope,
    appVersion: deps.appVersion,
    local: deps.local,
    queueStore: deps.queue ?? undefined,
    // Wait briefly on a fresh install for Chrome/Firefox sync to bring this account's anchor.
    identity: () =>
      (identity ??= resolveAnalyticsIdentity({
        local: deps.local,
        shared: deps.shared,
        uuid,
        sharedGraceMs: deps.sharedGraceMs ?? 4_000,
        sleep: deps.sleep,
      })),
    consent: () => platformKnown.then(deps.isFirefox ? firefoxConsent : storedConsent),
    storeConsent: deps.isFirefox ? undefined : (enabled) => stored.set(enabled),
    noticeApplies: !deps.isFirefox,
    isTrustedPage: (sender) => isExtensionPageSender(sender, runtimeId, extensionOrigin),
    identifyOnServer: deps.identifyOnServer,
    requestQuietFlush: deps.requestQuietFlush,
    fetch: deps.fetch,
    now: deps.now,
    uuid,
  });
}

const defaultSend: AnalyticsSend = (message) =>
  Promise.resolve(chrome.runtime.sendMessage({ kind: ANALYTICS_MESSAGE_KIND, ...message }));

export interface CheckoutReturnObservation {
  readonly permissionOrigin: string;
  reportUnknown(): void;
}

/** Keep a return under the usage permission in force before rechecking access. */
export async function observeCheckoutReturn(isFirefox: boolean, send: AnalyticsSend = defaultSend): Promise<CheckoutReturnObservation | null> {
  try {
    const [stored, browserGranted] = await Promise.all([
      chrome.storage.local.get(CONSENT_KEY),
      isFirefox ? dataPermissions().contains(FIREFOX_DATA) : true,
    ]);
    const permission = readAnalyticsPermission(stored[CONSENT_KEY]);
    if (!browserGranted || permission?.state !== "granted" || permission.version !== USAGE_PERMISSION_VERSION) return null;
    return {
      permissionOrigin: permission.origin,
      reportUnknown() {
        void send({
          action: "track", name: "checkout_returned", props: { outcome: "unknown" },
          expectedPermissionOrigin: permission.origin,
        }).catch(() => {});
      },
    };
  } catch {
    return null;
  }
}

/** The popup/options side: messages to the background, and Firefox's prompt inside the tap. */
export function createPageAnalytics(isFirefox: boolean, send: AnalyticsSend = defaultSend): UiAnalytics {
  return createSharedPageAnalytics({
    send,
    changeConsent: isFirefox
      ? (enabled) => (enabled ? dataPermissions().request(FIREFOX_DATA) : dataPermissions().remove(FIREFOX_DATA))
      : undefined,
  });
}
