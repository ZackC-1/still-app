import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountOfferFacts } from "@still/shared-types";
import snapshots from "../../../../../tests/access-proof/benefit-snapshots.json";
import vectors from "../../../../../tests/access-proof/vectors.json";
import { offerState, proOfferState } from "../../ui/v3/pro-access-verdict.js";
import { createAccountAccessReconciler } from "../account-access-transport.js";
import { accessCapabilities, parseBenefitAccessSnapshot, resolveAccessSnapshot } from "../access-policy.js";
import { type AccessTrust, verifyAccessProof } from "../access-proof.js";
import { EMPTY_ACCESS_RECORD, mutateAccessRecord } from "../access-record.js";
import { EntitlementCache } from "../cache.js";

const day = 86_400_000;
const start = vectors.verifiedAt, end = start + 12 * day;
const trust: AccessTrust = { environment: "sandbox", keys: [{ kid: "synthetic-access",
  publicKeyHex: vectors.publicKeyHex, purpose: "access", environment: "sandbox" }] };
const session = { userId: vectors.account, sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
const context = { session, paidMode: true, supported: accessCapabilities({ paidMode: true }),
  evidenceStatus: "unknown" as const, localRights: new Set([vectors.localRight]) };
const offer: AccountOfferFacts = { trial: "never", subscription: null, apple_backup_trial_enabled: false };
const subscription = { store: "apple", term: "yearly", expires_at: end, auto_renew: true, billing_retry: false } as const;
const trial = { term: "trial", endsAt: end } as const;
const plan = { term: "subscription", endsAt: end } as const;
const lifetime = { term: "lifetime", endsAt: null } as const;

async function installed(...names: string[]) {
  let record = (await mutateAccessRecord(EMPTY_ACCESS_RECORD, { kind: "session", session }, trust)).record;
  for (const name of names) {
    const result = await verifyAccessProof(vectors.vectors.find(v => v.name === name)!.envelope, trust);
    if (result.status !== "verified") throw new Error(name);
    record = (await mutateAccessRecord(record, { kind: "install", generation: record.generation,
      proof: result.proof, issuerNow: start, wall: start, localRights: context.localRights }, trust)).record;
  }
  return async (wall: number, scope = context) => {
    const next = await mutateAccessRecord(record, { kind: "observe", observation: { wall } }, trust);
    record = next.record;
    return resolveAccessSnapshot(record, next.evidence, scope);
  };
}

afterEach(() => vi.useRealTimers());

describe("the Still Pro offer", () => {
  it("gives lifetime priority on either side and keeps a renewal reminder until billing stops", () => {
    for (const [a,b] of [[plan,lifetime],[lifetime,plan]] as const) {
      expect(offerState(a,b,{ ...offer, subscription },start)).toEqual({ state:"owned_lifetime", renewalReminder:true, subscription });
      expect(offerState(a,b,{ ...offer, subscription:{ ...subscription, auto_renew:false } },start)).toMatchObject({ renewalReminder:false });
    }
    expect(offerState(trial,plan,offer,start).state).toBe("subscribed");
    expect(offerState(plan,trial,offer,start).state).toBe("subscribed");
    expect(offerState("signed_out",lifetime,{ ...offer, subscription },start)).toMatchObject({ state:"owned_lifetime", renewalReminder:false });
  });

  it("shows the end date, changes on day 27 and handles the last partial day", () => {
    const endsAt = new Date(2027,0,9,12).getTime();
    const at = (remaining: number) => offerState({ term:"trial", endsAt },null,offer,endsAt - remaining);
    expect(at(18 * day)).toMatchObject({ state:"trial_active", daysLeft:18, statusLine:"18 days left, ends 9 Jan" });
    expect(at(4 * day + 1).state).toBe("trial_active");
    expect(at(4 * day)).toMatchObject({ state:"trial_ending", daysLeft:4 });
    expect(at(2 * day)).toMatchObject({ state:"trial_ending", daysLeft:2 });
    expect(at(1)).toMatchObject({ state:"trial_ending", daysLeft:1, statusLine:"1 day left, ends 9 Jan" });
    expect(at(0).state).toBe("trial_ended");
  });

  it("requires confirmed absence and eligibility before offering a trial", () => {
    expect(offerState("signed_out",null,undefined,start).state).toBe("trial_available_signed_out");
    expect(offerState(null,null,offer,start).state).toBe("trial_available");
    expect(offerState(null,null,undefined,start).state).toBe("unknown");
    expect(offerState(null,null,{ ...offer, trial:"running" },start).state).toBe("unknown");
    expect(offerState("unknown",null,offer,start).state).toBe("unknown");
    expect(offerState(null,"unknown",offer,start).state).toBe("unknown");
    for (const reason of ["used","unavailable"] as const) {
      expect(offerState(null,null,{ ...offer, trial:reason },start)).toEqual({ state:"plans_only", reason });
    }
  });

  it("never concludes a subscription ended solely because its verification deadline passed", () => {
    expect(offerState(plan,null,undefined,end).state).toBe("unknown");
    expect(offerState(plan,null,{ ...offer, subscription },end).state).toBe("unknown");
    expect(offerState(plan,null,{ ...offer, subscription:{...subscription, auto_renew:false} },end).state).toBe("plan_ended");
    expect(offerState(plan,null,offer,end).state).toBe("plan_ended");
    expect(offerState(null,null,{ ...offer, subscription },start).state).toBe("unknown");
  });
});

describe("scoped access snapshots", () => {
  it("decodes the literal StillKit snapshots without changing explicit nulls", () => {
    for (const wire of snapshots) expect(parseBenefitAccessSnapshot(wire)).toEqual(wire);
    const [life, current, , , ended] = snapshots.map(parseBenefitAccessSnapshot);
    expect(proOfferState(life!,life!.accountHoldsProFor,start).state).toBe("owned_lifetime");
    expect(proOfferState(current!,session.userId,start).state).toBe("unknown");
    expect(proOfferState(ended!,session.userId,ended!.endsAt!).state).toBe("trial_ended");
    expect(proOfferState(ended!,null,ended!.endsAt!).state).toBe("unknown");
  });
  it("rejects malformed display terms, ends, and unrecognised fields", () => {
    const { term: _term, endsAt: _end, ...legacy } = snapshots[1]!;
    expect(parseBenefitAccessSnapshot(legacy).term).toBeUndefined();
    for (const fields of [{ term:"trial" },{ endsAt:end },{ term:"yearly",endsAt:end },{ term:"trial",endsAt:null },
      { term:"trial",endsAt:-1 },{ term:"lifetime",endsAt:end },{ term:null,endsAt:null,owner:true },{ offer:{ trial:"never" } }]) {
      expect(() => parseBenefitAccessSnapshot({ ...legacy, ...fields })).toThrow();
    }
  });
  it("uses verified scoped proofs, preserves legacy lifetime and ignores unrelated sessions", async () => {
    const read = await installed("trial-account-12-days","subscription-apple-local","paid-account");
    expect(await read(start)).toMatchObject({ term:"lifetime", endsAt:null });
    const other = { ...context, session:{ ...session, sessionId:vectors.account } };
    expect(await read(start,other)).toMatchObject({ term:"subscription", endsAt:end });
    expect(await read(start,{ ...other, localRights:new Set<string>() })).toMatchObject({ term:null, endsAt:null });
    expect(await read(start,{ ...context, paidMode:false })).toMatchObject({ term:null, endsAt:null });
  });
  it("never interprets a paused clock as an expired or valid trial", async () => {
    const read = await installed("trial-account-12-days");
    await read(start + 10);
    expect(await read(start)).toMatchObject({ term:null, endsAt:null });
    expect(await read(end)).toMatchObject({ term:null, endsAt:null });
  });
  it("notifies an open page on day 27 even when both observations have the same TTL", async () => {
    const read = await installed("trial-account-12-days");
    vi.useFakeTimers({ toFake:["Date","setTimeout","clearTimeout"] });
    vi.setSystemTime(end - 4 * day - 60_000);
    const cache = new EntitlementCache({
      get: async () => null, set: async () => {}, subscribe: () => () => {},
      observeBenefits: () => read(Date.now()),
    }, { access:context });
    const stop = cache.watch();
    try {
      const before = await cache.refreshAccess();
      expect(proOfferState(before,session.userId,Date.now()).state).toBe("trial_active");
      const updates = vi.fn();
      cache.subscribeAccess(snapshot => updates(proOfferState(snapshot,session.userId,Date.now()).state));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(updates).toHaveBeenCalledWith("trial_ending"));
      expect(cache.currentAccessSnapshot()).toEqual(before);
    } finally { stop(); }
  });
  it("refreshes an open page at the warning boundary and exact trial expiry, leaving free blocking on", async () => {
    const read = await installed("trial-account-12-days");
    expect((await read(end - 4 * day - 150)).refreshAfterMs).toBe(150);
    vi.useFakeTimers({ toFake:["Date","setTimeout","clearTimeout"] });
    vi.setSystemTime(end - 300);
    const cache = new EntitlementCache({
      get: async () => null, set: async () => {}, subscribe: () => () => {},
      observeBenefits: () => read(Date.now()),
    }, { access:context });
    const stop = cache.watch();
    const updates = vi.fn();
    cache.subscribeAccess(updates);
    try {
      const before = await cache.refreshAccess();
      expect(before.refreshAfterMs).toBe(300);
      expect(before.states["youtube.comments"]).toBe("purchased");
      expect(proOfferState(before,session.userId,Date.now()).state).toBe("trial_ending");
      updates.mockClear();
      await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(() => expect(updates).toHaveBeenCalled());
      const after = cache.currentAccessSnapshot();
      expect(after.states["youtube.comments"]).not.toBe("purchased");
      expect(after.states["youtube.shorts"]).toBe("free");
      expect(proOfferState(after,session.userId,Date.now()).state).toBe("trial_ended");
    } finally { stop(); }
  });
  it("exposes facts only for the exact reconciled session and its original freshness window", async () => {
    let wall = start, epoch = 1;
    const reader = createAccountAccessReconciler({ readSession:async () => session, epoch:() => epoch, now:() => wall, trust, routeProfile:"shared-hosted-sandbox",
      invoke:async () => ({ data:{ access:{ schema:2, status:"none", environment:"sandbox", proofs:[], revocations:[], issuer_time:start, offer } }, error:null }),
      commit:async () => "committed" });
    expect(await reader.reconcile()).toBe("ok");
    expect(reader.currentOffer(session)).toEqual({ offer, deadline:start + 60_000 });
    expect(reader.currentOffer(null)).toBeUndefined();
    expect(reader.currentOffer({ ...session, sessionId:vectors.account })).toBeUndefined();
    wall += 60_000;
    expect(reader.currentOffer(session)).toBeUndefined();
    wall = start;
    epoch++;
    expect(reader.currentOffer(session)).toBeUndefined();
  });
});
