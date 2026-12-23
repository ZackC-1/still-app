import { ChromeStorageAdapter, SettingsCache, type StoredSettingsRecord } from "@still/core/storage";
import { ChromeEntitlementAdapter, EntitlementCache, packagedAccessContext, type AccessPlatform } from "@still/core/entitlement";
import { committedToggleReporter, proInterestReporter, UiController, type CommittedPopupBinding, type CommittedPopupToggle, type ProInterestReporter } from "@still/core/ui";
import { watchAccountStatus } from "@still/core/ui/account-status";
import { createDesktopPopupBinding } from "@still/core/ui/v3/desktop-popup-binding";
import { safariPopupReporter } from "./safari-popup-offer.js";
import { readAccountStatus } from "./account-status.js";
import { createSafariPageAnalytics } from "./analytics.js";
import { savedRecordIsAtomic, selectSafariV3Build, type SafariV3BuildInput } from "./safari-v3.js";

// Composition for the Safari V3 popup and settings page. Reached only from the entrypoints'
// dynamic import, which default builds fold away (see entrypoints/popup/main.ts).
//
// Authority: the ordinary extension-page settings cache. On a Safari extension page it reads the
// App Group record through the app's native handler and saves each deliberate switch as ONE native
// settings intent (ChromeStorageAdapter.commitIntent → SharedSettingsStore.commitIntent), then
// mirrors the committed record into browser.storage so the content scripts keep blocking with it.
// No legacy `set` is sent.
//
// This is the Safari subset of createExtensionUiController (no purchase injection, the app owns the
// account), composed here rather than through that factory for one reason: every watcher it starts
// is returned in `stop()`, so a failed mount can hand the page to the legacy screen with nothing
// left running twice. `opened` is reported only once the V3 screen has really mounted.

export interface SafariV3Composition {
  readonly controller: UiController;
  readonly binding: CommittedPopupBinding;
  /** Existing usage events for a really committed switch; nothing for a refused or failed one. */
  report(toggle: CommittedPopupToggle): void;
  proInterest: ProInterestReporter;
  readonly popupOffer: ReturnType<typeof safariPopupReporter>;
  readonly accountSettled: Promise<void>;
  /** The existing `opened` event, sent by the caller after a successful mount. */
  opened(): void;
  /** Resolves once the first settings read settled, either way. Until then a hold is "checking". */
  readonly settled: Promise<void>;
  /** Stop the binding, account polling, entitlement and settings watchers. Idempotent. */
  stop(): void;
}

/**
 * Remembers the stylesheets the page has now; the returned function removes every stylesheet link
 * added since. Loading the V3 components makes Vite add their `<link rel="stylesheet">` tags
 * before anything mounts, so a V3 attempt that hands over to the legacy screen calls it first:
 * the legacy screen then runs with exactly the styles it was built with.
 */
export function trackAddedStylesheets(doc: Document = document): () => void {
  const before = new Set(doc.querySelectorAll('link[rel="stylesheet"]'));
  return () => {
    for (const link of doc.querySelectorAll('link[rel="stylesheet"]')) {
      if (!before.has(link)) link.remove();
    }
  };
}

/**
 * One read-only look at the saved record: a native `get` (or, with the app unreachable, the copy
 * already in browser storage). It never initializes, converts or writes anything, and it never
 * starts watching, so there is nothing to tear down.
 */
async function probeSavedRecord(): Promise<StoredSettingsRecord> {
  const probe = new SettingsCache(new ChromeStorageAdapter());
  await probe.hydrate().catch(() => {
    /* A failed read with no retained copy leaves no atomic record: the caller keeps legacy. */
  });
  return probe.currentRecord();
}

/**
 * Whether this page shows V3: the build opted in and the saved record is the Apple app's atomic
 * record. Side-effect free apart from the probe's single read.
 */
export async function decideSafariV3(
  env: SafariV3BuildInput,
  probe: () => Promise<StoredSettingsRecord | null> = probeSavedRecord,
): Promise<boolean> {
  return selectSafariV3Build(env) && savedRecordIsAtomic(await probe());
}

/** Build the V3 composition. Call only after decideSafariV3 said yes. `platform` is Safari's own
 * platform answer (safariAccessPlatform); without it the page seeds its first snapshot as an
 * unknown platform, which never claims a desktop-layout control. */
export function composeSafariV3(where: "popup" | "options", platform: AccessPlatform = "unknown"): SafariV3Composition {
  // Everything started so far, newest first. A throw partway through stops each of them, so a
  // failed composition leaves nothing running for the legacy screen to run beside.
  const started: Array<() => void> = [];
  try {
    return startComposition(where, platform, started);
  } catch (error) {
    for (const stop of started.reverse()) {
      try {
        stop();
      } catch {
        /* Keep stopping the rest. */
      }
    }
    throw error;
  }
}

function startComposition(where: "popup" | "options", platform: AccessPlatform, started: Array<() => void>): SafariV3Composition {
  // Same nudge as the legacy page: the background pulls the app's record and access into storage.
  void browser.runtime.sendMessage({ kind: "reconcile" }).catch(() => {});
  const analytics = createSafariPageAnalytics();
  const requestSync = () => {
    if (import.meta.env.VITE_MODERN_SETTINGS_SYNC_ENABLED === "true" && import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY)
      void browser.runtime.sendMessage({ kind: "popupSettingsSync" }).catch(() => {});
  };
  const cache = new SettingsCache(new ChromeStorageAdapter({ onNativeCommit: requestSync }));
  // A failed first read is a held state the screen shows and can retry; never unhandled.
  const settled = cache.hydrate().then(
    () => {},
    () => {},
  );
  const unwatchSettings = cache.watch();
  started.push(unwatchSettings);
  const controller = new UiController({
    cache,
    host: { canPurchase: false },
    analytics,
    where,
  });
  controller.accountManagedByApp = true;
  // Safari's own host list for this device, the same one its background resolves.
  const entitlement = new EntitlementCache(new ChromeEntitlementAdapter(), { access: packagedAccessContext("safari", platform) });
  let live = true;
  const unsubscribeEntitlement = entitlement.subscribe((entitled) => {
    controller.entitled = entitled;
  });
  started.push(unsubscribeEntitlement);
  void entitlement.hydrate().then((entitled) => {
    if (live) controller.entitled = entitled;
  });
  const unwatchEntitlement = entitlement.watch();
  started.push(unwatchEntitlement);
  // Ask the access authority once, as every other host page does, so a paid seed (`checking`)
  // always resolves or fails over to verification_required. Paid off, this answers at once.
  void entitlement.refreshAccess();
  // The controller starts at null. Wait for the first native answer before advertising a
  // signed-out trial to someone who may already have signed in or used it.
  let accountRead!: () => void;
  const accountSettled = new Promise<void>(resolve => { accountRead = resolve; });
  const stopAccount = watchAccountStatus(controller, () =>
    readAccountStatus(() => cache.currentRecord()).finally(accountRead));
  started.push(stopAccount);
  const binding = createDesktopPopupBinding(cache, entitlement);
  started.push(() => binding.stop());
  return {
    controller,
    binding,
    report: committedToggleReporter(analytics, where),
    proInterest: proInterestReporter(analytics, where),
    popupOffer: safariPopupReporter(analytics),
    accountSettled,
    opened() {
      requestSync();
      analytics.track("opened", { where });
    },
    settled,
    stop() {
      if (!live) return;
      live = false;
      binding.stop();
      stopAccount();
      unwatchEntitlement();
      unsubscribeEntitlement();
      unwatchSettings();
    },
  };
}
