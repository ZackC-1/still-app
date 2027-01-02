import { parseAccountSyncStatus } from "@still/core/sync";
import { parseStoredSettingsRecord, sendSafariNativeMessage, type StoredSettingsRecord } from "@still/core/storage";
import type { AccountStatusSnapshot } from "@still/core/ui";

/**
 * Only popup/options call this. Account metadata never enters content-script storage. Both reads
 * take their turn on the page's one native channel, never overlapping a settings save (ISS-0050).
 */
export async function readAccountStatus(
  current: StoredSettingsRecord | (() => StoredSettingsRecord),
): Promise<AccountStatusSnapshot | null> {
  const accountReply = (await sendSafariNativeMessage({ kind: "getAccountSyncStatus" })) as { accountSyncStatus?: unknown; popupAck?: {at?: number; scope?: {accountId?: string; sessionId?: string; generation?: number}} } | undefined;
  if (!accountReply || !("accountSyncStatus" in accountReply)) throw new Error("Still app unavailable");
  if (accountReply.accountSyncStatus === null) return null;
  const status = parseAccountSyncStatus(accountReply.accountSyncStatus);
  if (!status) throw new Error("Still app status unavailable");
  const settingsReply = (await sendSafariNativeMessage({ kind: "get" })) as { settings?: unknown } | undefined;
  // Compare after the settings read, since a save queued ahead of it may have changed the page.
  const local = typeof current === "function" ? current() : current;
  const app = parseStoredSettingsRecord(settingsReply?.settings);
  if (!app) throw new Error("Still app status unavailable");
  const matches = local.settings.globalOn === app.settings.globalOn &&
    (Object.keys(local.settings.services) as (keyof typeof local.settings.services)[])
      .every((service) => local.settings.services[service] === app.settings.services[service]);
  const ack = accountReply.popupAck;
  const state = app.atomic;
  if (state && ack?.scope && typeof ack.at === "number" && Number.isFinite(ack.at) &&
      ack.at >= status.updatedAt && ack.scope.accountId === status.accountId && ack.scope.accountId === state.scope.accountId &&
      typeof ack.scope.sessionId === "string" && ack.scope.sessionId === state.scope.sessionId && ack.scope.generation === state.scope.generation) {
    return { ...status, extensionMatchesApp: matches, lastSyncedAt: ack.at, cloudReachable: true,
      pendingUpload: !matches || !!state.paused || state.pending.length > 0 || Object.keys(state.held).length > 0 };
  }
  return {
    ...status,
    extensionMatchesApp: matches,
    // A popup edit can reach the App Group while the containing app is asleep. Its historical
    // success must not describe newer local settings as uploaded.
    pendingUpload: status.pendingUpload || !matches || app.settings.updatedAt > status.updatedAt,
  };
}
