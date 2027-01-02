import { type AuthDeps, withAuthenticatedUser } from "../_shared/auth.ts";
import { jsonResponse } from "../_shared/store.ts";
import type { ExportStore } from "../_shared/user-store.ts";

// In-app data export (App Store 5.1.1 / GDPR). Returns ONLY the caller's data, keyed off the
// verified JWT subject (the shared withAuthenticatedUser gate). The Apple purchase record persists
// with Apple/RevenueCat (restore re-links).

export function handleExport(req: Request, deps: AuthDeps & { readonly store: ExportStore }): Promise<Response> {
  return withAuthenticatedUser(req, deps, async (userId) => {
    const [profile, entitlement, rights] = await Promise.all([
      deps.store.getProfile(userId),
      deps.store.getEntitlement(userId),
      deps.store.getRights(userId),
    ]);
    return jsonResponse(200, { user_id: userId, profile, entitlement, rights });
  });
}
