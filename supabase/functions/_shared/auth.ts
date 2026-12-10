import { type ExpectedClaims, verifyJwt } from "./jwt.ts";
import { jsonResponse, optionsResponse } from "./store.ts";
import { isUuid } from "./types.ts";

// The ONE authenticated-request preamble for every browser/app-called Still function. This is the
// whole trust boundary (KTD5 IDOR defense): the subject UUID comes ONLY from the verified JWT —
// never the request body — so a user can act only on their own rows. It was previously copy-pasted
// across all four handlers; consolidating it means the gate is tested once and every future
// authenticated function inherits the exact same hardening (OPTIONS preflight, POST-only, Bearer
// shape, HS256/ES256 verification, defense-in-depth claim checks, UUID subject).

/** The auth slice every authenticated function's Deps must carry (spread into per-handler Deps). */
export interface AuthDeps {
  /** HS256 symmetric secret (local Supabase). Empty on hosted, where tokens are ES256. */
  readonly jwtSecret: string;
  /** JWKS endpoint for ES256 verification on the hosted project. */
  readonly jwksUrl?: string;
  /** Expected iss/aud/role for the authenticated user token (defense in depth). */
  readonly expected?: ExpectedClaims;
}

/** The live account lookup at the sign-in service's /auth/v1/user. */
export interface ConfirmedAccountPort {
  confirmed(token: string, holder: string): Promise<boolean>;
}

/** Token verification settings and the live lookup. */
export type AccountConfirmationDeps = AuthDeps & { readonly accounts?: ConfirmedAccountPort };

/** A bearer token and the subject it must belong to. */
export interface FenceSubject {
  readonly token: string;
  readonly holder: string;
}

/** A separate route requirement, such as sandbox membership. */
export type RouteGate = () => Promise<boolean>;

export interface AccountFence {
  /** Live confirmation, holder first. Never throws. */
  readonly confirm: () => Promise<boolean>;
  /** Recheck the latest result and deadline without I/O. */
  readonly current: () => boolean;
  /** Live confirmation, route gate, then a deadline check. Gate errors propagate. */
  readonly grant: () => Promise<boolean>;
  /** Reuse confirmation before a step that writes nothing lasting. Gate errors propagate. */
  readonly grantReusing: () => Promise<boolean>;
}

/** Current confirmed account authority, with the verified deadline retained across live Auth.
 * Membership remains a separate route/SQL gate; this helper never grants purchase rights. */
export async function confirmedAccountExpiry(token: string, holder: string,
  deps: AccountConfirmationDeps,
): Promise<number | null> {
  try {
    if (!isUuid(holder)) return null;
    const claims = await verifyJwt(token, { hs256Secret: deps.jwtSecret, jwksUrl: deps.jwksUrl, expected: deps.expected });
    if (!(claims && claims.sub === holder && claims.role === "authenticated" && claims.aud === "authenticated" &&
      claims.is_anonymous !== true && typeof claims.exp === "number" && Number.isFinite(claims.exp) &&
      claims.exp * 1000 > Date.now() && deps.accounts)) return null;
    const expiresAt = claims.exp * 1000;
    return await deps.accounts.confirmed(token, holder) && expiresAt > Date.now() ? expiresAt : null;
  } catch { return null; }
}

/** Request-local live confirmation. A fresh result replaces the previous deadline. */
export function accountFence(
  deps: AccountConfirmationDeps,
  subject: FenceSubject,
  gate: RouteGate = () => Promise.resolve(true),
): AccountFence {
  let deadline = 0;
  const current = () => deadline > Date.now();
  const confirm = async () => {
    try { deadline = await confirmedAccountExpiry(subject.token, subject.holder, deps) ?? 0; }
    catch { deadline = 0; }
    return current();
  };
  return Object.freeze({
    confirm,
    current,
    grant: async () => await confirm() && await gate() && current(),
    grantReusing: async () => current() && await gate() && current(),
  });
}

/** On a transfer the source is checked only after the holder confirms. */
export function pairedFence(holder: AccountFence, source: AccountFence): AccountFence {
  const confirm = async () => await holder.confirm() && await source.confirm();
  const current = () => holder.current() && source.current();
  return Object.freeze({
    confirm,
    current,
    grant: async () => await confirm() && current(),
    grantReusing: () => Promise.resolve(current()),
  });
}

/** Add a grant condition after the base fence's own route gate. */
export function narrowFence(base: AccountFence, gate: RouteGate): AccountFence {
  return Object.freeze({
    confirm: base.confirm,
    current: base.current,
    grant: async () => await base.grant() && await gate() && base.current(),
    grantReusing: async () => await base.grantReusing() && await gate() && base.current(),
  });
}

/** No account bearer: nothing to confirm, and never grants an account right. */
export const refusingFence: AccountFence = Object.freeze({
  confirm: () => Promise.resolve(true),
  current: () => true,
  grant: () => Promise.resolve(false),
  grantReusing: () => Promise.resolve(false),
});

/** Production reconcile trusts the verified token alone. It restores only rights already recorded
 * for the subject and skips the sales gate so historical entitlements restore. A deleted or
 * banned account can refresh its proofs until its token expires. Adding a live lookup would add a
 * round trip to every sign-in and is a separate owner decision. */
export const tokenOnlyFence: AccountFence = Object.freeze({
  confirm: () => Promise.resolve(true),
  current: () => true,
  grant: () => Promise.resolve(true),
  grantReusing: () => Promise.resolve(true),
});

/**
 * Run the shared gate, then hand the VERIFIED subject UUID to the handler body. Responses:
 * OPTIONS → 204 preflight; non-POST → 405; missing/invalid/foreign token or non-UUID subject →
 * 401 — all before the body runs. The body receives only what the gate proved.
 */
export async function withAuthenticatedUser(
  req: Request,
  auth: AuthDeps,
  body: (userId: string, req: Request) => Promise<Response>,
): Promise<Response> {
  if (req.method === "OPTIONS") return optionsResponse();
  if (req.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" });

  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  if (!match) return jsonResponse(401, { error: "unauthorized" });

  const claims = await verifyJwt(match[1]!, {
    hs256Secret: auth.jwtSecret,
    jwksUrl: auth.jwksUrl,
    expected: auth.expected,
  });
  if (!claims || !isUuid(claims.sub)) return jsonResponse(401, { error: "unauthorized" });

  try {
    return await body(claims.sub, req);
  } catch (error) {
    // An uncaught body throw (Postgres/RevenueCat down) would otherwise become the platform's
    // default 500 WITHOUT the CORS headers — a browser caller can't even read the status then, so
    // backend-error looks identical to offline. Catch here so every gated function inherits a
    // CORS-carrying, non-leaking 500. The log gets a coarse category only: a raw driver or GoTrue
    // error can echo the account id (a Postgres key detail, for example) or an email.
    console.error("authenticated handler failed", { reason: failureCategory(error) });
    return jsonResponse(500, { error: "internal" });
  }
}

/** An error class name: letters only (AuthApiError, PostgresError). */
const SAFE_NAME = /^[A-Z][A-Za-z]{0,39}$/;
/** A SQLSTATE (23503), a PostgREST code (PGRST116), or a snake_case code made of letter words with
 * at most one short trailing segment (settings_unavailable, user_not_found, http_5xx). */
const SAFE_CODE = /^(?:[0-9A-Z]{5}|PGRST[0-9]{3}|[a-z]+(?:_[a-z]+){0,5}(?:_[a-z0-9]{1,4})?)$/;

/**
 * A loggable category for a thrown value, built only from fields with a fixed vocabulary: the
 * error class name, an HTTP status and a provider/SQLSTATE code, each kept only when it matches a
 * narrow pattern (no `-`, `@`, `.`, spaces or long digit runs, so no UUID, email, URL, hex id or
 * free text can pass). Never the message.
 */
export function failureCategory(error: unknown): string {
  if (typeof error !== "object" || error === null) return "unknown";
  const e = error as { name?: unknown; status?: unknown; code?: unknown; reason?: unknown };
  const parts: string[] = [];
  if (typeof e.name === "string" && SAFE_NAME.test(e.name)) parts.push(e.name);
  if (typeof e.reason === "string" && e.reason.length <= 40 && SAFE_CODE.test(e.reason)) parts.push(e.reason);
  if (typeof e.status === "number" && Number.isInteger(e.status) && e.status >= 100 && e.status <= 599) {
    parts.push(`status_${e.status}`);
  }
  if (typeof e.code === "string" && e.code.length <= 40 && SAFE_CODE.test(e.code)) parts.push(`code_${e.code}`);
  return parts.length > 0 ? parts.join(":") : "unknown";
}
