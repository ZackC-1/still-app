import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createSupabaseTrialStarter } from "../start-trial.js";

const accountId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const session = { user: { id: accountId }, access_token: "test-bearer" };
function fixture() {
  const getSession = vi.fn().mockResolvedValue({ data: { session }, error: null });
  const getClaims = vi.fn().mockResolvedValue({ data: { claims: { sub: accountId, session_id: sessionId } }, error: null });
  const invoke = vi.fn().mockResolvedValue({ data: null, error: { context: Response.json({ error: "already_used" }, { status: 409 }) } });
  const client = { auth: { getSession, getClaims }, functions: { invoke } } as unknown as SupabaseClient;
  const start = createSupabaseTrialStarter({ client, trust: { environment: "production", keys: [] },
    surface: "firefox_desktop", routeProfile: "production", build: "3.2.0", epoch: () => 1, install: vi.fn() });
  return { getSession, getClaims, invoke, start };
}

describe("Supabase trial adapter", () => {
  it("binds the request to the verified bearer and supplies only build admission facts", async () => {
    const t = fixture();
    expect(await t.start({ accountId })).toEqual({ status: "failed", reason: "already_used" });
    expect(t.getClaims).toHaveBeenCalledWith("test-bearer");
    expect(t.invoke).toHaveBeenCalledExactlyOnceWith("start-trial", {
      body: { access_schema: 2, surface: "firefox_desktop", build: "3.2.0" },
      headers: { Authorization: "Bearer test-bearer" }, signal: expect.any(AbortSignal),
    });
  });

  it("cannot send with mismatched, missing or unverified claims", async () => {
    for (const claims of [{ sub: sessionId, session_id: sessionId }, { sub: accountId }, { sub: accountId, session_id: "invalid" }, null]) {
      const t = fixture();
      t.getClaims.mockResolvedValueOnce(claims ? { data: { claims } } : { error: new Error("unverified"), data: null });
      expect(await t.start({ accountId })).toEqual({ status: "stale" });
      expect(t.invoke).not.toHaveBeenCalled();
    }
  });

  it("drops a bearer changed during claims verification before sending any grant", async () => {
    const t = fixture();
    t.getSession.mockResolvedValueOnce({ data: { session } }).mockResolvedValueOnce({ data: { session: { ...session, access_token: "replaced" } } });
    expect(await t.start({ accountId })).toEqual({ status: "stale" });
    expect(t.invoke).not.toHaveBeenCalled();
  });
});
