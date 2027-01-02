/** The worker owns the native request after the page closes. An edit arriving during
 * a read or upload gets one trailing exchange against the latest committed settings. */
export function popupSyncListener(extensionId: string, pages: readonly string[], sync: () => Promise<unknown>, reconcile: () => Promise<unknown>) {
  let flight: Promise<void> | null = null;
  let requested = false;
  async function drain() {
    try {
      while (requested) {
        requested = false;
        try { await sync(); } catch { /* Local pending entries retry on the next popup use. */ }
        try { await reconcile(); } catch { /* The App Group remains authoritative. */ }
      }
    } finally {
      flight = null;
    }
  }
  return (message: unknown, sender: { id?: string; url?: string }, reply: (value: unknown) => void): boolean => {
    if (!message || typeof message !== "object" || (message as {kind?: unknown}).kind !== "popupSettingsSync" ||
        sender.id !== extensionId || !sender.url || !pages.includes(sender.url.split(/[?#]/, 1)[0]!)) return false;
    requested = true;
    if (!flight) flight = drain();
    void flight.then(() => reply({ done: true }), () => reply({ done: false }));
    return true;
  };
}
