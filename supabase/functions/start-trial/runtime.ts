import { withAuthenticatedUser } from "../_shared/auth.ts";
import { authenticatedClaims } from "../_shared/jwt.ts";
import { createWriterSql } from "../_shared/pg-store.ts";
import { jsonResponse } from "../_shared/store.ts";
import { PgPolicyReader } from "../product-policy/pg-policy-reader.ts";

type Read = (name: string) => string | undefined;

export function trialPolicy(read: Read): PgPolicyReader | null {
  try {
    const url = new URL(read("PRODUCT_POLICY_READER_DB_URL") ?? "");
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.password ||
      url.pathname.length <= 1 || url.hash || decodeURIComponent(url.username) !== "still_policy_reader") return null;
    return new PgPolicyReader(createWriterSql(url.href));
  } catch { return null; }
}

export function unavailableTrial(req: Request, read: Read): Promise<Response> {
  const url = read("SUPABASE_URL")?.replace(/\/$/, "");
  return withAuthenticatedUser(req, {
    jwtSecret: read("SUPABASE_JWT_SECRET") ?? "", expected: authenticatedClaims(url || undefined),
    jwksUrl: url ? `${url}/auth/v1/.well-known/jwks.json` : undefined,
  }, () => Promise.resolve(jsonResponse(403, { error: "not_available" })));
}
