import { describe, expect, it } from "vitest";
import {
  FEATURE_REGISTRY,
  type AccessState,
  type BenefitAccessSnapshot,
} from "@still/shared-types";
import { ACCESS_BENEFITS, initialAccessSnapshot } from "../../entitlement/access-policy.js";
import {
  PRO_ACCESS_VERDICTS,
  appleProOwnership,
  createProOfferLatch,
  browserProOwnership,
  proAccessChecking,
  proAccessHolds,
  proAccessVerdict,
  proOfferLatchKey,
  stillProTag,
  type AppleProOwnership,
  type BrowserProOwnership,
  type ProAccessVerdict,
} from "./pro-access-verdict.js";

// #624: the one display reading of the twelve Still Pro rows. Every expectation below is written
// as a literal, never by re-running the rules.
const base = initialAccessSnapshot({ paidMode: true, supported: new Set(ACCESS_BENEFITS) });
const PRO = FEATURE_REGISTRY.filter((row) => row.tier === "pro").map((row) => row.id);
const NON_PRO = Object.keys(base.states).filter((id) => !(PRO as readonly string[]).includes(id));

/** Every Pro row `fill`, then `placed` states on the first (or last) Pro rows, one row each. */
function snapshot(
  fill: AccessState,
  placed: readonly AccessState[] = [],
  at: "first" | "last" = "first",
): BenefitAccessSnapshot {
  const states = { ...base.states };
  for (const id of PRO) states[id] = fill;
  const rows = at === "first" ? PRO.slice(0, placed.length) : PRO.slice(PRO.length - placed.length);
  placed.forEach((state, i) => {
    states[rows[i]!] = state;
  });
  return { ...base, states };
}

/** As still-pro-tag.test.ts `withPro`: every Pro row `state`, the first one `first`. */
function withPro(state: AccessState, first?: AccessState): BenefitAccessSnapshot {
  return snapshot(state, first ? [first] : []);
}

describe("proAccessVerdict", () => {
  // All 32 subsets of the five states that matter, each placed on its own Pro row.
  const SUBSETS: [AccessState[], ProAccessVerdict][] = [
    [[], "unavailable"],
    [["checking"], "checking"],
    [["verification_required"], "verify"],
    [["checking", "verification_required"], "checking_verify"],
    [["purchased"], "purchased"],
    [["checking", "purchased"], "purchased_checking"],
    [["verification_required", "purchased"], "purchased_verify"],
    [["checking", "verification_required", "purchased"], "purchased_checking_verify"],
    [["protected"], "protected"],
    [["checking", "protected"], "protected_checking"],
    [["verification_required", "protected"], "protected_verify"],
    [["checking", "verification_required", "protected"], "protected_checking_verify"],
    [["purchased", "protected"], "purchased"],
    [["checking", "purchased", "protected"], "purchased_checking"],
    [["verification_required", "purchased", "protected"], "purchased_verify"],
    [["checking", "verification_required", "purchased", "protected"], "purchased_checking_verify"],
    [["locked"], "known_missing"],
    [["checking", "locked"], "checking"],
    [["verification_required", "locked"], "verify"],
    [["checking", "verification_required", "locked"], "checking_verify"],
    [["purchased", "locked"], "purchased"],
    [["checking", "purchased", "locked"], "purchased_checking"],
    [["verification_required", "purchased", "locked"], "purchased_verify"],
    [["checking", "verification_required", "purchased", "locked"], "purchased_checking_verify"],
    [["protected", "locked"], "protected"],
    [["checking", "protected", "locked"], "protected_checking"],
    [["verification_required", "protected", "locked"], "protected_verify"],
    [["checking", "verification_required", "protected", "locked"], "protected_checking_verify"],
    [["purchased", "protected", "locked"], "purchased"],
    [["checking", "purchased", "protected", "locked"], "purchased_checking"],
    [["verification_required", "purchased", "protected", "locked"], "purchased_verify"],
    [["checking", "verification_required", "purchased", "protected", "locked"], "purchased_checking_verify"],
  ];

  it("derives the verdict from the states the Still Pro rows hold", () => {
    expect(SUBSETS).toHaveLength(32);
    for (const [states, expected] of SUBSETS)
      for (const fill of ["unsupported", "free"] as const)
        for (const at of ["first", "last"] as const)
          expect(proAccessVerdict(snapshot(fill, states, at)), `${states.join("+")} on ${fill}, ${at}`).toBe(expected);
  });

  it("uniform rows", () => {
    const UNIFORM: [AccessState, ProAccessVerdict][] = [
      ["purchased", "purchased"],
      ["protected", "protected"],
      ["checking", "checking"],
      ["verification_required", "verify"],
      ["locked", "known_missing"],
      ["unsupported", "unavailable"],
      ["free", "unavailable"],
    ];
    for (const [state, expected] of UNIFORM) expect(proAccessVerdict(snapshot(state)), state).toBe(expected);
  });

  it("only Pro rows count", () => {
    expect(NON_PRO).toContain("tiktok.all");
    for (const state of ["purchased", "locked"] as const) {
      const access = snapshot("unsupported");
      const states = { ...access.states };
      for (const id of NON_PRO) states[id as keyof typeof states] = state;
      expect(proAccessVerdict({ states }), state).toBe("unavailable");
    }
    expect(() => proAccessVerdict({ states: {} } as Pick<BenefitAccessSnapshot, "states">)).not.toThrow();
    expect(proAccessVerdict({ states: {} } as Pick<BenefitAccessSnapshot, "states">)).toBe("unavailable");
  });
});

// One placement of Pro row states per verdict (filled with unsupported), for the latch rows below.
const REPRESENTATIVE: Record<ProAccessVerdict, AccessState[]> = {
  purchased: ["purchased"],
  purchased_checking: ["purchased", "checking"],
  purchased_verify: ["purchased", "verification_required"],
  purchased_checking_verify: ["purchased", "checking", "verification_required"],
  protected: ["protected"],
  protected_checking: ["protected", "checking"],
  protected_verify: ["protected", "verification_required"],
  protected_checking_verify: ["protected", "checking", "verification_required"],
  checking: ["checking"],
  verify: ["verification_required"],
  checking_verify: ["checking", "verification_required"],
  known_missing: ["locked"],
  unavailable: [],
};

describe("every mapping, every verdict", () => {
  type Row = {
    browser: BrowserProOwnership;
    apple: AppleProOwnership;
    holds: [boolean, boolean];
    checkingLine: boolean;
    knownMissing: boolean;
    tagged: boolean;
    endsLatch: boolean;
  };
  const T = true;
  const F = false;
  const EXPECTED: Record<ProAccessVerdict, Row> = {
    purchased: { browser: "owned", apple: "owned", holds: [F, F], checkingLine: F, knownMissing: F, tagged: T, endsLatch: T },
    purchased_checking: { browser: "owned", apple: "checking", holds: [T, F], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    purchased_verify: { browser: "owned", apple: "verify", holds: [F, T], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    purchased_checking_verify: { browser: "owned", apple: "checking", holds: [T, T], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    protected: { browser: "hidden", apple: "owned", holds: [F, F], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    protected_checking: { browser: "hidden", apple: "checking", holds: [T, F], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    protected_verify: { browser: "hidden", apple: "verify", holds: [F, T], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    protected_checking_verify: { browser: "hidden", apple: "checking", holds: [T, T], checkingLine: F, knownMissing: F, tagged: F, endsLatch: T },
    checking: { browser: "checking", apple: "checking", holds: [T, F], checkingLine: T, knownMissing: F, tagged: F, endsLatch: F },
    verify: { browser: "verify", apple: "verify", holds: [F, T], checkingLine: F, knownMissing: F, tagged: F, endsLatch: F },
    checking_verify: { browser: "verify", apple: "checking", holds: [T, T], checkingLine: T, knownMissing: F, tagged: F, endsLatch: F },
    known_missing: { browser: "none", apple: "none", holds: [F, F], checkingLine: F, knownMissing: T, tagged: F, endsLatch: F },
    unavailable: { browser: "hidden", apple: "verify", holds: [F, F], checkingLine: F, knownMissing: F, tagged: F, endsLatch: F },
  };

  it("the expectation table covers exactly the verdicts", () => {
    expect(Object.keys(EXPECTED)).toEqual([...PRO_ACCESS_VERDICTS]);
    expect(PRO_ACCESS_VERDICTS).toHaveLength(13);
    expect(Object.isFrozen(PRO_ACCESS_VERDICTS)).toBe(true);
  });

  it.each(PRO_ACCESS_VERDICTS.map((verdict) => [verdict] as const))("%s", (verdict) => {
    const row = EXPECTED[verdict];
    expect(browserProOwnership(verdict)).toBe(row.browser);
    expect(appleProOwnership(verdict)).toBe(row.apple);
    expect(proAccessHolds(verdict)).toEqual({ checking: row.holds[0], verify: row.holds[1] });
    expect(Object.isFrozen(proAccessHolds(verdict))).toBe(true);
    expect(proAccessChecking(verdict)).toBe(row.checkingLine);
    expect(verdict === "known_missing").toBe(row.knownMissing);
    expect(stillProTag(verdict, { holdsPro: true })).toBe(row.tagged ? "account" : undefined);
    expect(stillProTag(verdict, { holdsPro: false })).toBe(row.tagged ? "device" : undefined);
    expect(stillProTag(verdict, undefined)).toBe(row.tagged ? "device" : undefined);
    // The latch is private to createProOfferLatch: latch on a conclusive lock, show this verdict,
    // then a hold. A verdict that ends the latch leaves the hold drawn as it is (the same object);
    // one that does not keeps drawing the held rows locked.
    const latch = createProOfferLatch();
    latch(snapshot("locked"));
    const shown = snapshot("unsupported", REPRESENTATIVE[verdict]);
    expect(proAccessVerdict(shown)).toBe(verdict);
    latch(shown);
    const held = snapshot("checking");
    const drawn = latch(held);
    if (row.endsLatch) expect(drawn).toBe(held);
    else expect(PRO.every((id) => drawn.states[id] === "locked")).toBe(true);
  });

  it("the latch returns the very object it was given when it changes nothing", () => {
    const latch = createProOfferLatch();
    const locked = snapshot("locked");
    expect(latch(locked)).toBe(locked);
    const mixed = snapshot("locked", ["unsupported", "free"]);
    expect(latch(mixed)).toBe(mixed);
    const owned = snapshot("unsupported", ["purchased", "verification_required"]);
    expect(latch(owned)).toBe(owned);
  });
});

describe("today's disagreements stay pinned", () => {
  // The browser card, the Apple app, the popup checking line and the sync tag read the same rows
  // differently on purpose; fixing any row is a customer-visible change for its own issue.
  const ROWS: [string, BenefitAccessSnapshot, BrowserProOwnership, AppleProOwnership, boolean][] = [
    ["purchased + checking", snapshot("unsupported", ["purchased", "checking"]), "owned", "checking", false],
    ["purchased + verification_required", snapshot("unsupported", ["purchased", "verification_required"]), "owned", "verify", false],
    ["protected only", snapshot("protected"), "hidden", "owned", false],
    ["protected + locked", snapshot("locked", ["protected"]), "hidden", "owned", false],
    ["protected + checking", snapshot("unsupported", ["protected", "checking"]), "hidden", "checking", false],
    ["protected + verification_required", snapshot("unsupported", ["protected", "verification_required"]), "hidden", "verify", false],
    ["checking + verification_required", snapshot("unsupported", ["checking", "verification_required"]), "verify", "checking", true],
    ["only unsupported (paid-off build)", snapshot("unsupported"), "hidden", "verify", false],
    ["only free", snapshot("free"), "hidden", "verify", false],
  ];
  it.each(ROWS)("%s", (_name, access, browser, apple, checkingLine) => {
    const verdict = proAccessVerdict(access);
    expect(browserProOwnership(verdict)).toBe(browser);
    expect(appleProOwnership(verdict)).toBe(apple);
    expect(proAccessChecking(verdict)).toBe(checkingLine);
    expect(stillProTag(verdict, { holdsPro: true })).toBeUndefined();
    expect(stillProTag(verdict, undefined)).toBeUndefined();
  });
});

describe("latch key", () => {
  it("identity wins, then the address, else null", () => {
    expect(proOfferLatchKey({ identity: "user-1", address: "person@still.test" })).toBe("user-1");
    expect(proOfferLatchKey({ address: "person@still.test" })).toBe("person@still.test");
    expect(proOfferLatchKey(undefined)).toBeNull();
    expect(proOfferLatchKey(null)).toBeNull();
    expect(proOfferLatchKey({})).toBeNull();
    // A popup account carries no identity, so it keys on its address.
    const popupAccount: { address?: string; holdsPro?: boolean } = { address: "person@still.test", holdsPro: true };
    expect(proOfferLatchKey(popupAccount)).toBe("person@still.test");
    // ?? keeps an empty identity.
    expect(proOfferLatchKey({ identity: "", address: "person@still.test" })).toBe("");
  });
});

// Merged here on purpose (#624), every case kept, now written as snapshot → verdict → mapping.
describe("merged: the browser card's ownership reads only the access observation", () => {
  // Was browser-pro.test.ts "proOwnership reads only the access observation".
  it.each([
    ["purchased", "owned"], ["protected", "hidden"], ["verification_required", "verify"],
    ["checking", "checking"], ["locked", "none"], ["unsupported", "hidden"], ["free", "hidden"],
  ] as const)("%s → %s", (state, expected) => {
    expect(browserProOwnership(proAccessVerdict(snapshot(state)))).toBe(expected);
  });

  it("one purchased extra is owned even beside held ones; one held extra is never known none", () => {
    expect(browserProOwnership(proAccessVerdict(withPro("verification_required", "purchased")))).toBe("owned");
    expect(browserProOwnership(proAccessVerdict(withPro("locked", "verification_required")))).toBe("verify");
    expect(browserProOwnership(proAccessVerdict(withPro("locked", "checking")))).toBe("checking");
  });
});

describe("merged: known missing", () => {
  // Was the known-missing describe in pro-entry.test.ts.
  const states = (fill: string, other?: [string, string]) => {
    const access = initialAccessSnapshot();
    const next = { ...access.states } as Record<string, string>;
    for (const id of Object.keys(next))
      if (!["youtube.shorts", "instagram.reels", "facebook.reels", "tiktok.all"].includes(id))
        next[id] = fill;
    if (other) next[other[0]] = other[1];
    return { states: next } as Pick<BenefitAccessSnapshot, "states">;
  };
  it("is true only when some Still Pro row is locked and none is unsure, owned or protected", () => {
    expect(proAccessVerdict(states("locked"))).toBe("known_missing");
    expect(proAccessVerdict(states("locked", ["youtube.comments", "unsupported"]))).toBe("known_missing");
    for (const other of ["checking", "verification_required", "purchased", "protected"])
      expect(proAccessVerdict(states("locked", ["youtube.comments", other])), other).not.toBe("known_missing");
    for (const all of ["unsupported", "checking", "purchased", "protected", "free"])
      expect(proAccessVerdict(states(all)), all).not.toBe("known_missing");
  });
});

describe("merged: verified as purchased", () => {
  // Was the verified-purchase describe in still-pro-tag.test.ts; its NOT_PURCHASED rows copied literally.
  const NOT_PURCHASED: [string, AccessState, AccessState?][] = [
    ["protected (released-free protection)", "protected"],
    ["checking", "checking"],
    ["verification_required", "verification_required"],
    ["locked", "locked"],
    ["unsupported (paid tier off)", "unsupported"],
    ["purchased while another row is still checking", "purchased", "checking"],
    ["purchased while another row needs verifying", "purchased", "verification_required"],
  ];
  it("is true only for verified purchased ownership", () => {
    expect(proAccessVerdict(withPro("purchased"))).toBe("purchased");
    expect(proAccessVerdict(withPro("protected", "purchased"))).toBe("purchased");
    for (const [, state, first] of NOT_PURCHASED)
      expect(proAccessVerdict(withPro(state, first))).not.toBe("purchased");
  });
});

describe("Apple app ownership", () => {
  // The first direct test of the Apple reading: a hold comes first, then ownership.
  it.each([
    ["purchased", "owned"], ["protected", "owned"], ["checking", "checking"],
    ["verification_required", "verify"], ["locked", "none"], ["unsupported", "verify"], ["free", "verify"],
  ] as const)("%s → %s", (state, expected) => {
    expect(appleProOwnership(proAccessVerdict(snapshot(state)))).toBe(expected);
  });
});
