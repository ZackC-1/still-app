// Per-request step timing for the checkout routes (#612). The summary carries fixed step names,
// call counts and whole milliseconds only: no account, operation, session, token, address or
// provider identifier can reach it, because nothing from a request or a response is read here.

export interface StepTotals { readonly n: number; readonly ms: number }
export interface StepTimer {
  /** Run one awaited step and add its duration to the named total. */
  time<T>(step: string, run: () => Promise<T>): Promise<T>;
  summary(status: number): { readonly event: "checkout_timing"; readonly status: number; readonly total_ms: number; readonly steps: Record<string, StepTotals> };
}

export function createStepTimer(now: () => number = () => performance.now()): StepTimer {
  const started = now();
  const steps: Record<string, { n: number; ms: number }> = {};
  const add = (step: string, ms: number) => {
    const total = steps[step] ??= { n: 0, ms: 0 };
    total.n++; total.ms += ms;
  };
  return {
    async time(step, run) {
      const begun = now();
      try { return await run(); } finally { add(step, now() - begun); }
    },
    summary(status) {
      const rounded: Record<string, StepTotals> = {};
      for (const [step, total] of Object.entries(steps)) rounded[step] = { n: total.n, ms: Math.round(total.ms) };
      return { event: "checkout_timing", status, total_ms: Math.round(now() - started), steps: rounded };
    },
  };
}

/**
 * The same port with the listed methods timed under fixed step names. Every other member is passed
 * through unchanged, and methods always run against the original object, so a port that keeps
 * private state behaves exactly as before.
 */
export function timedPort<T extends object>(timer: StepTimer, target: T, steps: Partial<Record<keyof T & string, string>>): T {
  return new Proxy(target, {
    get(original, property) {
      const value = Reflect.get(original, property, original);
      if (typeof value !== "function") return value;
      const step = typeof property === "string" ? (steps as Record<string, string | undefined>)[property] : undefined;
      if (!step) return value.bind(original);
      return (...args: unknown[]) => timer.time(step, () => Promise.resolve(value.apply(original, args)));
    },
  });
}
