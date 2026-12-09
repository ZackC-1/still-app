// Per-request step timing for the checkout routes (#612). The summary carries fixed step names,
// call counts and whole milliseconds only: no account, operation, session, token, address or
// provider identifier can reach it, because nothing from a request or a response is read here.
//
// `steps` holds only top-level steps. They never overlap, so their total never exceeds `total_ms`.
// A step that starts while another is running (a lookup inside the existing-purchase check, or two
// lookups run together) is counted under `inner` instead, where durations may overlap.

export interface StepTotals { readonly n: number; readonly ms: number }
export interface TimingSummary {
  readonly event: "checkout_timing";
  readonly status: number;
  /** True when this request is the first one this function instance has served (a cold start). */
  readonly first_request: boolean;
  readonly total_ms: number;
  readonly steps: Record<string, StepTotals>;
  readonly inner: Record<string, StepTotals>;
}
export interface StepTimer {
  /** Run one awaited step and add its duration to the named total. */
  time<T>(step: string, run: () => Promise<T>): Promise<T>;
  /** Add a top-level step measured elsewhere (from `startedAt`, a reading of the same clock, until now). */
  record(step: string, startedAt: number): void;
  readonly now: () => number;
  summary(status: number): TimingSummary;
}

export function createStepTimer(firstRequest: boolean, now: () => number = () => performance.now()): StepTimer {
  const started = now();
  const steps: Record<string, { n: number; ms: number }> = {};
  const inner: Record<string, { n: number; ms: number }> = {};
  let running = 0;
  const add = (into: typeof steps, step: string, ms: number) => {
    const total = into[step] ??= { n: 0, ms: 0 };
    total.n++; total.ms += ms;
  };
  const whole = (from: typeof steps, round: (ms: number) => number) => {
    const out: Record<string, StepTotals> = {};
    for (const [step, total] of Object.entries(from)) out[step] = { n: total.n, ms: round(total.ms) };
    return out;
  };
  return {
    now,
    async time(step, run) {
      const into = running > 0 ? inner : steps;
      const begun = now();
      running++;
      try { return await run(); } finally { running--; add(into, step, now() - begun); }
    },
    record(step, startedAt) { add(running > 0 ? inner : steps, step, now() - startedAt); },
    summary(status) {
      // Top-level steps are rounded down, so their whole-millisecond sum stays within total_ms.
      return { event: "checkout_timing", status, first_request: firstRequest, total_ms: Math.round(now() - started),
        steps: whole(steps, Math.floor), inner: whole(inner, Math.round) };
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
