# 0006. Sync Safari settings when a person uses Still

The signed-in Safari popup can send a pending settings edit while the containing app is closed. It reads remote settings when opened. Opening Still also syncs. An offline edit remains in the existing App Group queue until one of those actions succeeds. An existing customer opens the updated app once to share its current sign-in.

The containing app owns sign-in, sign-out and account switching. Its bundled main frame migrates the existing session into a device-only shared Keychain item partitioned by backend and route profile. An App Group installation marker prevents a reinstall from recovering a previous installation’s Keychain session. Both processes renew through native code. A short-lived claim and conditional Keychain update fence a renewal against sign-out, a replacement login and another process completing first. The original session storage is cleared after native readback.

A message from a Still popup or settings page asks the worker for one native exchange. The native handler reads the signed backend configuration, verifies the account, selects pending operations from the validated App Group record and applies the authenticated reply with the existing atomic writer. The extension receives a completion flag. It has no session getter or setter. Supported-site loads continue to reconcile local settings only. Closing the popup leaves the request with the worker.

This reuses the account settings endpoint, receipts, ownership rules and field ordering. It adds a native HTTP client to the sandboxed Mac extension and a shared Keychain group for the two Apple targets. No database migration is required.
