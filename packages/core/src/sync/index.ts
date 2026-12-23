// @still/core/sync — passwordless email auth (magic link + OTP code) and entitlement-gated
// settings sync (R6/R7/R8, plan U2/R1).

export type {
  AuthPort,
  VerifiedAccount,
  AccountConfirmationPort,
  CodeAuthPort,
  RequestCodeOutcome,
  VerifyCodeOutcome,
  BackendPort,
  EntitlementRead,
  WebCheckoutOutcome,
  WebCheckoutCompletion,
  WebCheckoutPort,
  ReconcileCallOutcome,
  CheckedReconcilePort,
  SyncedSettingsEnvelope,
} from "./ports.js";
export { SyncService, type SyncState, type LastSyncedIdentityStore } from "./service.js";
export { SupabaseAuthPort, preserveAuthErrorCodes } from "./auth.js";
export { SupabaseBackendPort } from "./profile.js";
export { backendRoutes, backendRouteEnvironmentMatches, readBackendRouteProfile,
  type BackendRouteProfile, type BackendRoutes } from "./backend-route-profile.js";
export { readAccountDeletionResult, type AccountDeletionResult } from "./account-deletion.js";
export {
  createAppleSession,
  type AppleSession,
  type AppleSessionBridge,
  type AppleSessionDeps,
  type ApplePurchaseLinkAuthority,
  type ApplePurchaseLinkIntent,
  type ApplePurchaseLinkResult,
  type ApplePurchaseLinkCommit,
} from "./apple-session.js";
export {
  createExtensionSession,
  extensionSupabaseConfig,
  NUDGE_STALENESS_MS,
  NUDGE_THROTTLE_MS,
  type ExtensionSupabaseConfig,
  type ExtensionSession,
  type ExtensionSessionDeps,
  type ExtensionSessionState,
  type ExtensionSessionStores,
  type ExtensionSessionSync,
  type ExtensionIdentityStore,
  type PersistedSlot,
  type PendingOtpRecord,
  type CheckoutPendingRecord,
  type CheckoutOperationRecord,
  type CheckoutMeasurementRecord,
  type CheckoutAnalyticsScope,
  type SessionReconcileOutcome,
  type NudgeOutcome,
  type ResumeOutcome,
  type SignOutSessionOutcome,
  type DeleteAccountSessionOutcome,
  type DeleteAccountWithOutcome,
} from "./extension-session.js";

export { parseAccountSyncStatus, type AccountSyncStatus } from "./account-status.js";

export {
  createTeardownGeneration,
  type GenerationToken,
  type TeardownGeneration,
} from "./teardown-generation.js";

export {
  allocateSettingsFieldEdit,
  mergeSettingsField,
  mergeSettingsFields,
  pendingSettingsFieldAfterAck,
  readSettingsOrderedField,
  type SettingsFieldEditResult,
  type SettingsOrderedField,
  type SettingsOrderedFields,
} from "./field-order.js";

export { createSupabaseTrialStarter } from "./start-trial.js";
// Trial requests carry optional analytics. Keep them out of the content-facing entitlement exports.
export type { TrialOutcome, TrialStarterDeps } from "../entitlement/start-trial.js";
