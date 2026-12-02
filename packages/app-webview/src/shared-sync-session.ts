import type { SupportedStorage } from "@supabase/supabase-js";
import type { SharedSyncSessionMessage } from "@still/core/native";

type Port = (message: SharedSyncSessionMessage) => Promise<Record<string, unknown> | null>;
interface Snapshot { revision: string | null; session: string | null }

function sameLogin(left: string | null, right: string | null): boolean {
  if (!left || !right) return left === right;
  const login = (raw: string): string | undefined => {
    try {
      const session = JSON.parse(raw);
      const claims = JSON.parse(atob(session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (typeof claims.sub === "string" && typeof claims.session_id === "string")
        return JSON.stringify([claims.sub, claims.session_id]);
    } catch { /* Unrecognised data cannot replace a newer session. */ }
    return undefined;
  };
  const a = login(left);
  return a !== undefined && a === login(right);
}

/** The app keeps its normal SDK and auxiliary storage keys. A shared session is renewed
 * by native only. Every host replacement names the revision it observed, including sign-out. */
export function sharedSyncSession(url: string, profile: string, legacy: SupportedStorage, port: Port, fetcher: typeof fetch) {
  const origin = new URL(url).origin;
  const key = `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
  let supported: boolean | undefined;
  let latest: Snapshot | undefined;
  // Supabase compares storage immediately before and after its refresh HTTP call, then
  // writes the returned session. Native has already persisted that rotation for crash safety.
  let sdkRenewal: { previous: string; committed: Snapshot } | undefined;
  const call = (operation: SharedSyncSessionMessage["operation"], fields: { revision?: string | null; session?: string } = {}) =>
    port({ kind: "sharedSyncSession", origin, profile, operation, ...fields });
  const snapshot = (reply: Record<string, unknown> | null): Snapshot => {
    if (reply?.status !== "ready" || (reply.revision !== null && typeof reply.revision !== "string") ||
        (reply.session !== null && typeof reply.session !== "string")) throw new TypeError("Shared sign-in is temporarily unavailable");
    return { revision: reply.revision, session: reply.session };
  };
  async function read(): Promise<Snapshot | undefined> {
    if (supported === false) return undefined;
    const reply = await call("read");
    if (reply?.status === "unsupported") { supported = false; return undefined; }
    supported = true;
    const current = snapshot(reply);
    if (current.revision === null) {
      const old = await legacy.getItem(key);
      if (old) {
        const saved = await call("write", { revision: null, session: old });
        if (saved?.status === "conflict") return read();
        if (saved?.status === "invalid") {
          // Let the original SDK repair or discard legacy data it can no longer use.
          // A later launch can migrate the repaired session.
          supported = false;
          return undefined;
        }
        snapshot(saved);
        // Read back the saved credential (which the SDK can then renew) before removing its old copy.
        latest = snapshot(await call("read"));
        await legacy.removeItem(key);
        return latest;
      }
    }
    if (current.revision !== null && await legacy.getItem(key) !== null) await legacy.removeItem(key);
    latest = current;
    return current;
  }
  async function change(session: string | null) {
    sdkRenewal = undefined;
    const before = latest ?? await read();
    if (!before) {
      if (session === null) await legacy.removeItem(key);
      else await legacy.setItem(key, session);
      return;
    }
    const write = (revision: string | null) => call(session === null ? "remove" : "write",
      { revision, ...(session === null ? {} : { session }) });
    let reply = await write(before.revision);
    if (reply?.status === "conflict") {
      const fresh = snapshot(await call("read"));
      latest = fresh;
      if (!sameLogin(fresh.session, before.session)) throw new TypeError("Sign-in changed during the operation");
      // An SDK update to the old access token cannot rewind a renewal by the popup.
      if (session !== null && sameLogin(session, before.session)) return;
      reply = await write(fresh.revision);
    }
    latest = snapshot(reply);
    await legacy.removeItem(key);
  }
  const storage: SupportedStorage = {
    getItem: async name => {
      if (name !== key) return legacy.getItem(name);
      const current = await read();
      const renewal = sdkRenewal;
      sdkRenewal = undefined;
      if (renewal && current && current.revision === renewal.committed.revision && current.session === renewal.committed.session)
        return renewal.previous;
      return current ? current.session : legacy.getItem(name);
    },
    setItem: (name, value) => name === key ? change(value) : legacy.setItem(name, value),
    removeItem: name => name === key ? change(null) : legacy.removeItem(name),
  };
  const wrappedFetch: typeof fetch = async (input, init) => {
    const endpoint = new URL(input instanceof Request ? input.url : String(input), origin);
    if (endpoint.origin === origin && endpoint.pathname === "/auth/v1/token" && endpoint.searchParams.get("grant_type") === "refresh_token") {
      const before = latest ?? await read();
      if (!before) return fetcher(input, init);
      // The SDK can enqueue a refresh before a different login becomes current.
      const payload = init?.body ?? (input instanceof Request ? await input.clone().text() : null);
      if (!before.session || typeof payload !== "string" ||
          JSON.parse(payload).refresh_token !== JSON.parse(before.session).refresh_token)
        throw new TypeError("Sign-in changed during renewal");
      const current = snapshot(await call("renew", { revision: before.revision }));
      latest = current;
      if (!current.session || !sameLogin(current.session, before.session))
        throw new TypeError("Shared sign-in is unavailable");
      sdkRenewal = { previous: before.session, committed: current };
      return new Response(current.session, {status: 200, headers: {"Content-Type": "application/json"}});
    }
    return fetcher(input, init);
  };
  return { storage, fetch: wrappedFetch };
}
