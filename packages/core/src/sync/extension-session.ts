import { PAID_TIER_ENABLED } from "@still/shared-types";
import type { EntitlementRecordStore } from "../entitlement/cache.js";
import type { AccountSyncStatus } from "./account-status.js";
import { readAccountDeletionResult, type AccountDeletionResult } from "./account-deletion.js";
import type {
  AccountAuthPort,
  AccountConfirmationPort,
  VerifiedAccount,
  AuthPort,
  BackendPort,
  CheckedReconcilePort,
  CodeAuthPort,
  RequestCodeOutcome,
  VerifyCodeOutcome,
  WebCheckoutOutcome,
  WebCheckoutSelection,
  WebCheckoutPort,
} from "./ports.js";
import type { LastSyncedIdentityStore, SyncService } from "./service.js";
import { createTeardownGeneration } from "./teardown-generation.js";
import { isAccessUUID } from "../entitlement/access-proof.js";

// The extension-session orchestrator (plan U5) — the Chromium half of the entitlement lane
// (CONTEXT.md): the background context owns the Supabase session, the authenticated reconcile→
// cache writes, the checkout-pending lifecycle, the content-script nudge, the sync lifecycle, and
// the shared voluntary teardown. Mirrors createAppleSession's shape: a factory over injected deps
// so every money-flow branch is unit-testable; the WXT background entrypoint (U6) stays thin
// wiring — it builds the deps, registers the message router (with sender validation: privileged
// handlers only for extension-page senders; content scripts reach only the onNudge nudge), and
// forwards messages here.
//
// Money-flow invariants owned by this module (R2/R4/R7/R8/R9):
//   • Definitive-write rule: the entitlement record is written only from an authenticated server
//     reconcile — explicit `false` included, `updatedAt` restamped even when unchanged (R7) —
//     and NEVER on an unknown/offline answer (AE6: the cache rides out its TTL).
//   • auth-required ≠ teardown: an involuntary 401 surfaces a re-sign-in and leaves the cache and
//     any checkout-pending flag untouched; only voluntary sign-out/delete downgrades.
//   • Teardown parity: sign-out and account deletion route through ONE shared purge — explicit
//     `entitled: false` write (subscribers only fire on a value), pendingOtp/checkoutPending/
//     intent/nudge-stamp cleared, the recorded checkout tab closed best-effort. The last-synced
//     identity is the one thing the purge does NOT touch: see ExtensionIdentityStore.
//   • Identity switch (AE5): verifyCode as a different user purges the previous account's grant
//     and pending state BEFORE anything of the new user's lands — through the same purge helper,
//     minus its one leaving-only step, the removal of the persisted session. Verifying the code
//     has already put the new person's session under that key, so removing it there would delete
//     the session the sign-in just created.
//   • Wake resumes, never re-reconciles (R2 hard rule): resume() restarts the sync write-through
//     from the CACHED entitlement record and spends no purchase-service query; live reconcile
//     stays on the R4 triggers (popup open, qualifying nudge). It does read the account's settings
//     once, which is a different call and the only way a browser that has been closed can learn
//     what another device changed while it was shut.
//   • Defensive boot: every persisted record parses garbage as absent — a corrupt slot can never
//     throw during startup or wedge a pending state (the chrome-adapter garbage-timestamp rule).
//
// Supabase client config contract (built in U6; recorded here because this module owns the
// session): ONE client, in the background only — `persistSession: true`,
// `detectSessionInUrl: false`, `autoRefreshToken: false` (token refresh is lazy: `getSession()`
// on wake) — over a chrome.storage.local-backed auth storage adapter under a distinct
// `storageKey` (trade-off accepted and documented in the plan's KTD).

/** The build-time Supabase trust config for the extension spine (U6). */
export interface ExtensionSupabaseConfig {
  readonly url: string;
  readonly anonKey: string;
}

/**
 * The build-mode trust gate for the WHOLE auth/purchase spine (plan KTD, fail-safe; the
 * ruleSetEndpointFromEnv pattern): both the background (client construction) and the popup/options
 * wiring (UI injection) gate on this one pure function, so an unconfigured build can never have a
 * live half. Absent/blank env → null → no Supabase client, no auth/checkout affordances, message
 * handlers answer their unavailable-style outcomes — NEVER a dev-endpoint fallback
 * (docs/solutions/security-issues/gate-production-trust-by-build-mode.md).
 */
export function extensionSupabaseConfig(
  url: string | undefined,
  anonKey: string | undefined,
): ExtensionSupabaseConfig | null {
  const trimmedUrl = url?.trim() ?? "";
  const trimmedKey = anonKey?.trim() ?? "";
  return trimmedUrl.length > 0 && trimmedKey.length > 0
    ? { url: trimmedUrl, anonKey: trimmedKey }
    : null;
}

/** A cached entitlement older than this makes a content-script nudge reconcile (R4). Distinct
 * from the 30-day fail-safe TTL (ENTITLEMENT_CACHE_TTL_MS): this bound keeps refund revocation
 * within ~24h for an online user who never opens the popup. */
export const NUDGE_STALENESS_MS = 24 * 60 * 60 * 1000; // 24h

/** Minimum spacing between nudge-triggered reconciles — every reconcile is a live RevenueCat
 * query server-side, and service pages fire nudges on every visit. */
export const NUDGE_THROTTLE_MS = 6 * 60 * 60 * 1000; // 6h

/** The persisted pending-OTP record (R1/AE2): reopening the popup mid code-flow rehydrates code
 * entry from it. The purchase-intent continuation flag (AE1) rides the same record so a
 * locked-row-tap → sign-in flow survives popup death. */
export interface PendingOtpRecord {
  readonly email: string;
  readonly requestedAt?: number;
  readonly purchaseIntent?: boolean;
  /** Present for an explicit Still Pro action: a restored
   * code entry keeps that sheet's words. Separate from purchaseIntent, which reopens the legacy
   * paywall. */
  readonly purpose?: "purchase" | "restore" | "link" | "trial";
}

/** What the page says opened the sign-in; absent on the background's own requestCode write. */
export type PendingOtpPurpose = "sync" | "purchase" | "restore" | "link" | "trial";

/** The persisted checkout-pending record (U4/R3), written by the popup controller BEFORE it opens
 * the checkout tab. `startedAt` is optional only on the read side: a garbage timestamp is dropped
 * in parsing and the controller then presents the record as expired-pending (U4's rule). */
export interface CheckoutPendingRecord {
  readonly startedAt?: number;
  readonly tabId?: number;
}

/** Server-issued operation recovery is separate from disposable popup presentation. The account
 * binding prevents a new account from completing the previous account's checkout. */
export interface CheckoutOperationRecord {
  readonly accountId: string;
  readonly operationId: string;
}

/** One persisted slot (chrome.storage-backed in U6, in-memory in tests). `get` returns the RAW
 * stored value: the session parses defensively, so implementations stay dumb JSON get/set and a
 * corrupt write can never throw during boot. */
export interface PersistedSlot<T> {
  get(): Promise<unknown>;
  set(value: T | null): Promise<void>;
}

/** The browser's latest unconsumed paid checkout proof under its account session and sharing origin. */
export interface CheckoutMeasurementRecord {
  readonly operationId: string;
  readonly accountId: string;
  readonly sessionId: string;
  readonly permissionOrigin: string;
}

export interface CheckoutMeasurementStore {
  readonly pending: PersistedSlot<CheckoutMeasurementRecord>;
  wasReported(operationId: string): Promise<boolean>;
  /** Record the start timestamp without retaining the account/session, and clear the proof atomically. */
  consume(operationId: string, startedAt: number): Promise<void>;
}

export interface CheckoutAnalyticsScope {
  readonly accountId: string;
  readonly permissionOrigin: string;
  readonly current: () => Promise<boolean>;
  readonly returned: boolean;
}

export interface ExtensionSessionStores {
  readonly pendingOtp: PersistedSlot<PendingOtpRecord>;
  readonly checkoutPending: PersistedSlot<CheckoutPendingRecord>;
  readonly checkoutOperation?: PersistedSlot<CheckoutOperationRecord>;
  readonly checkoutMeasurement?: CheckoutMeasurementStore;
  /** ms epoch of the last nudge-triggered reconcile — the NUDGE_THROTTLE_MS stamp. */
  readonly nudgeStamp: PersistedSlot<number>;
}

/** The identity seam. It answers one question for the shared-machine rule (AE5): who last synced
 * in this browser? A DIFFERENT answer stops this browser's settings being uploaded into the
 * account now signing in.
 *
 * The record deliberately outlives sign-out and account deletion, and there is no way to erase it,
 * because a shared browser is exactly the case where the protection has to survive the first
 * person leaving: without it, the next person to sign in would carry the previous person's toggles
 * into their account and from there onto all of their devices. What is kept is one opaque account
 * identifier, alongside settings the same browser profile already holds. It is U1's store, used
 * unchanged so the same object feeds SyncService. */
export type ExtensionIdentityStore = LastSyncedIdentityStore;

/** The SyncService slice this orchestrator drives (the apple-session seam pattern): the real
 * service in U6 wiring and in the test harness — "sync started" is then a real writeProfile. */
export type ExtensionSessionSync = Pick<
  SyncService,
  "onSignedIn" | "onEntitlementConfirmed" | "signOut" | "deleteAccount" | "resume" | "getState"
> & Partial<Pick<SyncService, "retryNow">>;

export interface ExtensionSessionDeps {
  readonly auth: AuthPort & CodeAuthPort & Partial<AccountAuthPort & AccountConfirmationPort>;
  readonly backend: BackendPort & WebCheckoutPort & CheckedReconcilePort;
  /** U1's record-level store (identity binding + staleness), not the boolean adapter. */
  readonly records: EntitlementRecordStore;
  readonly sync: ExtensionSessionSync;
  readonly identity: ExtensionIdentityStore;
  readonly stores: ExtensionSessionStores;
  /** Fresh sales allowance, required only when a managed QA checkout is about to open. Restore
   * and completion never consult this policy. Missing/offline policy holds new purchases. */
  readonly canCreateCheckout?: () => Promise<boolean>;
  /** Firefox only: whether a stored checkout may be completed now. Completion sends the checkout's
   * operation id (a transaction reference), which needs Firefox's optional purchase-data
   * permission. Without it the reconcile skips that step and still asks for the account's Still Pro
   * status, which sends no purchase data; the stored operation waits for a later completion.
   * Absent (every other host): always. */
  readonly mayCompleteCheckout?: () => Promise<boolean>;
  /** Analytics proof is optional and has its own queue, separate from purchase recovery. */
  readonly checkoutAnalytics?: {
    permissionOrigin(): Promise<string | null>;
    prepare(scope: CheckoutAnalyticsScope): Promise<(() => Promise<void>) | "retire" | undefined>;
  };
  /** Best-effort chrome.tabs.remove: teardown closes a recorded checkout tab — an open
   * pay.rev.cat tab still carries the previous identity. */
  readonly closeTab: (tabId: number) => Promise<void>;
  /** Best-effort removal of the persisted Supabase session (U6 injects a chrome.storage remove of
   * the auth storage key). This is the offline-proof half of the sign-out guarantee: auth-js only
   * clears the local session AFTER a successful server revoke, so a failed/offline sign-out would
   * otherwise leave the session persisted — the next background resume() would resurrect the user
   * and the next reconcile would re-grant Pro after an explicit sign-out. Optional so tests and any
   * future host can omit it. */
  readonly clearAuthStorage?: () => Promise<void>;
  /** Injected clock (ms epoch); Date.now in real wiring. */
  readonly now?: () => number;
}

/** Extends the U4 reconcile vocabulary (CheckoutReconcileOutcome) with the no-session case the
 * background must answer gracefully. */
export type SessionReconcileOutcome =
  | "entitled"
  | "not-entitled"
  | "unknown"
  | "auth-required"
  | "signed-out";

export type NudgeOutcome = "no-op" | "throttled" | "reconciled";

export type ResumeOutcome = "signed-out" | "resumed-entitled" | "resumed-free";

/**
 * Why the purge of a previous account's state is running. The two callers want all of it but one
 * step, so the reason is passed in rather than guessed at inside the helper.
 *
 * "user-leaving" is a voluntary sign-out or an account deletion: nobody is signed in afterwards,
 * and the persisted Supabase session has to go with them.
 *
 * "identity-switch" is a code verified for a DIFFERENT account than the one this browser last
 * synced for. Everything bound to the previous account still has to go, but the session does not:
 * verifying the code already replaced it with the new person's, under the same storage key.
 */
type PurgeReason = "user-leaving" | "identity-switch";

export type SignOutSessionOutcome = "signed-out";

/** delete-failed keeps the session AND local state intact (server-first, apple-session parity). */
export type DeleteAccountSessionOutcome = "deleted" | "delete-failed";
export type DeleteAccountWithOutcome = AccountDeletionResult | "delete-failed";

/** The popup's mount snapshot (R2): userId and the persisted pending records have no
 * storage-watch mirror, so the popup asks once on mount and then mirrors settings/entitlement
 * through the existing storage watchers. */
export interface ExtensionSessionState {
  readonly userId: string | null;
  readonly entitled: boolean;
  readonly checkoutPending: CheckoutPendingRecord | null;
  readonly pendingOtp: PendingOtpRecord | null;
}

export interface ExtensionSession {
  getState(): Promise<ExtensionSessionState>;
  /** Privileged account display: authenticated identity plus this session's actual sync state. */
  getSyncStatus(): Promise<AccountSyncStatus | null>;
  getVerifiedAccount(): Promise<VerifiedAccount | null>;
  retrySync(): Promise<void>;
  requestCode(email: string): Promise<RequestCodeOutcome>;
  verifyCode(email: string, token: string): Promise<VerifyCodeOutcome>;
  /** Popup-open / poll-window reconcile (R4): definitive-write rule, 401 → auth-required. */
  reconcile(): Promise<SessionReconcileOutcome>;
  /** Reconcile-only alias backing the paywall's Restore button on web hosts (R5): a web
   * "restore" IS a fresh authenticated reconcile — Web Billing has no store-side restore. */
  restore(): Promise<SessionReconcileOutcome>;
  createCheckout(selection?: WebCheckoutSelection): Promise<WebCheckoutOutcome>;
  claimCheckoutCompletion?(operationId: string, startedAt: number, returned: boolean, permissionOrigin: string): Promise<boolean>;
  signOut(): Promise<SignOutSessionOutcome>;
  deleteAccount(): Promise<DeleteAccountSessionOutcome>;
  /** Response-aware sibling; the retained action keeps its historical string contract. */
  deleteAccountWithOutcome(): Promise<DeleteAccountWithOutcome>;
  /** The content-script reconcile nudge (R4/AE3) — the only handler content-script senders may
   * reach (U6 enforces that on the message router). */
  onNudge(): Promise<NudgeOutcome>;
  /** Run on EVERY background start (R2 hard rule): restart sync from the cached record, no
   * network. */
  resume(): Promise<ResumeOutcome>;
  /** AuthPersistence backing (U6): the controller's deliberate-dismiss clears with null; its
   * post-request write mirrors what requestCode already persisted (idempotent). */
  setPendingOtp(
    pending: { readonly email: string; readonly requestedAt: number; readonly purpose?: PendingOtpPurpose } | null,
  ): Promise<void>;
  /** AuthPersistence backing (U6): the AE1 continuation flag, persisted onto the pending-OTP
   * record (or staged in-instance until one exists). */
  setPurchaseIntent(active: boolean): Promise<void>;
  /** UiCheckout.setPending backing (U6): the controller persists the flag BEFORE opening the
   * checkout tab (the popup dies with the focus change) — only the caller can order that, which
   * is why createCheckout here never writes it (the U4/U5 responsibility split). */
  setCheckoutPending(pending: CheckoutPendingRecord | null): Promise<void>;
}

export function createExtensionSession(deps: ExtensionSessionDeps): ExtensionSession {
  const { auth, backend, records, sync, identity, stores, closeTab, clearAuthStorage } = deps;
  const now = deps.now ?? (() => Date.now());

  /** Bumped by every teardown/identity-purge. A reconcile captures it before its network await and
   * skips the entitlement write if it changed during the await — the airtight guard against a torn
   * sign-out (or a concurrent identity switch) letting a stale `entitled: true` land after the purge
   * already wrote `entitled: false`. Independent of any auth-js in-memory-session quirk.
   * The shared teardown-generation kernel owns the counter now. */
  const generations = createTeardownGeneration();
  // A voluntary exit can wait on the network while SyncService still carries its prior userId.
  // Keep that identity out of display reads until the exit settles (failed deletion can resume).
  let accountStatusTeardowns = 0;

  /** Purchase intent set before any pending-OTP record exists (locked-row tap precedes the code
   * request) — staged in-instance and folded into the next persisted record. A worker restart in
   * that gap loses only the auto-open nicety (the user re-taps the row), never state that
   * matters. */
  let stagedIntent = false;

  /** In-instance single-flight for onNudge: a session-restore burst fires several nudges at once,
   * and two truly concurrent calls would both read the throttle stamp before either write lands.
   * The persisted stamp (written BEFORE the network await) covers cross-instance wakes. */
  let nudgeInFlight = false;
  let checkoutInFlight = false;
  // Creation and completion share one mutation queue. An older terminal completion cannot
  // erase an operation persisted by a newer purchase in the same account/session.
  let checkoutLifecycle: Promise<void> = Promise.resolve();
  const serializeCheckout = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = checkoutLifecycle.then(operation, operation);
    checkoutLifecycle = result.then(() => {}, () => {});
    return result;
  };
  let checkoutMeasurements: Promise<void> = Promise.resolve();
  const serializeMeasurement = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = checkoutMeasurements.then(operation, operation);
    checkoutMeasurements = result.then(() => {}, () => {});
    return result;
  };

  const attempt = async (op: () => Promise<void>): Promise<void> => {
    try {
      await op();
    } catch {
      /* best-effort: storage/tab failures must never abort a teardown or a boot */
    }
  };

  const readSlot = async (slot: { get(): Promise<unknown> }): Promise<unknown> => {
    try {
      return await slot.get();
    } catch {
      return null; // an unreadable slot is an absent record, never a boot throw
    }
  };

  const readPendingOtp = async (): Promise<PendingOtpRecord | null> =>
    parsePendingOtp(await readSlot(stores.pendingOtp));
  const readCheckoutPending = async (): Promise<CheckoutPendingRecord | null> =>
    parseCheckoutPending(await readSlot(stores.checkoutPending));
  const readNudgeStamp = async (): Promise<number | null> =>
    parseStamp(await readSlot(stores.nudgeStamp));

  const persistPendingOtp = async (
    email: string,
    requestedAt: number,
    purpose?: PendingOtpPurpose,
  ): Promise<void> => {
    // The intent flag rides the record: staged in-instance, or already persisted for this email
    // (a resend must not drop the continuation). So does a Still Pro purpose: the page states it
    // on its own write; the background's requestCode write (no purpose) keeps the one there.
    const existing = await readPendingOtp();
    const sameEmail = existing?.email === email;
    const intent = stagedIntent || (sameEmail && existing.purchaseIntent === true);
    const kept = purpose === undefined ? (sameEmail ? existing.purpose : undefined) : purpose;
    await attempt(() =>
      stores.pendingOtp.set({
        email,
        requestedAt,
        ...(intent ? { purchaseIntent: true } : {}),
        ...(kept === "purchase" || kept === "restore" || kept === "link" || (PAID_TIER_ENABLED && kept === "trial") ? { purpose: kept } : {}),
      }),
    );
  };

  /**
   * Everything bound to the previous account on this browser (R8) — shared by the voluntary
   * teardown (signOut/deleteAccount: the parity pin) and the verifyCode identity switch (AE5).
   * The entitlement write is an explicit `entitled: false`, never a key removal (subscribers only
   * fire on a value, so content scripts re-lock immediately); every step is individually guarded
   * so one storage failure cannot strand the rest of the purge.
   *
   * Every step below is safe on both routes except the last, which is why the caller says which
   * route this is. See PurgeReason.
   */
  const clearUserScopedState = async (reason: PurgeReason): Promise<void> => {
    generations.bump(); // invalidate any reconcile write in flight across its network await (F2)
    await attempt(() => records.setRecord({ entitled: false, updatedAt: now() }));
    const pending = await readCheckoutPending();
    if (pending?.tabId !== undefined) {
      const tabId = pending.tabId;
      await attempt(() => closeTab(tabId)); // the open checkout tab carries the old identity
    }
    await attempt(() => stores.checkoutPending.set(null));
    if (stores.checkoutOperation) await attempt(() => stores.checkoutOperation!.set(null));
    if (stores.checkoutMeasurement) await attempt(() => stores.checkoutMeasurement!.pending.set(null));
    stagedIntent = false;
    await attempt(() => stores.pendingOtp.set(null));
    await attempt(() => stores.nudgeStamp.set(null)); // the old user's throttle must not mute the next
    // The last-synced identity stays. It is what tells the NEXT person to sign in on this browser
    // that the settings sitting here are not theirs, and forgetting it at sign-out would mean the
    // shared-machine rule only ever applied between a sign-in and the next sign-out.
    // Drop the persisted Supabase session too, but ONLY when the user is leaving (offline-proof
    // sign-out, F1) — without this a failed remote revoke leaves the session on disk and the next
    // wake resurrects the signed-out user. On an identity switch there is no old session left to
    // drop: verifying the code stored the new person's under the same key before this ran, so
    // removing it here would delete the session that sign-in just created. It would not even wait
    // for the next start to bite, because the auth client keeps no session in memory and re-reads
    // storage on every call, so the second person to sign in on a shared browser would be signed
    // out again before their first setting could travel.
    if (reason === "user-leaving" && clearAuthStorage) await attempt(clearAuthStorage);
  };

  /**
   * The one authenticated reconcile spine (R4/R7): status-aware invoke, tri-state read, then the
   * definitive-write rule — the record `{entitled, userId, updatedAt: now}` is written on ANY
   * definitive answer (explicit false included; `updatedAt` restamped so an always-online user's
   * TTL never silently expires) and NEVER on unknown (AE6). 401 → auth-required with cache and
   * pending untouched — re-sign-in is the remedy, teardown never is. A definitive answer also
   * settles the sync write-through from it (SyncService.resume: no second network call); the full
   * mirror-down/seed flow stays a sign-in concern (onSignedIn, R9).
   */
  const runReconcile = async (): Promise<SessionReconcileOutcome> => {
    try {
      const userId = await auth.currentUserId();
      if (userId === null) return "signed-out";
      const generationAtStart = generations.capture();
      let managedCurrent = async () => true;
      if (backend.managedCheckout) {
        if (!stores.checkoutOperation || !backend.completeWebCheckout || !auth.currentSettingsSession) return "unknown";
        const session = await auth.currentSettingsSession();
        if (!session || session.userId !== userId || !generations.isCurrent(generationAtStart)) return "unknown";
        const current = async () => {
          const latest = await auth.currentSettingsSession!();
          return accountStatusTeardowns === 0 && generations.isCurrent(generationAtStart) &&
            latest?.userId === session.userId && latest.sessionId === session.sessionId;
        };
        managedCurrent = current;
        const recovery = await serializeCheckout(async () => {
          if (!await current()) return "unknown" as const;
          const operation = parseCheckoutOperation(await stores.checkoutOperation!.get());
          if (!await current()) return "unknown" as const;
          if (operation?.accountId === userId && (!deps.mayCompleteCheckout || await deps.mayCompleteCheckout().catch(() => false))) {
            if (!await current()) return "unknown" as const;
            const completion = await backend.completeWebCheckout!(operation.operationId);
            if (!await current()) return "unknown" as const;
            if (completion.kind === "auth-required") return "auth-required" as const;
            if (completion.kind !== "observed" || completion.operationId !== operation.operationId) return "unknown" as const;
            const measurement = stores.checkoutMeasurement;
            const analytics = deps.checkoutAnalytics;
            if (completion.terminal && completion.accessObserved && measurement && analytics) {
              // The exact managed operation reached this paid terminal state. An ordinary
              // entitlement answer supplies no proof. Start the consent read at observation time,
              // and let the optional analytics write finish off the purchase recovery path.
              const origin = analytics.permissionOrigin().catch(() => null);
              void serializeMeasurement(() => attempt(async () => {
                const permissionOrigin = await origin;
                if (!permissionOrigin || await measurement.wasReported(operation.operationId) || !await current()) return;
                await measurement.pending.set({
                  operationId: operation.operationId, accountId: userId, sessionId: session.sessionId, permissionOrigin,
                });
                if (!await current()) await measurement.pending.set(null);
              }));
            }
            if (completion.terminal) await stores.checkoutOperation!.set(null);
            if (!await current()) return "unknown" as const;
          }
          return null;
        });
        if (recovery !== null) return recovery;
      }
      const call = await backend.reconcileEntitlementChecked();
      if (!await managedCurrent()) return "unknown";
      if (call === "auth-required") return "auth-required";
      if (call === "unavailable") return "unknown";
      const read = await backend.readEntitlement();
      if (read === "unknown") return "unknown";
      const entitled = read === "entitled";
      // F2 guard: a teardown or identity switch that ran during the network await already wrote
      // `entitled: false` and purged this user; writing the reconciled record now would resurrect a
      // stale grant for a signed-out or replaced identity. Bail before the write when the generation
      // moved or the current identity no longer matches the one we reconciled.
      if (!generations.isCurrent(generationAtStart)) return "signed-out";
      if ((await auth.currentUserId()) !== userId) return "signed-out";
      if (!await managedCurrent()) return "unknown";
      await records.setRecord({ entitled, userId, updatedAt: now() });
      // A confirmed purchase ends the checkout-pending lifecycle background-side too — the popup
      // may never reopen (AE3); the plan's sequence is "write cache, clear pending". The tab is
      // NOT closed here: it is showing the purchase-complete page.
      if (entitled) await attempt(() => stores.checkoutPending.set(null));
      // Settle the sync lifecycle from this same reconcile, with no second RevenueCat query. This is
      // now almost always a cheap write-through re-arm, because sign-in already started the sync;
      // the initial cloud mirror it can still run is the safety net for a session that reached
      // this point without one.
      await sync.onEntitlementConfirmed(userId, entitled);
      return entitled ? "entitled" : "not-entitled";
    } catch {
      return "unknown"; // a torn reconcile reads as couldn't-check — never a throw across the boundary
    }
  };

  const deleteAccountWithOutcome = async (): Promise<DeleteAccountWithOutcome> => {
    accountStatusTeardowns += 1;
    const generation = generations.capture();
    try {
      let result: AccountDeletionResult | void;
      try {
        const deletingUserId = await auth.currentUserId();
        if (!deletingUserId || !generations.isCurrent(generation)) return "delete-failed";
        result = await sync.deleteAccount();
        // A cold session may not yet have a remembered identity, so an intervening sign-in can
        // replace it without an identity-purge generation. Check the actual account as well.
        const currentUserId = await auth.currentUserId();
        if (currentUserId !== null && currentUserId !== deletingUserId) return "delete-failed";
      } catch {
        return "delete-failed";
      }
      // The old account may be gone, but a replacement session must keep its own local state.
      if (!generations.isCurrent(generation)) return "delete-failed";
      await clearUserScopedState("user-leaving");
      // Legacy hosts resolve void on successful deletion, with no provider-erasure report.
      return result ?? readAccountDeletionResult({ deleted: true })!;
    } finally {
      accountStatusTeardowns -= 1;
    }
  };

  return {
    async getVerifiedAccount(): Promise<VerifiedAccount | null> {
      if (accountStatusTeardowns > 0) return null;
      if (!auth.currentVerifiedAccount) throw new Error("Account confirmation unavailable");
      const generation = generations.capture();
      const account = await auth.currentVerifiedAccount();
      if (accountStatusTeardowns > 0 || !generations.isCurrent(generation)) return null;
      return account;
    },
    async getSyncStatus(): Promise<AccountSyncStatus | null> {
      if (accountStatusTeardowns > 0) return null;
      const generation = generations.capture();
      const account = auth.currentAccount
        ? await auth.currentAccount()
        : { id: await auth.currentUserId(), email: null };
      const state = sync.getState();
      if (accountStatusTeardowns > 0 || !generations.isCurrent(generation) || !account?.id) return null;
      if (state.userId !== account.id) throw new Error("Account sync status is not ready");
      return {
        accountId: account.id,
        email: account.email,
        lastSyncedAt: state.lastSyncedAt ?? null,
        pendingUpload: state.pendingUpload ?? false,
        cloudReachable: state.cloudReachable,
        updatedAt: now(),
      };
    },

    async retrySync(): Promise<void> {
      if (accountStatusTeardowns > 0) return;
      await sync.retryNow?.();
    },

    async getState(): Promise<ExtensionSessionState> {
      try {
        const userId = await auth.currentUserId();
        // Session-bound when signed in (R8: a mismatch is "no cache"); the unfiltered read when
        // signed out matches what the content scripts' boolean adapter shows — an involuntary
        // session death leaves the cache riding out its TTL (AE6).
        const record = await records.getRecord(userId ?? undefined);
        return {
          userId,
          entitled: record?.entitled === true,
          checkoutPending: await readCheckoutPending(),
          pendingOtp: await readPendingOtp(),
        };
      } catch {
        return { userId: null, entitled: false, checkoutPending: null, pendingOtp: null };
      }
    },

    async requestCode(email: string): Promise<RequestCodeOutcome> {
      const outcome = await auth.requestCode(email);
      // Persist background-side (R2): the popup dies the moment the user switches to their mail
      // app; reopening rehydrates code entry from this record (AE2).
      if (outcome.kind === "sent") await persistPendingOtp(email, now());
      return outcome;
    },

    async verifyCode(email: string, token: string): Promise<VerifyCodeOutcome> {
      // Authentication can replace the account before identity cleanup reaches its first
      // await. Hold managed checkout for the whole transition, including failure cleanup.
      const holdCheckout = backend.managedCheckout === true;
      if (holdCheckout) accountStatusTeardowns += 1;
      try {
        const outcome = await auth.verifyCode(email, token);
        // A wrong/failed code leaves the persisted OTP record in place — retry and popup-death
        // rehydration both need it (AE2).
        if (outcome.kind !== "verified") return outcome;
        const userId = outcome.userId;
        try {
          // Identity-switch check FIRST (AE5): purge the previous account's grant and pending state
          // before anything of the new user's lands. "Previous" is the last-synced identity when one
          // exists, else the identity bound into the stored record — an absent identity alone never
          // triggers the purge, so a free (never-synced) user re-signing in after an involuntary 401
          // keeps their own pending purchase (U4's one-continuous-flow rule).
          const lastSynced = await identity.get();
          const record = await records.getRecord();
          const previous = lastSynced ?? record?.userId ?? null;
          if (previous !== null && previous !== userId) await clearUserScopedState("identity-switch");
          // The code is consumed: the persisted OTP record (and the intent riding it — the popup
          // continues the purchase from its own in-memory flag now) is done.
          stagedIntent = false;
          await attempt(() => stores.pendingOtp.set(null));
          // The full sign-in flow: the settings mirror and the entitlement reconcile, started
          // together. Having an account is the whole sync gate now, so the mirror no longer waits
          // on, or depends on, the entitlement answer (SyncService.onSignedIn).
          const generationAtStart = generations.capture();
          await sync.onSignedIn(userId);
          // Write the record from that sign-in's own reconcile — one RevenueCat query, not two.
          // `confirmed` means the reconcile+read round-trip settled the answer (explicit false
          // included); unconfirmed/provisional means unknown — no write, the cache rides its TTL
          // (AE6). The F2 guard also applies: a sign-out racing this sign-in must not have its
          // `entitled: false` purge overwritten.
          const state = sync.getState();
          if (
            state.confirmed &&
            generations.isCurrent(generationAtStart) &&
            (await auth.currentUserId()) === userId
          ) {
            await records.setRecord({ entitled: state.entitled, userId, updatedAt: now() });
          }
        } catch {
          // The session exists even when a sign-in side effect failed; the record write was skipped
          // and the next reconcile (popup open / nudge) self-heals. Never throw at the popup.
        }
        return outcome;
      } finally {
        if (holdCheckout) accountStatusTeardowns -= 1;
      }
    },

    reconcile: runReconcile,

    restore: runReconcile,

    async claimCheckoutCompletion(operationId, startedAt, returned, permissionOrigin) {
      const measurement = stores.checkoutMeasurement;
      const analytics = deps.checkoutAnalytics;
      if (!measurement || !analytics || !isAccessUUID(operationId) || !isAccessUUID(permissionOrigin) || !Number.isFinite(startedAt) ||
          startedAt <= 0 || !auth.currentSettingsSession) return false;
      const generation = generations.capture();
      try {
        const session = await auth.currentSettingsSession();
        if (!session) return false;
        const current = async () => {
          const latest = await auth.currentSettingsSession!();
          return accountStatusTeardowns === 0 && generations.isCurrent(generation) &&
            latest?.userId === session.userId && latest.sessionId === session.sessionId;
        };
        const matchingProof = async () => {
          const record = readCheckoutMeasurement(await measurement.pending.get());
          return record?.operationId === operationId && record.accountId === session.userId &&
            record.sessionId === session.sessionId ? record : null;
        };
        await checkoutMeasurements;
        const proof = await matchingProof();
        if (proof?.permissionOrigin !== permissionOrigin) return false;
        // Analytics startup must not hold the queue used by functional purchase work.
        const report = await analytics.prepare({
          accountId: session.userId, permissionOrigin: proof.permissionOrigin, returned, current,
        });
        if (!report) return false;
        const claimed = await serializeMeasurement(async () => {
          if ((await matchingProof())?.permissionOrigin !== proof.permissionOrigin ||
              await measurement.wasReported(operationId) || !await current()) return false;
          if (report === "retire") {
            await measurement.pending.set(null);
            return false;
          }
          await measurement.consume(operationId, startedAt);
          return true;
        });
        if (!claimed || report === "retire" || !await current()) return false;
        await attempt(report);
        return true;
      } catch { return false; }
    },

    async createCheckout(): Promise<WebCheckoutOutcome> {
      // No new formal parameters in the shipped paid-off session (KTD17).
      // eslint-disable-next-line prefer-rest-params -- a rest parameter changes paid-off bundles.
      const selection: WebCheckoutSelection | undefined = PAID_TIER_ENABLED ? arguments[0] : undefined;
      if (PAID_TIER_ENABLED && selection && !backend.managedCheckout) return { kind: "unavailable" };
      if (backend.managedCheckout) {
        if (checkoutInFlight || accountStatusTeardowns > 0 || !stores.checkoutOperation || !auth.currentSettingsSession) return { kind: "unavailable" };
        const operationStore = stores.checkoutOperation;
        checkoutInFlight = true;
        const generation = generations.capture();
        try {
          const session = await auth.currentSettingsSession();
          if (!session || !isAccessUUID(session.userId) || !generations.isCurrent(generation)) return { kind: "auth-required" };
          const current = async () => {
            const latest = await auth.currentSettingsSession!();
            return accountStatusTeardowns === 0 && generations.isCurrent(generation) &&
              latest?.userId === session.userId && latest.sessionId === session.sessionId;
          };
          const outcome = await serializeCheckout(async (): Promise<WebCheckoutOutcome> => {
            if (!await current()) return { kind: "unavailable" };
            const previous = parseCheckoutOperation(await operationStore.get());
            if (!await current()) return { kind: "unavailable" };
            if (!deps.canCreateCheckout || !await deps.canCreateCheckout() || !await current()) return { kind: "unavailable" };
            const outcome = PAID_TIER_ENABLED && selection
              ? await backend.createWebCheckout(previous?.accountId === session.userId ? previous.operationId : undefined, selection)
              : await backend.createWebCheckout(previous?.accountId === session.userId ? previous.operationId : undefined);
            if (!await current()) return { kind: "unavailable" };
            if ("operationId" in outcome && isAccessUUID(outcome.operationId)) {
              // A failed write prevents opening a payment tab. A subsequent create resumes the
              // server-held operation; it must never synthesize a replacement client ID.
              await operationStore.set({ accountId: session.userId, operationId: outcome.operationId });
              if (!await current()) return { kind: "unavailable" };
            } else if (outcome.kind === "checkout-url") return { kind: "unavailable" };
            return await current() ? outcome : { kind: "unavailable" };
          });
          // Reconcile after releasing the checkout queue; nesting it would deadlock.
          if (outcome.kind === "already-entitled") await runReconcile();
          return await current() ? outcome : { kind: "unavailable" };
        } catch { return { kind: "unavailable" }; }
        finally { checkoutInFlight = false; }
      }
      const outcome = await backend.createWebCheckout();
      // 409 is the cross-device restore SUCCESS path (R5/AE4): confirm via reconcile so the cache
      // write lands BEFORE this outcome returns — the popup's payoff renders only after the
      // entitlement write (R6 ordering). The checkout-pending flag is deliberately NOT written on
      // the checkout-url branch: the controller persists it before opening the tab (see
      // setCheckoutPending), because the popup dies on the tab's focus change and only the caller
      // can order write-then-open.
      if (outcome.kind === "already-entitled") await runReconcile();
      return outcome;
    },

    // ── Voluntary teardown (R8) — both exits share clearUserScopedState (the parity pin). An
    // involuntary 401 NEVER routes here: auth-required leaves cache + pending to their fate.

    async signOut(): Promise<SignOutSessionOutcome> {
      accountStatusTeardowns += 1;
      // The Supabase sign-out is best-effort for a voluntary exit (apple-session parity: a
      // rejected remote call must not strand the local purge — the UI lands signed out + locked).
      try {
        try {
          await sync.signOut();
        } catch {
          /* proceed with the local purge regardless */
        }
        await clearUserScopedState("user-leaving");
        return "signed-out";
      } finally {
        accountStatusTeardowns -= 1;
      }
    },

    async deleteAccount(): Promise<DeleteAccountSessionOutcome> {
      return await deleteAccountWithOutcome() === "delete-failed" ? "delete-failed" : "deleted";
    },

    deleteAccountWithOutcome,

    async onNudge(): Promise<NudgeOutcome> {
      if (nudgeInFlight) return "throttled"; // in-instance single-flight: burst → ONE reconcile
      nudgeInFlight = true;
      try {
        const userId = await auth.currentUserId();
        if (userId === null) return "no-op"; // low-privilege caller, no session — nothing to do
        // Acts only when checkout is pending OR the cache is stale/absent (R4) — an entitled
        // user's fresh cache means service pages nudge for free.
        const pending = await readCheckoutPending();
        let triggered = pending !== null;
        if (!triggered) {
          const record = await records.getRecord(userId);
          triggered = record === null || now() - record.updatedAt >= NUDGE_STALENESS_MS;
        }
        if (!triggered) return "no-op";
        const stamp = await readNudgeStamp();
        if (stamp !== null && now() - stamp < NUDGE_THROTTLE_MS) return "throttled";
        // Stamp BEFORE awaiting the network call: another worker instance waking mid-flight reads
        // it and skips — the cross-instance half of the single-flight rule.
        await stores.nudgeStamp.set(now());
        const outcome = await runReconcile();
        // Roll the stamp back on a non-definitive answer (offline/5xx → unknown, or auth-required):
        // a failed nudge must not mute nudge-reconciles for 6h, or a refund/purchase could sit
        // unseen far past the ~24h staleness bound (F4). Restore the prior stamp (null if none).
        if (outcome === "unknown" || outcome === "auth-required") {
          await attempt(() => stores.nudgeStamp.set(stamp));
        }
        return "reconciled";
      } catch {
        return "no-op"; // a torn nudge is a skipped nudge — never a throw at a content script
      } finally {
        nudgeInFlight = false;
      }
    },

    async resume(): Promise<ResumeOutcome> {
      // Runs on EVERY background start (R2 hard rule): with a persisted session, restart the sync
      // write-through from the CACHED record — no network reconcile. A worker that wakes on a
      // settings edit must not drop paid sync (the write-through subscription died with the old
      // worker) and must not burn a live RC query per wake; live reconcile stays on the R4
      // triggers (popup open, qualifying nudge).
      try {
        const userId = await auth.currentUserId();
        if (userId === null) return "signed-out";
        const record = await records.getRecord(userId); // identity-bound: a mismatch is "no cache" (R8)
        const entitled = record?.entitled === true;
        // Awaited so the start-up settings read has landed before this answers: a browser that was
        // closed while another device changed something learns about it here, not on its next edit.
        await sync.resume(userId, entitled);
        return entitled ? "resumed-entitled" : "resumed-free";
      } catch {
        return "signed-out"; // a torn boot must never throw; the next reconcile self-heals
      }
    },

    async setPendingOtp(pending): Promise<void> {
      if (pending === null) {
        await attempt(() => stores.pendingOtp.set(null));
        return;
      }
      await persistPendingOtp(pending.email, pending.requestedAt, pending.purpose);
    },

    async setPurchaseIntent(active): Promise<void> {
      stagedIntent = active;
      const existing = await readPendingOtp();
      if (existing === null) return; // stays staged until a record exists to ride
      const base = stripIntent(existing);
      await attempt(() => stores.pendingOtp.set(active ? { ...base, purchaseIntent: true } : base));
    },

    async setCheckoutPending(pending): Promise<void> {
      await attempt(() => stores.checkoutPending.set(pending));
    },
  };
}

// ── Defensive parsing ──────────────────────────────────────────────────────────────────────────
// Garbage tolerance for every persisted record (the chrome-adapter garbage-timestamp rule): a
// corrupt slot reads as absent — boot never throws, and a pending state can never wedge into
// NaN-comparison limbo.

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePendingOtp(value: unknown): PendingOtpRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.email !== "string" || v.email.length === 0) return null;
  return {
    email: v.email,
    // A garbage requestedAt is dropped, not fatal: the email still rehydrates code entry; only
    // the resend-cooldown restoration is lost.
    ...(isFiniteNumber(v.requestedAt) ? { requestedAt: v.requestedAt } : {}),
    ...(v.purchaseIntent === true ? { purchaseIntent: true } : {}),
    ...(v.purpose === "purchase" || v.purpose === "restore" || v.purpose === "link" || (PAID_TIER_ENABLED && v.purpose === "trial")
      ? { purpose: v.purpose }
      : {}),
  };
}

/** A recognizable record with a garbage startedAt keeps flowing with the field dropped: the
 * controller presents it as expired-pending with the start-over escape (U4's rule) — silently
 * reading it as absent would strand the flag forever. Non-objects read as absent. */
function parseCheckoutPending(value: unknown): CheckoutPendingRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  return {
    ...(isFiniteNumber(v.startedAt) ? { startedAt: v.startedAt } : {}),
    ...(isFiniteNumber(v.tabId) ? { tabId: v.tabId } : {}),
  };
}

function parseStamp(value: unknown): number | null {
  return isFiniteNumber(value) ? value : null;
}

function readCheckoutMeasurement(value: unknown): CheckoutMeasurementRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!isAccessUUID(record.operationId) || !isAccessUUID(record.accountId) ||
      typeof record.sessionId !== "string" || !isAccessUUID(record.permissionOrigin)) return null;
  return {
    operationId: record.operationId, accountId: record.accountId, sessionId: record.sessionId,
    permissionOrigin: record.permissionOrigin,
  };
}

function parseCheckoutOperation(value: unknown): CheckoutOperationRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 2 && isAccessUUID(row.accountId) && isAccessUUID(row.operationId)
    ? { accountId: row.accountId, operationId: row.operationId } : null;
}

/** The record without its purchase intent; the sign-in purpose stays (ISS-0123). */
function stripIntent(record: PendingOtpRecord): PendingOtpRecord {
  return {
    email: record.email,
    ...(record.requestedAt === undefined ? {} : { requestedAt: record.requestedAt }),
    ...(record.purpose === undefined ? {} : { purpose: record.purpose }),
  };
}
