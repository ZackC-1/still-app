/** Presentation only. A different trial has a different end. No account or usage identity is saved. */
export function createTrialDismissal(persistence: { read(): string | null; write(value: string): void }) {
  let local: string | null = null;
  const valid = (value: number) => Number.isSafeInteger(value) && value > 0;
  return {
    dismiss(endsAt: number): void {
      if (!valid(endsAt)) return;
      local = String(endsAt);
      try { persistence.write(local); } catch { /* Keep this screen dismissed if storage is unavailable. */ }
    },
    dismissed(endsAt: number): boolean {
      if (!valid(endsAt)) return false;
      const expected = String(endsAt);
      if (local === expected) return true;
      try { return persistence.read() === expected; } catch { return false; }
    },
  };
}
