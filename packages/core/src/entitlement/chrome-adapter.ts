import type { AccountAccessResult } from "./account-access-transport.js";
import { mutateLocalProtection, type LocalProtectionMutation } from "./local-protection.js";
import type { EntitlementAdapter, EntitlementRecord, EntitlementRecordStore } from "./cache.js";
import { recordMatchesSession } from "./cache.js";
import { mutateAccessRecord, parseAccessCacheRecord, type AccessMutation, type AccessCacheRecord } from "./access-record.js";
import { isPaidAccountAccess, isAccessUUID, type AccessTrust } from "./access-proof.js";
import { OFFER_DISPLAY_ENABLED as PAID_TIER_ENABLED, boundedAccessRead, initialAccessSnapshot, packagedAccessContext, parseBenefitAccessSnapshot, resolveAccessSnapshot, type ScopedAccessEvidence, type TrustedAccessContext } from "./access-policy.js";
import type { BenefitAccessSnapshot } from "@still/shared-types";

// WXT folds this flag in each consumer before shared imports are assigned to chunks.
const modernAccountKinds = (import.meta as ImportMeta & {
  env?: { STILL_PAID_ACCOUNT_SCOPE?: boolean };
}).env?.STILL_PAID_ACCOUNT_SCOPE !== false;

const STORAGE_KEY = "still:entitlement";
const NO_ACCESS_TRUST: AccessTrust = { environment: "production", keys: [] };
// One background writer per storage area. Distinct authority instances in that background share
// the same queue; popup/content instances must use the runtime broker instead of get/set CAS.
const queues = new WeakMap<object, Promise<unknown>>();
const writerRevisions = new WeakMap<object, number>();

export interface EntitlementAuthorityOptions {
  readonly authority?: boolean;
  readonly trust?: AccessTrust;
  /**
   * Trusted internal host only; never constructed from a runtime request. Every shipped
   * background passes its own host (packagedAccessContext("chromium" | "firefox" | "safari")).
   * Absent, the authority falls back to the host-less context: only Still Pro features every host
   * implements, so a host that forgot to say which it is under-claims rather than over-claims.
   */
  readonly context?: () => TrustedAccessContext | Promise<TrustedAccessContext>;
  /** A conclusive absence expires independently of a later projection/cache read. */
  readonly evidenceDeadline?: () => number | null;
  /** Safari delegates observation to the existing atomic native entitlement authority. */
  readonly nativeObservation?: () => Promise<BenefitAccessSnapshot>;
}

/**
 * Offline TTL for a cached entitlement (monetization plan P1). A stored entitled flag is honored for
 * at most this long without a fresh server write; past it the cache is ignored and the user falls
 * back to free until the next successful reconcile. Bounds offline replay of a stale (or refunded)
 * Pro grant.
 */
/**
 * An auth event (the woken worker's INITIAL_SESSION, a TOKEN_REFRESHED, a sign-in or sign-out)
 * invalidated the access context while an observation was reading it. The read is discarded:
 * nothing from the superseded context is ever returned.
 */
export class StaleAccessContextError extends Error {
  constructor() { super("Stale access context"); this.name = "StaleAccessContextError"; }
}

/**
 * How many times the background reads the access context for one observation when an auth event
 * keeps superseding it. Each attempt re-reads the context from scratch, so a retry answers for the
 * CURRENT context; the bound keeps a context that never settles from looping.
 */
export const ACCESS_CONTEXT_ATTEMPTS = 3;

export const ENTITLEMENT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * The ONE staleness predicate for a stored entitlement stamp, shared by every path that honors a
 * grant (hydrate read, live storage-change forwarding, the Safari App-Group pull). A missing,
 * garbage, or non-finite stamp counts as expired — never trust an unbounded grant.
 */
export function entitlementStampExpired(updatedAt: unknown, now: number): boolean {
  return (
    typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || now - updatedAt > ENTITLEMENT_CACHE_TTL_MS
  );
}

interface StoredEntitlement {
  readonly entitled?: unknown;
  readonly userId?: unknown;
  readonly updatedAt?: unknown;
}

// NOTE (U10 follow-on): this cache is still soft client-side enforcement — an unsigned record a
// DevTools user can forge. The committed design replaces it with a server-signed asymmetric token
// (subject-bound + revocable) verified here against a bundled public key. The record IS now
// identity-bound (`userId`, R8) and cleared-by-explicit-false on sign-out / identity-switch /
// account-deletion, so multi-account leaks are closed; forging remains bounded by the TTL and by
// rows re-locking on the next reconcile. On Safari the App-Group pull (ext-safari background)
// writes this key from the app's server-reconciled record (no userId — there is no browser
// session); on Chromium the extension session writes it from an authenticated reconcile.
export class ChromeEntitlementAdapter implements EntitlementAdapter, EntitlementRecordStore {
  /** Clock injection point so tests can exercise TTL expiry deterministically. */
  constructor(private readonly now: () => number = Date.now, private readonly options: EntitlementAuthorityOptions = {}) {}

  async get(): Promise<boolean | null> {
    return (await this.readFresh())?.entitled ?? null;
  }

  /** The stored record, TTL-checked; a `sessionUserId` mismatch with a bound record is "no cache". */
  async getRecord(sessionUserId?: string): Promise<EntitlementRecord | null> {
    const record = await this.readFresh();
    if (!record || !recordMatchesSession(record, sessionUserId)) return null;
    return record;
  }

  async set(entitled: boolean, updatedAt: number = this.now()): Promise<void> {
    await this.setRecord({ entitled, updatedAt }); // no userId: the Safari pull has no session
  }

  /** Writes the record verbatim — always restamping `updatedAt`, so an unchanged `entitled: true`
   * rewrite from a reconcile still refreshes the TTL (R7), and an explicit `entitled: false`
   * write reaches subscribers via storage-change events (teardown never removes the key). */
  async setRecord(record: EntitlementRecord): Promise<void> {
    if (!this.options.authority) {
      const reply: unknown = await chrome.runtime.sendMessage({ kind: "setEntitlementRecord", record });
      if (!reply || typeof reply !== "object" || (reply as { ok?: unknown }).ok !== true) throw new Error("Entitlement authority unavailable");
      return;
    }
    await this.serialize(async () => {
      const value: unknown = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Unreadable entitlement record");
      const stored = (value ?? {}) as Record<string, unknown>;
      let access = stored.access;
      if (access !== undefined) {
        const current = parseAccessCacheRecord(access); // corrupt stronger state never becomes fresh
        const accountId = isAccessUUID(record.userId) ? record.userId : null;
        if ((record.userId !== undefined || !record.entitled) && current.accountId !== accountId) {
          access = (await mutateAccessRecord(current, { kind: "account", accountId }, this.options.trust ?? NO_ACCESS_TRUST)).record;
        }
      }
      const { entitled, userId, updatedAt } = record;
      const next: Record<string, unknown> = { ...stored, entitled, updatedAt, ...(access === undefined ? {} : { access }) };
      if (userId === undefined) delete next.userId;
      else next.userId = userId;
      if (new TextEncoder().encode(JSON.stringify(next)).length > 131_072) throw new Error("Access record full");
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
      this.committedWrite();
    });
  }

  /** The background owns proof installation/association/revocation. No raw runtime message can
   * supply these commands, a trust bundle, issuer time, or a paid flag. */
  async mutateAccess(mutation: AccessMutation): Promise<{ readonly record: AccessCacheRecord; readonly evidence: readonly ScopedAccessEvidence[] }> {
    if (!this.options.authority) throw new Error("Entitlement write requires background authority");
    return this.serialize(async () => {
      const value: unknown = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Unreadable entitlement record");
      const stored = (value ?? {}) as Record<string, unknown>;
      const current = parseAccessCacheRecord(stored.access);
      const next = await mutateAccessRecord(current, mutation, this.options.trust ?? NO_ACCESS_TRUST);
      if (new TextEncoder().encode(JSON.stringify({ ...stored, access: next.record })).length > 131_072) throw new Error("Access record full");
      await chrome.storage.local.set({ [STORAGE_KEY]: { ...stored, access: next.record } });
      this.committedWrite();
      return next; // publish only after durable commit; storage failure leaves prior state authoritative
    });
  }

  /** One atomic server-authorized batch in the existing writer. Auth is captured before queuing;
   * the synchronous fence is checked at admission, before persistence and after acknowledgment. */
  async commitAccountAccess(
    session: { readonly userId: string; readonly sessionId: string },
    result: AccountAccessResult,
    isCurrent: () => boolean,
    isAuthCurrent: () => boolean = isCurrent,
  ): Promise<"committed" | "stale" | "unavailable"> {
    if (!this.options.authority) throw new Error("Entitlement write requires background authority");
    // A validated partial response can carry known refunds without proving current ownership
    // or absence. Plain unavailable has no authority to mutate the existing record.
    if (!("revocations" in result)) return "unavailable";
    return this.serialize(async () => {
      if (!isCurrent()) return "stale";
      const value: unknown = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Unreadable entitlement record");
      const stored = (value ?? {}) as Record<string, unknown>;
      const trust = this.options.trust ?? NO_ACCESS_TRUST;
      let record = (await mutateAccessRecord(parseAccessCacheRecord(stored.access), { kind: "session", session }, trust)).record;
      for (const revocation of result.revocations) {
        record = (await mutateAccessRecord(record, { kind: "revoke", ...revocation, generation: record.generation }, trust)).record;
      }
      for (const proof of result.proofs) {
        if ((modernAccountKinds && PAID_TIER_ENABLED ? !isPaidAccountAccess(proof.claims) : proof.claims.kind !== "paid_account") || proof.claims.holder !== session.userId) throw new Error("Invalid account proof scope");
        record = (await mutateAccessRecord(record, { kind: "install", proof, generation: record.generation,
          issuerNow: result.issuerTime, wall: this.now(), localRights: new Set() }, trust)).record;
      }
      const next = { ...stored, access: record };
      if (new TextEncoder().encode(JSON.stringify(next)).length > 131_072) throw new Error("Access record full");
      if (!isCurrent()) return "stale";
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
      this.committedWrite();
      if (!isCurrent()) {
        // A newer request or token refresh with the same identity invalidates this response,
        // but cannot erase valid durable rights. Only an actual auth boundary needs cleanup.
        if (isAuthCurrent()) return "stale";
        // An auth change while the storage API was pending cannot cancel that API. Clear the
        // obsolete account lane inside the same writer before acknowledging the failed batch.
        const fenced = (await mutateAccessRecord(record, { kind: "session", session: null }, trust)).record;
        await chrome.storage.local.set({ [STORAGE_KEY]: { ...stored, access: fenced } });
        this.committedWrite();
        return "stale";
      }
      return "committed";
    });
  }

  /** Internal local host command only. The runtime router exposes no declaration or policy input. */
  async mutateLocalProtection(mutation: LocalProtectionMutation): Promise<AccessCacheRecord> {
    if (!this.options.authority) throw new Error("Entitlement write requires background authority");
    return this.serialize(async () => {
      const value: unknown = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Unreadable entitlement record");
      const stored = (value ?? {}) as Record<string, unknown>;
      const current = parseAccessCacheRecord(stored.access);
      const record = { ...current, localProtection: mutateLocalProtection(current.localProtection ?? null, mutation) };
      const next = { ...stored, access: record };
      if (new TextEncoder().encode(JSON.stringify(next)).length > 131_072) throw new Error("Access record full");
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
      this.committedWrite();
      return record;
    });
  }

  async observeAccess(): Promise<AccessCacheRecord> {
    if (this.options.authority) return (await this.mutateAccess({ kind: "observe", observation: { wall: this.now() } })).record;
    const reply: unknown = await chrome.runtime.sendMessage({ kind: "observeAccess" });
    if (!reply || typeof reply !== "object" || (reply as { ok?: unknown }).ok !== true) throw new Error("Entitlement authority unavailable");
    return parseAccessCacheRecord((reply as { record?: unknown }).record);
  }

  private contextEpoch = 0;
  private benefitSnapshot: BenefitAccessSnapshot | null = null;
  private benefitRevision = -1;
  private benefitContextEpoch = -1;
  private benefitDeadline = 0;
  private benefitObservedWall = 0;
  private benefitSnapshotEpoch = 0;
  private committedWrite(): void {
    const area = chrome.storage.local;
    writerRevisions.set(area, (writerRevisions.get(area) ?? 0) + 1);
  }
  invalidateAccessContext(): void { this.contextEpoch++; }
  invalidateBenefitSnapshot(): void {
    this.benefitSnapshotEpoch++;
    this.benefitSnapshot = null;
    // Already-started callers still finish; fresh consumers get the new evidence projection.
    this.benefitFlight = null;
  }

  private benefitFlight: Promise<BenefitAccessSnapshot> | null = null;

  /** One resolved projection per background observation, shared across page consumers. */
  observeBenefits(signal?: AbortSignal): Promise<BenefitAccessSnapshot> {
    // Broker consumers have separate request starts and cancellation ownership. Only the
    // background authority may share proof/storage work between those timed requests.
    if (this.options.authority && this.benefitFlight) return this.benefitFlight;
    const observedWall = this.now();
    if (this.options.authority && this.benefitSnapshot && this.benefitContextEpoch === this.contextEpoch &&
        this.benefitRevision === (writerRevisions.get(chrome.storage.local) ?? 0) && observedWall >= this.benefitObservedWall && observedWall < this.benefitDeadline) {
      return Promise.resolve(parseBenefitAccessSnapshot({ ...this.benefitSnapshot,
        refreshAfterMs: this.benefitSnapshot.refreshAfterMs === null ? null : this.benefitDeadline - observedWall,
      }));
    }
    let epoch = this.contextEpoch;
    const snapshotEpoch = this.benefitSnapshotEpoch;
    // Bind freshness before context, queue, native and durable commit delays can consume it.
    const startedWall = this.now();
    let evidenceDeadline = Infinity;
    // An auth event that supersedes the context mid-read discards that read, then the background
    // reads the CURRENT context again at once instead of failing the page's request. Only the
    // epoch of the attempt that completed is cached; the whole sequence shares one deadline.
    const owned = async (): Promise<BenefitAccessSnapshot> => {
      for (let attempt = 1; ; attempt++) {
        epoch = this.contextEpoch;
        try {
          return await this.observeOwnedBenefits(deadline => { evidenceDeadline = deadline; });
        } catch (error) {
          if (!(error instanceof StaleAccessContextError) || attempt >= ACCESS_CONTEXT_ATTEMPTS || signal?.aborted) throw error;
        }
      }
    };
    const operation = boundedAccessRead(() => this.options.authority ? owned() : this.observeBrokerBenefits(), signal);
    const flight = operation.then(snapshot => {
      // The consuming cache binds broker transport freshness to its own request start.
      if (!this.options.authority) return snapshot;
      const deadline = Math.min(startedWall + (snapshot.refreshAfterMs ?? 60_000), evidenceDeadline);
      const completedWall = this.now();
      if (completedWall < startedWall || completedWall >= deadline) throw new Error("Access observation expired");
      const remaining = parseBenefitAccessSnapshot({ ...snapshot,
        refreshAfterMs: snapshot.refreshAfterMs === null ? null : deadline - completedWall,
      });
      if (this.options.authority && epoch === this.contextEpoch && snapshotEpoch === this.benefitSnapshotEpoch) {
        this.benefitSnapshot = snapshot; this.benefitContextEpoch = epoch;
        this.benefitRevision = writerRevisions.get(chrome.storage.local) ?? 0;
        this.benefitObservedWall = startedWall;
        this.benefitDeadline = deadline;
      }
      return remaining;
    }).catch(error => {
      if (epoch === this.contextEpoch) this.invalidateAccessContext();
      throw error;
    }).finally(() => { if (this.benefitFlight === flight) this.benefitFlight = null; });
    if (this.options.authority) this.benefitFlight = flight;
    return flight;
  }

  private async observeBrokerBenefits(): Promise<BenefitAccessSnapshot> {
    const reply: unknown = await chrome.runtime.sendMessage({ kind: "observeBenefits" });
    if (!reply || typeof reply !== "object" || (reply as { ok?: unknown }).ok !== true) throw new Error("Benefit authority unavailable");
    return parseBenefitAccessSnapshot((reply as { snapshot?: unknown }).snapshot);
  }

  private async observeOwnedBenefits(captureDeadline: (deadline: number) => void): Promise<BenefitAccessSnapshot> {
    const epoch = this.contextEpoch;
    const supplied = this.options.context ? await this.options.context() : packagedAccessContext();
    // The status may have been read just before the expiry millisecond. Explicit absence
    // without its captured deadline is already expired, never another sixty-second window.
    // Signed-out absence (session null) is not a reconciliation and has no such clock: the auth
    // boundary that ends it invalidates this context, and the snapshot still refreshes normally.
    const signedOutAbsence = supplied.evidenceStatus === "absent" && supplied.session === null;
    captureDeadline(signedOutAbsence ? Infinity : supplied.evidenceStatus === "absent" && supplied.evidenceDeadline === null ? -Infinity
      : (supplied.evidenceDeadline !== undefined ? supplied.evidenceDeadline : this.options.evidenceDeadline?.()) ?? Infinity);
    const context: TrustedAccessContext = { ...supplied, session: supplied.session && { ...supplied.session },
      supported: new Set(supplied.supported), localRights: new Set(supplied.localRights) };
    if (epoch !== this.contextEpoch) throw new StaleAccessContextError();
    // Current packaged free operation has no account, native, crypto, storage or network wait.
    if (!context.paidMode) return initialAccessSnapshot(context);
    if (this.options.nativeObservation) {
      const snapshot = parseBenefitAccessSnapshot(await this.options.nativeObservation());
      if (epoch !== this.contextEpoch) throw new StaleAccessContextError();
      return snapshot;
    }
    return this.serialize(async () => {
      const value: unknown = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("Unreadable entitlement record");
      const stored = (value ?? {}) as Record<string, unknown>;
      let current = parseAccessCacheRecord(stored.access);
      if (context.session !== undefined) current = (await mutateAccessRecord(current, { kind: "session", session: context.session }, this.options.trust ?? NO_ACCESS_TRUST)).record;
      const next = await mutateAccessRecord(current, { kind: "observe", observation: { wall: this.now() } }, this.options.trust ?? NO_ACCESS_TRUST);
      const complete = { ...stored, access: next.record };
      if (epoch !== this.contextEpoch) throw new StaleAccessContextError();
      if (new TextEncoder().encode(JSON.stringify(complete)).length > 131_072) throw new Error("Access record full");
      await chrome.storage.local.set({ [STORAGE_KEY]: complete });
      this.committedWrite();
      if (epoch !== this.contextEpoch) throw new StaleAccessContextError();
      return resolveAccessSnapshot(next.record, next.evidence, context);
    });
  }

  /** Observe only material access changes. Clock high-water writes from our own observation do
   * not trigger a feedback loop; changed latches/rights/session/protection always invalidate. */
  subscribeAccess(listener: () => void): () => void {
    let previous: string | undefined;
    const material = (raw: { access?: AccessCacheRecord } | undefined): string => {
      try {
        const access = parseAccessCacheRecord(raw?.access);
        return JSON.stringify({ ...access, rights: access.rights.map(right => ({ ...right, clock: right.clock && {
          proofIdentity: right.clock.proofIdentity, expired: right.clock.expired, paused: right.clock.paused, revoked: right.clock.revoked,
        } })) });
      } catch { return "unreadable"; }
    };
    const handler = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
      if (area !== "local" || !(STORAGE_KEY in changes)) return;
      const signature = material(changes[STORAGE_KEY]?.newValue as { access?: AccessCacheRecord } | undefined);
      // The first event compares against the value it replaced, so a page's own first
      // observation write (or Firefox's event for an identical write) is not a material change
      // that would hold an access answer the page has just resolved (ISS-0030 first-paint flash).
      previous ??= material(changes[STORAGE_KEY]?.oldValue as { access?: AccessCacheRecord } | undefined);
      if (signature === previous) return;
      previous = signature;
      listener();
    };
    chrome.storage.onChanged.addListener(handler);
    return () => chrome.storage.onChanged.removeListener(handler);
  }

  private serialize<T>(body: () => Promise<T>): Promise<T> {
    const area = chrome.storage.local;
    const next = (queues.get(area) ?? Promise.resolve()).then(body);
    queues.set(area, next.catch(() => undefined));
    return next;
  }

  subscribe(listener: (entitled: boolean) => void): () => void {
    const handler = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ): void => {
      if (areaName !== "local") return;
      const stored = changes[STORAGE_KEY]?.newValue as StoredEntitlement | undefined;
      if (typeof stored?.entitled !== "boolean") return;
      // Same TTL discipline as readFresh: a live storage write of an already-expired (or
      // unstamped) entitled:true record must not unlock Pro in subscribed pages until the next
      // hydrate corrects it. An entitled:false always forwards — free is the safe default.
      if (stored.entitled && entitlementStampExpired(stored.updatedAt, this.now())) return;
      listener(stored.entitled);
    };
    chrome.storage.onChanged.addListener(handler);
    return () => chrome.storage.onChanged.removeListener(handler);
  }

  /** Validate + TTL-check the raw stored value. Drops a stale cache past the TTL so an entitled
   * flag can't unlock Pro forever offline. A cached not-entitled also drops, which is harmless
   * (free is the safe default). A missing/garbage/non-finite timestamp is treated as expired —
   * never trust an unbounded grant. A garbage userId reads as an unbound record. */
  private async readFresh(): Promise<EntitlementRecord | null> {
    const record = await chrome.storage.local.get(STORAGE_KEY);
    const stored = record[STORAGE_KEY] as StoredEntitlement | undefined;
    if (typeof stored?.entitled !== "boolean") return null;
    if (entitlementStampExpired(stored.updatedAt, this.now())) return null;
    return {
      entitled: stored.entitled,
      updatedAt: stored.updatedAt as number,
      ...(typeof stored.userId === "string" ? { userId: stored.userId } : {}),
    };
  }
}
