import type { CanonicalSettingsEnvelope } from "../storage/atomic-settings.js";
import type { UntrustedSettingsOperationRequest } from "@still/shared-types";
import type { StillSettings } from "@still/shared-types";
import type { SyncedSettingsEnvelope } from "../storage/adapter.js";
import type { AccountDeletionResult } from "./account-deletion.js";

export type { SyncedSettingsEnvelope } from "../storage/adapter.js";

// The two ports the sync layer depends on. Real implementations wrap @supabase/supabase-js
// (auth.ts, profile.ts); tests inject mocks. Keeping these abstract makes the coordination logic
// in SyncService unit-testable without a live backend.

export interface AuthPort {
  /** Send a magic link. Returns an error string on failure (e.g. rate limit), else nothing. */
  signInWithMagicLink(email: string): Promise<{ error?: string }>;
  signOut(): Promise<void>;
  /** The current session's user UUID, or null if signed out. */
  currentUserId(): Promise<string | null>;
  /** Verified auth-session identity, stable across token refresh; required only for atomic sync. */
  currentSettingsSession?(): Promise<{ userId: string; sessionId: string } | null>;
}

/** Display-only identity from the authenticated session; never an authorization decision. */
export interface AccountAuthPort {
  currentAccount(): Promise<{ id: string; email: string | null } | null>;
}

/** Confirmation read from the auth server, distinct from cached display metadata. */
export interface VerifiedAccount {
  readonly id: string;
  readonly email: string | null;
  readonly emailConfirmed: boolean;
}

export interface AccountConfirmationPort {
  currentVerifiedAccount(): Promise<VerifiedAccount | null>;
}

// ── Email-OTP code flow (plan U2/R1) ──────────────────────────────────────────────────────────────
// A separate capability interface, not extra methods on AuthPort: hosts advertise capabilities
// (Apple keeps the magic link; the extension popup can't receive a redirect, so it verifies a
// 6-digit emailed code), and the Apple-shaped wiring + existing AuthPort mocks compile unchanged.
// Outcomes are structured unions — the UI branches on `kind` and shows its own calm copy; raw
// backend error text never reaches a surface (docs/solutions: structured-outcome-over-string).

/** Outcome of asking the backend to email a 6-digit sign-in code. */
export type RequestCodeOutcome =
  | { readonly kind: "sent" }
  /** Any Auth 429 on a send: GoTrue `over_email_send_rate_limit` (the per-email interval AND the
   * hourly email cap share this code), the per-IP sign-in limit, or a code-absent 429 (ISS-0060)
   * — the UI renders a wait state and locks the send affordance instead of inviting retries.
   * `retryAfterSeconds` is only present when the transport genuinely knows it: the review-signin
   * function returns one, and GoTrue's per-email interval states it in its 429 message (the one
   * number parsed from message text; classification never reads text). */
  | { readonly kind: "send-rate-limited"; readonly retryAfterSeconds?: number }
  /** Offline or any other backend failure — the UI shows one calm retry line. */
  | { readonly kind: "send-failed" };

/** Outcome of verifying an entered code. */
export type VerifyCodeOutcome =
  | { readonly kind: "verified"; readonly userId: string; readonly email?: string | null }
  /** Wrong or expired token — the server reports both as one error, so they share a kind. */
  | { readonly kind: "invalid-code" }
  /** Any Auth 429 on a verify — GoTrue `over_request_rate_limit` (per-IP verify throttle), also
   * when it arrives code-absent (ISS-0060): NOT a code attempt, and the UI
   * must not suggest "send a new code" during the lockout. Same `retryAfterSeconds` semantics as
   * send-rate-limited above. */
  | { readonly kind: "verify-rate-limited"; readonly retryAfterSeconds?: number }
  /** Offline / unexpected failure: the code may still be good, so this is not an attempt. */
  | { readonly kind: "verify-failed" };

export interface CodeAuthPort {
  /** Email a 6-digit one-time code (no redirect — the code IS the completion step). */
  requestCode(email: string): Promise<RequestCodeOutcome>;
  /** Exchange the emailed code for a session. */
  verifyCode(email: string, token: string): Promise<VerifyCodeOutcome>;
}

// ── Web checkout (plan U4/R3/R5) ──────────────────────────────────────────────────────────────────
// A separate capability interface, same shape decision as CodeAuthPort above: only web-purchasable
// hosts (the Chromium extension's background, U5/U6) wire it, so every existing BackendPort mock
// compiles unchanged and the Apple wiring never gains a web-checkout method to accidentally call
// (3.1.1 hygiene). The outcome union maps MECHANICALLY from the create-web-checkout HTTP status
// (200/409/401/everything-else) — never from matched error strings (docs/solutions:
// structured-outcome-over-cross-language-string).

/** Outcome of asking the backend for a Web Billing checkout URL. */
export type WebCheckoutOutcome =
  /** 200: open this RevenueCat-hosted checkout in a tab (the purchase happens there, R3). */
  | { readonly kind: "checkout-url"; readonly url: string; readonly operationId?: string }
  /** 409: this account already owns Pro — the cross-device restore case. A SUCCESS path: the
   * caller reconciles and the entitled transition fires the payoff; never an error toast (R5). */
  | { readonly kind: "already-entitled" }
  /** 401: the session died. Remedy is re-sign-in — never teardown, never a cache downgrade. */
  | { readonly kind: "auth-required" }
  /** 502 / network / anything else: checkout can't start right now — one calm retry line. */
  | { readonly kind: "unavailable"; readonly timedOut?: true; readonly operationId?: string };

export type WebCheckoutCompletion =
  | { readonly kind: "observed"; readonly operationId: string; readonly terminal: boolean; readonly accessObserved?: true }
  | { readonly kind: "auth-required" }
  | { readonly kind: "unavailable" };

export interface WebCheckoutSelection {
  readonly term: "monthly" | "yearly" | "lifetime";
  readonly amountMinor: number;
}

export interface WebCheckoutPort {
  readonly managedCheckout?: boolean;
  /** Ask the create-web-checkout Edge Function for a checkout URL for the signed-in user. */
  createWebCheckout(operationId?: string, selection?: WebCheckoutSelection): Promise<WebCheckoutOutcome>;
  /** Import/recover an owned QA operation. An acknowledgement is never a paid grant. */
  completeWebCheckout?(operationId: string): Promise<WebCheckoutCompletion>;
}

/** Transport outcome of invoking reconcile-entitlement, mapped MECHANICALLY by HTTP status like
 * WebCheckoutOutcome above: `ok` (2xx) | `auth-required` (401) | `unavailable` (network / 5xx /
 * anything else). The extension session (plan U5) needs the 401 branch — its remedy is re-sign-in,
 * never teardown and never a cache downgrade — and the throwing `reconcileEntitlement` on
 * BackendPort cannot surface it without matching error strings (docs/solutions:
 * structured-outcome-over-cross-language-string). */
export type ReconcileCallOutcome = "ok" | "auth-required" | "unavailable";

/** Status-aware reconcile capability. Same capability-interface shape decision as CodeAuthPort /
 * WebCheckoutPort above: only the extension background (U5/U6) wires it, so every existing
 * BackendPort mock compiles unchanged and SyncService keeps its throwing `reconcileEntitlement`. */
export interface CheckedReconcilePort {
  /** Invoke the reconcile-entitlement Edge Function, reporting the transport outcome by status. */
  reconcileEntitlementChecked(): Promise<ReconcileCallOutcome>;
}

export type EntitlementRead = "entitled" | "not-entitled" | "unknown";

export interface BackendPort {
  /** Explicit internal rollout capability; false/absent keeps existing V2 transport. */
  readonly modernSettingsEnabled?: boolean;
  readCanonicalSettings?(): Promise<CanonicalSettingsEnvelope>;
  writeSettingsOperation?(request: UntrustedSettingsOperationRequest): Promise<CanonicalSettingsEnvelope>;
  /** Advisory invalidation only; canonical settings still require an authenticated read. */
  subscribeToSettingsChanges?(
    userId: string,
    onChange: () => void,
    onStatus?: (status: "subscribed" | "disconnected" | "error") => void,
  ): () => void;
  /** Invoke the reconcile-entitlement Edge Function for the signed-in user (self-heals webhooks). */
  reconcileEntitlement(): Promise<void>;
  /** Read the signed-in user's Still Pro entitlement (DB column `still_sync`). Offline/error
   * returns unknown. */
  readEntitlement(): Promise<EntitlementRead>;
  /** Read the signed-in user's cloud settings, or null if none stored yet. */
  readProfile(): Promise<SyncedSettingsEnvelope | null>;
  /** Write the signed-in user's cloud settings through the server-authoritative RPC. */
  writeProfile(settings: StillSettings, writeId: string): Promise<SyncedSettingsEnvelope>;
  /** Subscribe to the signed-in user's own profile row. */
  subscribeToProfile(
    userId: string,
    onEnvelope: (envelope: SyncedSettingsEnvelope) => void,
    onStatus?: (status: "subscribed" | "disconnected" | "error") => void,
  ): () => void;
  /** Delete the signed-in user's account (App Store Guideline 5.1.1 / GDPR). The subject is derived
   * from the verified session JWT server-side; cascades profile + entitlement. Throws on failure. */
  deleteAccount(): Promise<AccountDeletionResult | void>;
}
