import type { SupabaseClient } from "@supabase/supabase-js";
import { createTrialStarter, type TrialStarterDeps } from "../entitlement/start-trial.js";
import { isAccessUUID } from "../entitlement/account-access-transport.js";

/** Pin the POST to the very bearer whose subject and session the SDK verified. In particular,
 * a sign-out between getClaims and invoke must never issue the grant to the next account. */
export function createSupabaseTrialStarter({ client, ...deps }: Omit<TrialStarterDeps, "readSession" | "invoke"> & {
  readonly client: SupabaseClient;
}) {
  return createTrialStarter({
    ...deps,
    async readSession() {
      const before = await client.auth.getSession();
      const session = before.data.session;
      if (before.error || !session) return null;
      const { data, error } = await client.auth.getClaims(session.access_token);
      const sessionId: unknown = data?.claims.session_id;
      if (error || data?.claims.sub !== session.user.id || !isAccessUUID(sessionId)) return null;
      const after = await client.auth.getSession();
      if (after.error || after.data.session?.access_token !== session.access_token || after.data.session.user.id !== session.user.id) return null;
      return { userId: session.user.id, sessionId, accessToken: session.access_token };
    },
    invoke: (name, options) => client.functions.invoke(name, options),
  });
}
