import type { UiController } from "../ui/controller.svelte.js";
import type { AppleCredential, PurchaseResult, ReceiptStatusValue, NativeApplePurchaseEvidence } from "../native/bridge.js";
import { parseNativeAppleAccessCommit, type NativeAppleAccessCommit } from "../native/bridge.js";
import { ACCOUNT_TERMS_ENABLED, isPaidAccountAccess, isPaidAppleLocalAccess, validPaidWindow, isAccessUUID, isSafeAccessInteger, verifyAccessProof,
  type AccessTrust, type VerifiedAccessProof } from "../entitlement/access-proof.js";
import type { AccountSyncStatus } from "./account-status.js";
import type { AccountDeletionResult } from "./account-deletion.js";
import type { SyncService, SyncState } from "./service.js";
import { createTeardownGeneration } from "./teardown-generation.js";

// The Apple session orchestrator — the auth/purchase/entitlement spine of the WKWebView app,
// extracted from the app-webview entrypoint so every branch is unit-testable. The entrypoint stays
// thin wiring: build the deps, forward DOM/App events here.
//
// Purchase-first (plan 2026-07-15-001, Guideline 5.1.1(v)): purchase and restore work with NO
// session — the device's StoreKit receipt is a first-class entitlement authority alongside the
// server (ADR 0003). Sign-in is optional and attaches the receipt to the account for cross-surface
// Pro and settings sync.
//
// Money-flow invariants owned by this module:
//   • Double-charge guard (signed-in): before purchasing, re-enter the session (fresh online
//     reconcile); if the account is already entitled (e.g. bought on the web), never charge again.
//     Signed-out, the native layer's receipt pre-flight (R14) is the equivalent guard.
//   • Purchase success resolves to the SUCCESS SCREEN (R3): signed-out it pitches the optional
//     account; signed-in it confirms sync. The quieter 2.5s payoff remains for non-purchase
//     entitlement transitions (web-bought account signs in here, checkout unlocks on web hosts).
//   • Offline guard: a signed-in user whose entitlement can't be checked online must NOT reach the
//     native purchase — surface a calm retry message instead. (Signed-out purchase needs no server;
//     StoreKit itself fails offline with its own UI.)
//   • Receipt feed (R17): the controller's receiptEntitled is fed from the bridge's receipt reads
//     at boot, after purchase/restore, and on every foreground return (R18 — a signed-out
//     Ask-to-Buy approval resolves through this path).
//   • Attach evaluation (R7): at every session establishment and foreground re-entry — server says
//     not-entitled AND receipt says entitled → attachPurchases → reconcile again (idempotent).
//     Aborted when a teardown intervenes (AE13): the native identity guard is authoritative; the
//     generation snapshot here is defense in depth.
//   • Entitlement mirror: only server-confirmed sync states (state.confirmed) are PROPOSED into the
//     App Group (server lane; the native StampPolicy is the enforcement home, R13). A false
//     proposal is skipped when the last receipt read said entitled — a doomed write the policy
//     would block anyway.
//   • Teardown parity: sign-out and account deletion both reset the native RevenueCat identity,
//     best-effort, without ever stranding a live Supabase session. Receipt-derived Pro SURVIVES
//     teardown (R6): resetToSignedOut clears only the server lane in the controller, and the
//     native policy keeps the receipt-source stamp.
//   • Nothing a user waits for waits on the purchase SDK: entering a session starts the RevenueCat
//     re-key and the settings mirror together rather than one after the other, so signing in to
//     sync settings cannot be delayed, or lost, by a purchase service that is slow or down.

/** The slice of NativeBridge this orchestrator drives — a seam so tests inject a fake. */
export interface AppleSessionBridge {
  readonly available: boolean;
  signInWithApple(): Promise<AppleCredential>;
  configurePurchases(appUserID: string): Promise<void>;
  purchaseStillPro(): Promise<PurchaseResult>;
  restore(): Promise<boolean>;
  receiptStatus(): Promise<ReceiptStatusValue>;
  attachPurchases(): Promise<boolean>;
  applePurchaseEvidence?(): Promise<NativeApplePurchaseEvidence | null>;
  price(): Promise<string | null>;
  signOut(): Promise<void>;
  setEntitlement(entitled: boolean): Promise<void>;
  setAccountSyncStatus?(status: AccountSyncStatus | null): Promise<void>;
}

export interface AppleSessionDeps {
  readonly controller: UiController;
  readonly sync: Pick<SyncService, "onSignedIn" | "signOut" | "deleteAccount"> &
    Partial<Pick<SyncService, "retryNow">>;
  readonly bridge: AppleSessionBridge;
  /** Only modern V3 composition opts in. The shipped 2.x identity/Restore flow stays legacy. */
  readonly purchaseLinkMode?: "legacy" | "explicit";
  readonly purchaseLink?: ApplePurchaseLinkAuthority;
  /** Modern account authority, started after native account-lineage publication. It never
   * participates in free sync completion or automatically associates a local purchase. */
  readonly refreshAccountAccess?: () => Promise<unknown>;
  readonly onNativeAccountStatusPublished?: () => void;
  /** Exchange the native Apple credential for a Supabase session (signInWithIdToken); returns the
   * Supabase user id, or the error message to surface. */
  readonly exchangeAppleCredential: (
    cred: AppleCredential,
  ) => Promise<{ userId: string } | { error: string }>;
  /** Called whenever a session is entered (sign-in or a resumed account), for analytics. */
  readonly onAccountEntered?: (userId: string) => void;
  /** Called when there is known to be no account: a launch with no session, or the session ending
   * (signed out, deleted or expired, here or elsewhere). Analytics lets go of any earlier account. */
  readonly onAccountAbsent?: () => void;
}

export interface ApplePurchaseLinkIntent {
  readonly intendedAccountId: string;
  readonly expectedOwnershipRevision: number;
  readonly operationId: string;
}

export interface ApplePurchaseLinkCommit {
  readonly accountId: string;
  readonly accountRevision: number;
  readonly localProof: VerifiedAccessProof;
  readonly accountProof: VerifiedAccessProof;
  readonly issuerTime: number;
  readonly ownershipRevision: number;
  readonly nativeBinding: string;
}

/** Existing authenticated server ownership writer and scoped proof cache, supplied by the host.
 * This is first association only: an owned-elsewhere answer never rekeys RevenueCat or transfers. */
export interface ApplePurchaseLinkAuthority {
  readonly trust: AccessTrust;
  readVerifiedAccount(): Promise<{ readonly id: string; readonly emailConfirmed: boolean } | null>;
  fulfill(request: ApplePurchaseLinkIntent & { readonly access_schema?: 2; readonly evidence: NativeApplePurchaseEvidence }): Promise<unknown>;
  /** Must acknowledge the existing scoped native cache commit with the current account fence. */
  commit(proofs: ApplePurchaseLinkCommit): Promise<NativeAppleAccessCommit>;
}

export type ApplePurchaseLinkResult =
  | { readonly status: "linked" | "already_linked"; readonly ownershipRevision: number }
  | { readonly status: "owned_elsewhere" | "stale" | "unavailable" };

export interface AppleSession {
  /** Wire as the SyncService onState callback: projects sync state into the controller and
   * proposes server-confirmed entitlement into the App Group for the Safari extension. */
  onSyncState(state: SyncState): void;
  /** Establish a session: the RevenueCat re-key to the UUID and the SyncService mirror start
   * together, then the attach evaluation (R7) and the paywall price, with the entitlement-pending
   * state shown while the mirror is in flight. */
  enterSession(userId: string, email?: string | null): Promise<void>;
  resumeAccount(read: () => Promise<{ id: string; email: string | null } | null>): Promise<void>;
  /** Refresh the controller's receipt-entitlement input from the bridge (R17/R18). Boot wiring,
   * post-purchase/restore, and foreground returns call this; safe on hosts with no native port. */
  refreshReceipt(): Promise<ReceiptStatusValue>;
  onSignInWithApple(): Promise<void>;
  /** Email-code sign-in entry (the one live auth path since 2026-07-06): the host's
   * UiAuth.verifyCode closure calls this AFTER the code was exchanged for a Supabase session, and
   * AWAITS it — so the controller's post-verified continuations land on a configured RevenueCat
   * with entitlement + price settled. Side-effect failures are swallowed (extension-session
   * parity: the session exists; onGet / visibility-change re-entry self-heal) — never throw at
   * the sheet. */
  onCodeVerified(userId: string, email?: string | null): Promise<void>;
  onGet(): Promise<void>;
  onRestore(): Promise<void>;
  /** Deliberate, confirmed first association; ordinary auth/foreground never invokes it. */
  linkPurchase(intent: ApplePurchaseLinkIntent): Promise<ApplePurchaseLinkResult>;
  /** Foreground return: refresh the receipt (R18 — resolves a signed-out Ask-to-Buy approval into
   * the success screen) and re-reconcile a signed-in pending purchase. */
  onVisibilityChange(visibility: DocumentVisibilityState): void;
  signOutEverywhere(): Promise<void>;
  deleteAccountEverywhere(): Promise<AccountDeletionResult | void>;
}

export function createAppleSession(deps: AppleSessionDeps): AppleSession {
  const { controller, sync, bridge } = deps;
  const explicitLink = deps.purchaseLinkMode === "explicit";
  // A reconcile begun before voluntary teardown may finish after SyncService has emitted its
  // definitive signed-out state. Keep that stale confirmed callback from re-stamping Pro into the
  // App Group — and keep an in-flight attach evaluation from firing after sign-out (AE13); the
  // next enterSession adopts the new generation normally.
  // The shared teardown-generation kernel owns the counter; the session-identity gates below stay here.
  const generations = createTeardownGeneration();
  const createdGeneration = generations.capture();
  let activeSessionGeneration = 0;
  let activeSessionUserId: string | null = null;
  // The last receipt verdict this session observed — the mirror-skip input (a doomed server-lane
  // false is not proposed when the device provably owns Pro).
  let lastReceiptStatus: ReceiptStatusValue = "noSignal";

  const notifyAbsent = (): void => {
    try {
      deps.onAccountAbsent?.();
    } catch {
      /* analytics never affects the session */
    }
  };

  let accountAccessTicket = 0;
  let statusWrite: Promise<void> = Promise.resolve();
  const publishStatus = (status: AccountSyncStatus | null): Promise<boolean> => {
    const generation = generations.capture();
    let published = false;
    statusWrite = statusWrite.catch(() => {}).then(async () => {
      if (!generations.isCurrent(generation)) return;
      if ((status?.accountId ?? null) !== activeSessionUserId) return;
      if (bridge.available && bridge.setAccountSyncStatus) {
        await bridge.setAccountSyncStatus(status);
        if (generations.isCurrent(generation) && (status?.accountId ?? null) === activeSessionUserId) {
          published = true;
          deps.onNativeAccountStatusPublished?.();
        }
      }
    }).catch(() => { /* The next state change retries this local display mirror. */ });
    return statusWrite.then(() => published);
  };

  const refreshAccountAccess = (): void => {
    if (!explicitLink || !deps.refreshAccountAccess || !bridge.available || !activeSessionUserId) return;
    const ticket = ++accountAccessTicket;
    const generation = generations.capture();
    const userId = activeSessionUserId;
    const current = () => ticket === accountAccessTicket && generations.isCurrent(generation) &&
      activeSessionUserId === userId;
    // Queue the identity first. A stalled or rejected native write holds purchase verification
    // independently; settings start immediately and never await this background job.
    void publishStatus({accountId: userId, email: controller.accountEmail,
      lastSyncedAt: controller.lastSyncedAt, pendingUpload: controller.pendingUpload,
      cloudReachable: controller.cloudReachable, updatedAt: Date.now()}).then(async published => {
      if (published && current()) await deps.refreshAccountAccess!();
    }).catch(() => { /* Keep accepted rights; the next foreground or Restore can verify again. */ });
  };

  const refreshReceipt = async (): Promise<ReceiptStatusValue> => {
    if (!bridge.available) return "noSignal";
    try {
      const status = await bridge.receiptStatus();
      lastReceiptStatus = status;
      if (status === "entitled") {
        if (controller.purchaseFlow === "pending") {
          // A pending (Ask-to-Buy) purchase resolved out-of-band — session or not (R18/AE9).
          // Route to the success screen BEFORE the entitled flip so the payoff stays suppressed.
          controller.showPurchaseSuccess();
        }
        controller.receiptEntitled = true;
      } else if (status === "verifiedNotEntitled") {
        // Only an AFFIRMATIVE revocation clears the receipt lane. A resolved noSignal (deadline,
        // unverifiable, malformed reply) is ambiguity and never downgrades — the tri-state
        // contract (ReceiptStatus.swift, bridge.ts, R6); this mirrors the catch path below.
        controller.receiptEntitled = false;
      }
      return status;
    } catch {
      // A rejected read is ambiguity: keep the last UI state (never downgrade on noise).
      return "noSignal";
    }
  };

  const enterSession = async (userId: string, email?: string | null): Promise<void> => {
    if (activeSessionUserId !== userId) {
      generations.bump();
      controller.accountRevision++;
      controller.accountEmail = null;
      controller.lastSyncedAt = null;
      controller.pendingUpload = false;
      controller.deleteFlow = "idle";
      controller.deleteError = null;
      controller.accountDeletion = null;
    }
    if (email !== undefined) controller.accountEmail = email;
    try {
      deps.onAccountEntered?.(userId);
    } catch {
      /* analytics never affects the session */
    }
    const generationAtEntry = generations.capture(); // AE13: abort side effects if teardown intervenes
    activeSessionGeneration = generationAtEntry;
    activeSessionUserId = userId;
    controller.reconciling = true;
    refreshAccountAccess();
    try {
      // Re-keying the purchase SDK to this account and mirroring the account's settings are two
      // independent jobs, so they start together. Settings sync is what signing in buys and it
      // must not queue behind a purchase SDK that can take seconds or fail outright; the attach
      // evaluation below is the one step that genuinely needs both, so it waits for both.
      const identityReady = bridge.available && !explicitLink
        ? bridge
            .configurePurchases(userId)
            .then(() => true)
            .catch(() => false)
        : Promise.resolve(false);
      await sync.onSignedIn(userId);
      // Attach evaluation (R7): the account lacks the entitlement but this device's receipt proves
      // it → attach (RevenueCat syncPurchases, natively gated) → reconcile again so the webhook-
      // written server truth lands in-session. Idempotent: a second pass finds the server entitled.
      // Skipped when the re-key failed, because attaching under the wrong identity would move a
      // purchase onto the wrong customer.
      // The two cheap checks come first on purpose. An account the server already says is
      // entitled, or a session torn down under this one, has nothing to attach, and reading the
      // receipt and calling the store are the expensive steps: this way neither is paid for on a
      // path that could not use the answer.
      if (
        !controller.serverEntitled &&
        !explicitLink &&
        generations.isCurrent(generationAtEntry) &&
        (await identityReady)
      ) {
        const receipt = await refreshReceipt();
        if (receipt === "entitled" && generations.isCurrent(generationAtEntry)) {
          const attached = await bridge.attachPurchases();
          if (attached && generations.isCurrent(generationAtEntry)) {
            await sync.onSignedIn(userId);
          }
        }
      }
      // Load the localized store price for the paywall CTA (fire-and-forget). The signed-out
      // paywall's price is loaded at boot wiring (main.ts) — this refresh covers re-keying.
      if (bridge.available) {
        void bridge
          .price()
          .then((p) => (controller.paywallPrice = p))
          .catch(() => {
            /* price stays at its last value — the CTA renders without a suffix */
          });
      }
      // Entering a session is not finished until the purchase SDK is keyed to this account. The
      // wiring in main.ts says so in terms, and everything that runs after a verified code (the
      // purchase-intent paywall, Restore) depends on it: attaching a purchase under the wrong
      // identity puts it on the wrong customer. The attach evaluation above awaits the same
      // promise, but only on the branch that reaches it, so the guarantee is made here where no
      // short circuit can skip it. It never rejects (the re-key resolves false on failure), and
      // awaiting a settled promise a second time costs nothing.
      await identityReady;
    } finally {
      controller.reconciling = false;
    }
  };

  return {
    onSyncState(state: SyncState): void {
      if (
        !generations.isCurrent(createdGeneration) &&
        state.userId !== null &&
        (!generations.isCurrent(activeSessionGeneration) || state.userId !== activeSessionUserId)
      ) return;
      if (state.userId === null) {
        // Only a session that really ended: the service can report "no user" before a resume.
        if (activeSessionUserId !== null) notifyAbsent();
        accountAccessTicket++;
        activeSessionUserId = null;
        controller.accountRevision++;
        controller.accountEmail = null;
      }
      controller.userId = state.userId;
      controller.lastSyncedAt = state.lastSyncedAt ?? null;
      controller.pendingUpload = state.pendingUpload ?? false;
      void publishStatus(state.userId === null ? null : {
        accountId: state.userId,
        email: controller.accountEmail,
        lastSyncedAt: state.lastSyncedAt ?? null,
        pendingUpload: state.pendingUpload ?? false,
        cloudReachable: state.cloudReachable,
        updatedAt: Date.now(),
      });
      controller.entitled = state.entitled;
      controller.cloudReachable = state.cloudReachable;
      // Propose the entitlement into the App Group so the Safari extension's content scripts gate
      // Pro blocking on it. Only server-CONFIRMED states are proposed: onSignedIn's provisional
      // emit has cloudReachable true but entitled still a cold-resume guess (false), which must not
      // overwrite a valid cached Pro record before the reconcile answers. And an offline cached
      // value must not refresh the App-Group stamp, or the 30-day offline TTL never runs.
      // A false proposal over a receipt-entitled device is skipped here (defense in depth) — the
      // native StampPolicy (the R13 enforcement home) would block it and restamp receipt-true.
      if (bridge.available && state.confirmed && state.cloudReachable) {
        if (state.entitled || lastReceiptStatus !== "entitled") {
          void bridge.setEntitlement(state.entitled).catch(() => {
            /* best-effort — the next sync state change retries */
          });
        }
      }
    },

    enterSession,
    async resumeAccount(read): Promise<void> {
      const revision = controller.accountRevision;
      try {
        const account = await read();
        if (controller.accountRevision !== revision || controller.userId !== null) return;
        if (account) await enterSession(account.id, account.email);
        else {
          notifyAbsent();
          await publishStatus(null);
        }
      } catch {
        if (controller.accountRevision === revision && controller.userId === null) {
          controller.cloudReachable = false;
        }
      }
    },
    refreshReceipt,

    async linkPurchase(intent): Promise<ApplePurchaseLinkResult> {
      const authority = deps.purchaseLink;
      if (!explicitLink || !authority || !bridge.available || !bridge.applePurchaseEvidence ||
        !isAccessUUID(intent.intendedAccountId) || !isAccessUUID(intent.operationId) ||
        !isSafeAccessInteger(intent.expectedOwnershipRevision)) return { status: "unavailable" };
      const identity = controller.userId;
      const revision = controller.accountRevision;
      const generation = generations.capture();
      const current = () => identity === intent.intendedAccountId && controller.userId === identity &&
        controller.accountRevision === revision && generations.isCurrent(generation);
      if (!current()) return { status: "stale" };
      try {
        const confirmed = await authority.readVerifiedAccount();
        if (!current()) return { status: "stale" };
        if (confirmed?.id !== identity || !confirmed.emailConfirmed) return { status: "unavailable" };
        const evidence = await bridge.applePurchaseEvidence();
        if (!current()) return { status: "stale" };
        if (!evidence) return { status: "unavailable" };
        const fresh = await authority.readVerifiedAccount();
        if (!current()) return { status: "stale" };
        if (fresh?.id !== identity || !fresh.emailConfirmed) return { status: "unavailable" };
        const raw = await authority.fulfill({ ...intent, ...(ACCOUNT_TERMS_ENABLED ? { access_schema: 2 as const } : {}), evidence });
        if (!current()) return { status: "stale" };
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "unavailable" };
        const result = raw as Record<string, unknown>;
        if (["owned_elsewhere", "stale", "unavailable"].includes(result.status as string) &&
          Object.keys(result).length === 1) return { status: result.status as "owned_elsewhere" | "stale" | "unavailable" };
        if ((result.status !== "linked" && result.status !== "already_linked") ||
          Object.keys(result).sort().join(",") !== (ACCOUNT_TERMS_ENABLED && result.schema === 2
            ? "accountProof,issuerTime,localProof,nativeBinding,ownershipRevision,schema,status"
            : "accountProof,issuerTime,localProof,nativeBinding,ownershipRevision,status") ||
          !isSafeAccessInteger(result.ownershipRevision) || !isSafeAccessInteger(result.issuerTime) ||
          typeof result.localProof !== "string" || typeof result.accountProof !== "string" ||
          typeof result.nativeBinding !== "string" || result.nativeBinding.length === 0 || result.nativeBinding.length > 6144) return { status: "unavailable" };
        const [local, account] = await Promise.all([
          verifyAccessProof(result.localProof, authority.trust),
          verifyAccessProof(result.accountProof, authority.trust),
        ]);
        if (!current()) return { status: "stale" };
        if (local.status !== "verified" || account.status !== "verified") return { status: "unavailable" };
        const lc = local.proof.claims, ac = account.proof.claims;
        const subscription = ACCOUNT_TERMS_ENABLED && (evidence.productId === "still_pro_monthly" || evidence.productId === "still_pro_yearly");
        if ((ACCOUNT_TERMS_ENABLED
          ? lc.schema !== (result.schema ?? 1) || ac.schema !== lc.schema ||
            !isPaidAppleLocalAccess(lc) || (lc.kind === "subscription_apple_local") !== subscription
          : lc.kind !== "paid_apple_local") ||
          lc.provenance !== "provider_verified" || lc.holder !== lc.right ||
          (ACCOUNT_TERMS_ENABLED ? !isPaidAccountAccess(ac) || (ac.kind === "subscription_account") !== subscription : ac.kind !== "paid_account") ||
          ac.holder !== identity || ac.right !== lc.right ||
          ac.product !== lc.product || ac.ownership_revision !== result.ownershipRevision ||
          ac.provenance !== "provider_verified" || ac.verified_at !== lc.verified_at ||
          (ac.expires_at !== lc.expires_at && !(subscription && validPaidWindow(1, ac.verified_at, ac.expires_at!))) ||
          JSON.stringify(ac.benefits) !== JSON.stringify(lc.benefits) ||
          lc.ownership_revision !== result.ownershipRevision ||
          (result.ownershipRevision !== intent.expectedOwnershipRevision &&
            result.ownershipRevision !== intent.expectedOwnershipRevision + 1) ||
          (result.status === "linked" && result.ownershipRevision <= intent.expectedOwnershipRevision) ||
          result.issuerTime !== lc.verified_at ||
          result.issuerTime >= Math.min(lc.expires_at!, ac.expires_at!)) return { status: "unavailable" };
        const committed = parseNativeAppleAccessCommit(await authority.commit({ accountId: identity!, accountRevision: revision, localProof: local.proof,
          accountProof: account.proof, issuerTime: result.issuerTime, ownershipRevision: result.ownershipRevision,
          nativeBinding: result.nativeBinding }));
        if (!current()) return { status: "stale" };
        if ((ACCOUNT_TERMS_ENABLED && committed.schema !== lc.schema) || committed.localRight !== lc.right || committed.ownershipRevision !== lc.ownership_revision ||
          committed.verifiedAt !== lc.verified_at || committed.expiresAt !== lc.expires_at ||
          committed.localProofIdentity !== local.proof.identity || committed.accountProofIdentity !== account.proof.identity) return { status: "unavailable" };
        return { status: result.status, ownershipRevision: result.ownershipRevision };
      } catch { return { status: current() ? "unavailable" : "stale" }; }
    },

    async onCodeVerified(userId: string, email?: string | null): Promise<void> {
      try {
        await enterSession(userId, email);
      } catch {
        // The Supabase session is real even when a bootstrap side effect (configurePurchases /
        // reconcile / mirror) failed; onGet and onVisibilityChange re-enter the session, so the
        // next purchase tap or foreground return self-heals. Extension-session verifyCode makes
        // the same call ("never throw at the popup").
      }
    },

    async onSignInWithApple(): Promise<void> {
      controller.authFlow = "sending";
      controller.authError = null;
      try {
        const cred = await bridge.signInWithApple();
        const outcome = await deps.exchangeAppleCredential(cred);
        if ("error" in outcome) {
          controller.authFlow = "error";
          controller.authError = outcome.error;
          return;
        }
        controller.authFlow = "idle";
        await enterSession(outcome.userId);
      } catch (e) {
        controller.authFlow = "error";
        controller.authError = e instanceof Error ? e.message : String(e);
      }
    },

    async onGet(): Promise<void> {
      try {
        if (controller.userId) {
          await enterSession(controller.userId);
          if (controller.entitled) {
            // Already unlocked (e.g. bought on the web, or the attach evaluation just landed it) —
            // never charge a second time. The entitled false→true transition inside enterSession
            // showed the payoff with the paywall open; the controller owns its dismissal.
            return;
          }
          if (!controller.cloudReachable) {
            controller.setPurchaseOutcome({
              outcome: "failed",
              entitled: false,
              error: "Couldn't check your account online. Try again when connected.",
            });
            return;
          }
        }
        // Signed out, this proceeds directly (purchase-first, R1): the native layer pre-flights
        // the receipt (R14) and verifies the anonymous identity (R15).
        const result = await bridge.purchaseStillPro();
        if (result.outcome === "purchased") {
          // The receipt is the device authority (R5): success resolves NOW — signed-out to the
          // account pitch, signed-in to the sync confirmation (R3). The receipt refresh feeds the
          // entitled state and the native side already restamped the App Group.
          controller.showPurchaseSuccess();
          await refreshReceipt();
          if (controller.userId) {
            // Attach + server confirmation for the signed-in buyer (fire the spine; the success
            // screen is already up and does not depend on the webhook landing).
            await enterSession(controller.userId);
          }
          return;
        }
        // Surface every other outcome (cancelled/pending/staleIdentity/failed/no-offering) in the
        // still-open paywall.
        controller.setPurchaseOutcome(result);
      } catch (e) {
        // A rejected native call must resolve the flow to a visible failed state — never leave the
        // CTA stuck disabled in "purchasing".
        controller.setPurchaseOutcome({
          outcome: "failed",
          entitled: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    },

    async onRestore(): Promise<void> {
      try {
        const restored = await bridge.restore();
        if (!controller.userId) {
          // Signed-out restore (R4/AE11): the native pre-flight answered from the receipt when the
          // device owns Pro (no RevenueCat transfer risk); feed the receipt state and resolve.
          await refreshReceipt();
          controller.setRestoreOutcome(restored);
          return;
        }
        controller.setRestoreOutcome(restored);
        if (restored) {
          await enterSession(controller.userId);
          if (!controller.entitled) {
            controller.setPurchaseOutcome({ outcome: "pending", entitled: false });
          }
          // else: the entitled transition showed the payoff — controller-owned dismissal.
        }
      } catch {
        controller.setRestoreOutcome(false); // a rejected restore unsticks the CTA
      }
    },

    onVisibilityChange(visibility: DocumentVisibilityState): void {
      if (visibility !== "visible") return;
      refreshAccountAccess();
      if (controller.userId) void sync.retryNow?.().catch(() => {});
      // Always refresh the receipt on foreground (R18): a signed-out Ask-to-Buy approval or a
      // refund that landed while backgrounded is observed here; refreshReceipt itself resolves a
      // pending flow into the success screen.
      if (bridge.available) {
        void refreshReceipt().then((receipt) => {
          // Attach self-heal on foreground (R7, review finding): a signed-in account that lacks
          // the entitlement this device's receipt proves retries the attach here — otherwise one
          // failed syncPurchases at sign-in strands account Pro on every other surface until a
          // relaunch. Condition is deliberately narrow (receipt-entitled + signed-in +
          // server-not-entitled) so ordinary foregrounds never burn a rate-limited reconcile.
          if (
            !explicitLink &&
            receipt === "entitled" &&
            controller.userId &&
            !controller.serverEntitled &&
            !controller.reconciling
          ) {
            void enterSession(controller.userId).catch(() => {
              /* transient — the next foreground or purchase tap retries */
            });
          }
        });
      }
      if (controller.purchaseFlow === "pending" && controller.userId && !controller.reconciling) {
        // A landed approval resolves through the purchase-success rule (a rise while the flow is
        // pending routes to the success screen — controller.applyEntitlementInput).
        void enterSession(controller.userId).catch(() => {
          /* transient — the next foreground retries */
        });
      }
    },

    // Sign-out resets the native RevenueCat identity, but the Supabase session must clear
    // regardless — the native reset is best-effort so a rejected bridge call can't strand a live
    // session. The SyncService sign-out below is best-effort too (extension-session parity: a
    // voluntary exit always lands signed-out locally and never throws at its caller — the user
    // asked to leave, so offline must not trap them signed-in). Receipt-derived Pro survives
    // (R6): the native StampPolicy refuses the App-Group downgrade on a receipt-entitled device,
    // and the controller keeps receiptEntitled.
    async signOutEverywhere(): Promise<void> {
      generations.bump();
      const generation = generations.capture();
      controller.userId = null;
      activeSessionUserId = null;
      controller.accountRevision++;
      controller.accountEmail = null;
      controller.lastSyncedAt = null;
      controller.pendingUpload = false;
      await publishStatus(null);
      if (!generations.isCurrent(generation)) return;
      if (bridge.available) {
        try {
          await bridge.signOut();
        } catch {
          /* native reset failed — still clear the Supabase session below */
        }
      }
      if (!generations.isCurrent(generation)) return;
      try {
        await sync.signOut();
      } catch {
        /* remote sign-out failed — the local teardown above already landed */
      }
    },

    // Account deletion deletes server-side + clears the Supabase session first (throws on backend
    // failure → UI surfaces it, session intact), then resets the native RevenueCat identity so the
    // deleted user's app_user_id isn't left configured. Receipt-derived Pro survives deletion too —
    // the purchase belongs to the Apple Account, not the Still account.
    async deleteAccountEverywhere(): Promise<AccountDeletionResult | void> {
      const startGeneration = generations.capture();
      const result = await sync.deleteAccount();
      if (!generations.isCurrent(startGeneration)) return;
      generations.bump();
      const generation = generations.capture();
      controller.userId = null;
      activeSessionUserId = null;
      controller.accountRevision++;
      controller.accountEmail = null;
      controller.lastSyncedAt = null;
      controller.pendingUpload = false;
      await publishStatus(null);
      if (!generations.isCurrent(generation)) return;
      if (bridge.available) {
        try {
          await bridge.signOut();
        } catch {
          /* account already deleted + session cleared; native reset is best-effort */
        }
      }
      if (generations.isCurrent(generation)) return result;
    },
  };
}
