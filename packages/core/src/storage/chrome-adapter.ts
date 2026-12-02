import type { StorageAdapter, StoredSettingsRecord } from "./adapter.js";
import { parseSettingsIntentReply, parseStoredSettingsRecord } from "./settings-validation.js";
import { AtomicSettingsWriter, SettingsStorageRecovery, type AtomicSettingsState, type CanonicalSettingsEnvelope, type SettingsIntent, type SettingsScope } from "./atomic-settings.js";
import { settingsIntentMessage } from "./settings-messages.js";
import { SAFARI_NATIVE_APP, SAFARI_NATIVE_REPLY_BOUND_MS, sendSafariNativeMessage } from "./safari-native-channel.js";

const STORAGE_KEY = "still:settings";
// Raw key presence, including null/corruption, rules out pristine history. The startup cohort
// record is deliberately separate: its own write neither grants nor denies installation proof.
const FRESH_HISTORY_KEYS = [STORAGE_KEY, "still:auth", "still:auth-code-verifier", "still:last-identity",
  "still:entitlement", "still:pending-otp", "still:checkout-pending", "still:nudge-stamp"];
// Reuse the existing mirror transaction for auxiliary replies in this host. It never allocates
// intent; only native records can enter this projection, and Safari reads remain authoritative.
const nativeProjections = new WeakMap<object, AtomicSettingsWriter>();
export interface ChromeSettingsAuthorityOptions {
  readonly authority?: boolean;
  /** Safari background maintains only an auxiliary projection of the authoritative native store. */
  readonly nativeMirror?: boolean;
  /** Safari directly calls its native authority so an asleep background never gates free edits. */
  readonly nativeIntent?: (intent: SettingsIntent) => Promise<StoredSettingsRecord>;
  /** A Safari popup can hand a durably saved intent to its worker before repainting. */
  readonly onNativeCommit?: () => void;
  readonly onProjectionFailure?: () => void;
}
export class ChromeStorageAdapter implements StorageAdapter {
  private readonly writer: AtomicSettingsWriter | null;
  private projectionRetry: Promise<void> | null = null;
  constructor(private readonly options: ChromeSettingsAuthorityOptions = {}) {
    this.writer = options.authority ? (options.nativeMirror ? nativeProjections.get(chrome.storage.local) : undefined) ?? new AtomicSettingsWriter({
      get: () => this.getProjection(), set: record => this.write(record), subscribe: listener => this.subscribe(listener),
    }) : null;
    if (options.nativeMirror && this.writer) nativeProjections.set(chrome.storage.local, this.writer);
  }
  private isSafari(): boolean { return chrome.runtime?.getURL?.("").startsWith("safari-web-extension:") ?? false; }
  async get(): Promise<StoredSettingsRecord | null> {
    return this.getAuthoritative();
  }
  private async bounded<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel = () => {};
    try {
      return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
        cancel = () => reject(new SettingsStorageRecovery("native-authority-unavailable"));
        timer = setTimeout(cancel, SAFARI_NATIVE_REPLY_BOUND_MS);
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
      })]);
    } catch {
      throw new SettingsStorageRecovery("native-authority-unavailable");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }
  private async getAuthoritative(signal?: AbortSignal): Promise<StoredSettingsRecord | null> {
    if (!this.isSafari() || this.options.nativeMirror) return this.getProjection();
    try {
      if (globalThis.location?.protocol === "safari-web-extension:") return await this.readNativeAuthority(signal);
      const operation = chrome.runtime.sendMessage({ kind: "still:settings-read" }).then((reply: unknown) => {
        if (!reply || typeof reply !== "object" || (reply as { status?: unknown }).status !== "ready")
          throw new SettingsStorageRecovery("native-authority-unavailable");
        if ((reply as { record?: unknown }).record === null) return null;
        const record = parseStoredSettingsRecord((reply as { record?: unknown }).record);
        if (!record) throw new SettingsStorageRecovery("native-authority-unavailable");
        return record;
      });
      return await this.bounded(operation, signal);
    } catch {
      if (signal?.aborted) throw new SettingsStorageRecovery("native-authority-unavailable");
      // Auxiliary browser bytes may support last-known local blocking, never confirm canonical
      // account state. Recovery stays typed so sync cannot treat this as a fresh successful read.
      throw new SettingsStorageRecovery("native-authority-unavailable", await this.getProjection());
    }
  }
  /**
   * A Safari extension page takes its turn on the page's native channel (safari-native-channel);
   * the background's projection owner keeps its own independent, bounded messages.
   */
  private sendNative(message: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!this.options.nativeMirror) return sendSafariNativeMessage(message, signal);
    return chrome.runtime.sendNativeMessage(SAFARI_NATIVE_APP, message);
  }
  async readNativeAuthority(signal?: AbortSignal): Promise<StoredSettingsRecord | null> {
    const reply: unknown = await this.sendNative({ kind: "get" }, signal);
    if (!reply || typeof reply !== "object" || !("settings" in reply)) throw new SettingsStorageRecovery("native-authority-unavailable");
    const value = (reply as { settings: unknown }).settings;
    if (value === "") return null; // actual native absence, distinct from an unavailable reply
    const record = parseStoredSettingsRecord(value);
    if (!record) throw new SettingsStorageRecovery("native-authority-unavailable");
    return record;
  }
  private async getProjection(): Promise<StoredSettingsRecord | null> {
    const raw = await chrome.storage.local.get(STORAGE_KEY);
    const value = raw[STORAGE_KEY];
    const parsed = parseStoredSettingsRecord(value);
    // Only actual key absence is empty history; keyed null/undefined is retained unreadable data.
    if (Object.hasOwn(raw, STORAGE_KEY) && !parsed) throw new SettingsStorageRecovery("unreadable");
    // Preserve opaque legacy members too; the validated projection alone is never write authority.
    if (!parsed || !value || typeof value !== "object") return parsed;
    const root = value as Record<string, unknown>;
    const settings = root.settings && typeof root.settings === "object" ? root.settings : root;
    return { ...("settings" in root ? root : {}), ...parsed, settings: { ...settings, ...parsed.settings,
      services: { ...(settings as { services?: object }).services, ...parsed.settings.services } } };
  }
  async set(record: StoredSettingsRecord): Promise<void> {
    if (this.writer) { await (this.options.nativeMirror ? this.writer.mirror(record) : this.writer.replace(record)); return; }
    // Snapshot imports/reconcile are legacy compatibility. Modern records are owned exclusively
    // by the background/native authority; consumer snapshots cannot mutate their metadata.
    const current = await this.get();
    if (current?.atomic) return;
    const reply: unknown = await chrome.runtime.sendMessage({ kind: "still:settings-record", record });
    if (!reply || typeof reply !== "object" || (reply as { status?: unknown }).status !== "committed")
      throw new SettingsStorageRecovery("authority-unavailable");
  }
  async commitIntent(intent: SettingsIntent): Promise<StoredSettingsRecord> {
    if (this.options.nativeIntent) {
      const record = await this.bounded(this.options.nativeIntent(intent));
      if (!parseStoredSettingsRecord(record)) throw new SettingsStorageRecovery("invalid-commit");
      if (record.intentCommitted !== false) this.options.onNativeCommit?.();
      await this.publishNative(record);
      return record;
    }
    if (chrome.runtime.getURL("").startsWith("safari-web-extension:")) {
      // Sent once. A refused or unanswered intent has an unknown outcome: the caller holds and
      // re-reads (treat-a-lost-settings-reply-as-unknown-and-reread); nothing here resends it.
      const reply: unknown = this.options.nativeMirror
        ? await this.bounded(this.sendNative({ kind: "settingsIntent", ...intent }))
        : await this.sendNative({ kind: "settingsIntent", ...intent });
      const record = reply && typeof reply === "object" ? parseSettingsIntentReply((reply as { settings?: unknown }).settings) : null;
      if (!record) throw new SettingsStorageRecovery("native-authority-unavailable");
      if (record.intentCommitted !== false) this.options.onNativeCommit?.();
      await this.publishNative(record);
      return record;
    }
    if (this.writer) return this.writer.commit(intent);
    let reply: unknown;
    // A worker terminated after its durable write but before replying closes the channel. The
    // intent's outcome is then unknown, exactly like an "unavailable" reply: hold and re-read the
    // stored record; never resend the intent.
    try { reply = await chrome.runtime.sendMessage(settingsIntentMessage(intent)); }
    catch { throw new SettingsStorageRecovery("authority-unavailable"); }
    if (!reply || typeof reply !== "object" || (reply as { status?: unknown }).status !== "committed")
      throw new SettingsStorageRecovery("authority-unavailable");
    const record = parseStoredSettingsRecord((reply as { record?: unknown }).record);
    if (!record) throw new SettingsStorageRecovery("invalid-commit");
    return { ...record, intentCommitted: (reply as { record: StoredSettingsRecord }).record.intentCommitted };
  }
  initializeAtomic(ownership: AtomicSettingsState["ownership"]): Promise<StoredSettingsRecord> {
    if (!this.writer) return Promise.reject(new SettingsStorageRecovery("authority-unavailable"));
    return this.writer.initialize(ownership);
  }
  /** Called only by the maintained background's actual browser install-event closure. */
  initializeFreshAtomic(): Promise<StoredSettingsRecord> {
    if (!this.writer || this.options.nativeMirror || this.options.nativeIntent || this.isSafari())
      return Promise.reject(new SettingsStorageRecovery("authority-unavailable"));
    return this.writer.initializeFresh(async () => {
      const raw = await chrome.storage.local.get(FRESH_HISTORY_KEYS);
      return FRESH_HISTORY_KEYS.every(key => !Object.hasOwn(raw, key));
    });
  }
  /** Called only by the maintained background's actual browser update-event closure. */
  initializeUntouchedUpgradeAtomic(): Promise<StoredSettingsRecord> {
    if (!this.writer || this.options.nativeMirror || this.options.nativeIntent || this.isSafari())
      return Promise.reject(new SettingsStorageRecovery("authority-unavailable"));
    return this.writer.initializeUntouchedUpgrade();
  }
  serializeLocalMutation<T>(body: () => Promise<T>): Promise<T> {
    if (!this.writer || this.options.nativeMirror || this.options.nativeIntent || this.isSafari())
      return Promise.reject(new SettingsStorageRecovery("authority-unavailable"));
    return this.writer.serializeLocalMutation(body);
  }
  enterScope(accountId: string | null, sessionId?: string): Promise<StoredSettingsRecord> {
    if (!this.writer) return Promise.reject(new SettingsStorageRecovery("authority-unavailable"));
    return this.writer.enterScope(accountId, sessionId);
  }
  acknowledgeAtomic(envelope: CanonicalSettingsEnvelope, scope: SettingsScope): Promise<StoredSettingsRecord> {
    if (!this.writer) return Promise.reject(new SettingsStorageRecovery("authority-unavailable"));
    return this.writer.acknowledge(envelope, scope);
  }
  private async write(record: StoredSettingsRecord): Promise<void> {
    await chrome.storage.local.set({ [STORAGE_KEY]: record });
  }
  private mirrorNative(record: StoredSettingsRecord): Promise<StoredSettingsRecord> {
    const area = chrome.storage.local;
    let writer = nativeProjections.get(area);
    if (!writer) {
      writer = new AtomicSettingsWriter({ get: () => this.getProjection(), set: value => this.write(value), subscribe: () => () => {} });
      nativeProjections.set(area, writer);
    }
    const { intentCommitted: _committed, ...persisted } = record;
    return writer.mirror(persisted);
  }
  private async publishNative(record: StoredSettingsRecord): Promise<void> {
    try { await this.mirrorNative(record); }
    catch {
      try { this.options.onProjectionFailure?.(); } catch { /* diagnostics cannot hide a native commit */ }
      if (!this.isSafari()) return;
      // One bounded authority reread/retry, never replay the already accepted intent.
      this.projectionRetry ??= this.bounded(this.readNativeAuthority()).then(async latest => { if (latest) await this.mirrorNative(latest); })
        .catch(() => undefined).finally(() => { this.projectionRetry = null; });
    }
  }
  subscribeInvalidation(listener: () => void): () => void {
    if (this.options.nativeMirror || this.options.nativeIntent) return () => {};
    const isBrowser = (): boolean => {
      try {
        const url = new URL(chrome.runtime?.getURL?.(""));
        return (
          !!url.hostname &&
          (url.protocol === "chrome-extension:" ||
            url.protocol === "moz-extension:")
        );
      } catch {
        return false;
      }
    };
    if (!isBrowser()) return () => {};
    let active = true;
    const handler = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ): void => {
      if (
        !active ||
        areaName !== "local" ||
        !Object.hasOwn(changes, STORAGE_KEY) ||
        !isBrowser()
      )
        return;
      if (parseStoredSettingsRecord(changes[STORAGE_KEY]?.newValue)) return;
      // Only an observation: the caller must reread the actual slot to decide its current state.
      try {
        listener();
      } catch {
        /* one consumer cannot interrupt storage event dispatch */
      }
    };
    chrome.storage.onChanged.addListener(handler);
    return () => {
      active = false;
      chrome.storage.onChanged.removeListener(handler);
    };
  }
  subscribe(listener: (record: StoredSettingsRecord, recovery?: SettingsStorageRecovery) => void): () => void {
    let active = true;
    const native = this.isSafari() && !this.options.nativeMirror;
    // A Safari content script (not an extension page) reads the app through the background. When
    // that read fails, a page that loads now blocks with the browser-storage copy (the cache's
    // hydrate keeps it), so an open page takes the same copy instead of dropping the change: the
    // popup mirrors every committed switch there, and without this a live On or Off waited for a
    // reload (ISS-0084). The copy goes with its recovery, so the cache treats it as the load path
    // does (blocking from it, never a successful authority read) and refuses one older than it holds.
    const contentPage = native && globalThis.location?.protocol !== "safari-web-extension:";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading: AbortController | null = null;
    const schedule = () => {
      if (!active || !native) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (globalThis.document?.visibilityState === "hidden") schedule();
        else refresh();
      }, 5_000);
    };
    const refresh = () => {
      if (!active) return;
      clearTimeout(timer);
      timer = undefined;
      // A new native change must not wait behind an obsolete account's delayed reply.
      reading?.abort();
      const request = new AbortController();
      reading = request;
      void this.getAuthoritative(request.signal).then(current => {
        if (active && reading === request && current) listener(current);
      }, error => {
        if (active && reading === request && contentPage && error instanceof SettingsStorageRecovery && error.retained)
          listener(error.retained, error);
      }).catch(() => undefined).then(() => {
        if (reading !== request) return;
        reading = null;
        schedule();
      });
    };
    const handler = (changes: Record<string, chrome.storage.StorageChange>, areaName: string): void => {
      if (areaName !== "local") return;
      const change = changes[STORAGE_KEY];
      const record = change ? parseStoredSettingsRecord(change.newValue) : null;
      if (!record) return;
      if (native) {
        // Projection writes are change signals. Reread the actual native authority, including
        // after an obsolete direct reply; no background wake is needed for an extension page.
        refresh();
      } else listener(record);
    };
    chrome.storage.onChanged.addListener(handler);
    // Native app writes do not themselves change browser.storage. An open Safari page must also
    // read the App Group without waiting for a background projection event or another opening.
    schedule();
    return () => { active = false; clearTimeout(timer); reading?.abort(); chrome.storage.onChanged.removeListener(handler); };
  }
}
