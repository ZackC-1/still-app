import assert from "node:assert/strict";
import test from "node:test";
import { withEvents } from "./experiment-events.fixture.mjs";
import { EXPERIMENTS } from "./posthog-config.mjs";
import { ASSUMPTIONS, collectExperimentReport, decideExperiment, plannedSample } from "./experiment-report.mjs";

const startDate = "2026-01-01T15:00:00.000Z";
const later = days => new Date(Date.parse(startDate) + days * 86_400_000);

function fixture(id = "E1", days = 42) {
  const spec = EXPERIMENTS[id];
  const key = spec.variants[1].key;
  const n = id === "E1" ? 8000 : 4000;
  const m = id === "E1" ? 2000 : 4000;
  const rows = [
    ["control", n, n/10, n/2, 200, 200, 130, 0],
    [key, m, m/5, m/2, 120, 120, 78, 0],
  ];
  const posthog = {
    kind: "ExperimentQuery",
    baseline: { key: "control", number_of_samples: n, sum: n/10 },
    variant_results: [{ key, number_of_samples: m, sum: m/5, method: "frequentist", significant: true, p_value: 0.000001 }],
  };
  const state = { id, key: spec.key, experimentId: 23, flagId: 8, status: "running", active: true, startDate, endDate: null,
    variants: spec.variants, primary: spec.primary, guardrail: spec.guardrail };
  return { id, startDate, now: later(days), rows, posthog, state };
}

test("the confidence, power, eight looks and unequal arm allocations fix the sample before results arrive", () => {
  assert.equal(ASSUMPTIONS.power, 0.8);
  assert.equal(ASSUMPTIONS.familyAlpha, 0.05);
  assert.equal(ASSUMPTIONS.minimumEffect, 0.05);
  assert.deepEqual(plannedSample("E1"), {control:6394, holdout:1599});
  assert.deepEqual(plannedSample("E2"), {control:2558, lifetime_first:2558});
  assert.throws(() => plannedSample("E3"));
});

test("a positive PostHog result cannot overcome an undersized arm or an immature sample", () => {
  const f = fixture();
  f.rows[1] = ["holdout", 1598, 400, 900, 10, 10, 10, 0];
  const r = decideExperiment(f);
  assert.equal(r.action, "wait");
  assert.equal(r.variant, null);
  assert.match(r.summary, /no winner yet/);
  assert.match(r.summary, /1598.*1599/);
  assert.ok(r.weeksRemaining > 0);
  assert.throws(() => decideExperiment(fixture("E1", 7)));
  assert.throws(() => decideExperiment(fixture("E2", 0.01)));
});

test("empty arms, a genuine zero, and an empty paid denominator remain distinguishable", () => {
  const f=fixture("E2");
  const empty=decideExperiment({...f,rows:[],posthog:{baseline:null,variant_results:[]}});
  assert.equal(empty.weeksRemaining, null);
  assert.equal(empty.metrics.primary.difference, null);
  assert.doesNotMatch(empty.summary,/NaN|Infinity|0% lift/);
  f.rows[0].splice(4,4,0,0,0,0);
  assert.equal(decideExperiment(f).action, "wait");
  f.rows[0].splice(4,4,1,1,0,0);
  assert.equal(decideExperiment(f).metrics.guardrail.control.rate,0);
  f.rows[1][7] = 1;
  assert.equal(decideExperiment(f).action, "wait");
});

test("both directions require local significance, PostHog agreement and the planned sample", () => {
  for (const id of ["E1","E2"]) {
    const f = fixture(id);
    const result = decideExperiment(f);
    assert.equal(result.action, "ship");
    assert.equal(result.variant, f.rows[1][0]);
    assert.equal(result.weeksRemaining, 0);
    assert.ok(result.metrics.primary.interval[0] > 0);
    assert.ok(result.metrics.primary.significant);
    assert.match(result.summary, /95%/);
    assert.match(result.summary, /guardrail/i);
    assert.ok(result.summary.length < 3800);
    f.rows[1][2] = f.rows[1][1] / 10 + 1;
    assert.equal(decideExperiment(f).action, "wait");
    f.rows[1][2] = f.rows[1][1] / 50;
    assert.equal(decideExperiment(f).action, "wait");
    f.posthog.variant_results[0].sum = f.rows[1][2];
    assert.equal(decideExperiment(f).variant, "control");
  }
});

test("the provider must affirm significance without warnings and in the expected arms", () => {
  for (const change of [
    p => p.variant_results[0].significant = false,
    p => p.variant_results[0].p_value = 0.05,
    p => p.variant_results[0].p_value = null,
    p => p.variant_results[0].validation_failures = ["not-enough-metric-data"],
    p => p.baseline.validation_failures = ["baseline-mean-is-zero"],
    p => p.warnings = ["incomplete"],
    p => p.variant_results[0].number_of_samples = 500,
    p => p.variant_results[0].method = "bayesian",
    p => p.variant_results[0].key = "other",
    p => p.variant_results.push(p.variant_results[0]),
  ]) {
    const f = fixture();
    change(f.posthog);
    assert.equal(decideExperiment(f).action,"wait");
  }
});

test("a worse day-seven active rate or a worse lifetime share cannot ship the challenger", () => {
  for (const id of ["E1", "E2"]) {
    const f=fixture(id);
    f.rows[1][id === "E1" ? 3 : 6] -= 1;
    const result=decideExperiment(f);
    assert.equal(result.action, "wait");
    assert.equal(result.variant, null);
    assert.match(result.reason, /guardrail/i);
  }
  const f=fixture("E2");
  f.rows[1][5] *= 2;
  assert.equal(decideExperiment(f).action,"wait","count the share of purchases, not devices");
});

test("after eight weeks an inconclusive experiment retains control without inventing a winner", () => {
  for (const id of ["E1","E2"]) {
    const f=fixture(id,56);
    f.posthog.variant_results[0].significant=false;
    const result=decideExperiment(f);
    assert.equal(result.action,"keep-control");
    assert.equal(result.variant,"control");
    assert.match(result.summary,/inconclusive/);
    assert.doesNotMatch(result.summary,/winner is|won/i);
    assert.equal(decideExperiment({...f, now:later(55.99)}).action,"wait");
  }
});

test("reject invalid or duplicate rows, identities, impossible counts and future starts", () => {
  for (const corrupt of [
    f => f.rows[1][0] = "foreign",
    f => f.rows[1][1] = -100,
    f => f.rows[1][2] = 5000,
    f => f.rows[1][3] = 3.14,
    f => f.rows[1][4] = 1000,
    f => f.rows[1][6] = 9999,
    f => f.rows[1].push("private"),
    f => f.rows.push(f.rows[1]),
    f => f.now = later(-1),
    f => f.startDate = "2026-01-01T00:00:00Z' UNION SELECT something",
  ]) {
    const f=fixture();
    corrupt(f);
    assert.throws(()=>decideExperiment(f));
  }
});

test("collection reads two query-only aggregates, with explicit install, visit and attribution boundaries", async () => {
  for (const id of ["E1","E2"]) {
    const f=fixture(id), calls=[];
    const client=async (method,path,body) => {
      calls.push({method,path,body});
      return body.query.kind==="HogQLQuery" ? {results:f.rows} : f.posthog;
    };
    const r=await collectExperimentReport(client,f.state,f.now);
    assert.equal(r.action,"ship");
    assert.equal(calls.length,2);
    for(const {method,path,body} of calls) {
      assert.equal(method,"POST");
      assert.equal(path,"query/");
      assert.equal(body.refresh,"force_blocking");
    }
    const stats=calls.find(c=>c.body.query.kind==="ExperimentQuery").body.query;
    assert.equal(stats.experiment_id,23);
    assert.deepEqual(stats.metric, f.state.primary);
    const sql=calls.find(c=>c.body.query.kind==="HogQLQuery").body.query.query;
    assert.match(sql,/experiment_exposed/);
    assert.match(sql,/count\(DISTINCT.*variant/i);
    assert.match(sql,/purchase_recorded/);
    assert.match(sql,/properties\.\$device_id/);
    assert.doesNotMatch(sql,/still_trial_cohort|still_lifecycle_daily|email|current_url/);
    if (id==="E1") {
      assert.match(sql,/minIf\(timestamp, event = 'installed'\)/);
      assert.match(sql,/installed_at >=/);
      assert.match(sql,/installed_at \+ INTERVAL 7 DAY/);
      assert.match(sql,/installed_at \+ INTERVAL 8 DAY/);
      assert.match(sql,/safari-ios/);
      assert.match(sql,/properties.returning/);
    } else {
      assert.match(sql,/event = 'paywall_viewed'/);
      assert.match(sql,/INTERVAL 30 MINUTE/);
      assert.match(sql,/paywall_dismissed/);
      assert.match(sql,/trial_started.*purchase_started/);
    }
  }
});

test("provider errors and a mismatched binding cannot expose private information or start an experiment", async () => {
  const f=fixture();
  let calls=0;
  const unavailable=async () => { calls++; throw Error("private record 3429641"); };
  for(const state of [{...f.state,key:"unknown"},{...f.state,status:"draft"},{...f.state,flagId:0},{...f.state,active:false}]) {
    await assert.rejects(collectExperimentReport(unavailable,state,f.now));
  }
  assert.equal(calls,0);
  await assert.rejects(collectExperimentReport(unavailable, f.state, f.now), e=>!/private|3429641/.test(String(e)));
  const bad=async () => ({results:[], error:"partial"});
  await assert.rejects(collectExperimentReport(bad, f.state, f.now));
});

test("first week, repeated runs and the 56-day cutoff do not create extra primary looks", async () => {
  const f = fixture();
  const read = [];
  const client=async (_method,_path,body) => {
    read.push(body.query);
    return body.query.kind === "ExperimentQuery" ? f.posthog : {results:f.rows};
  };
  const first=await collectExperimentReport(client,f.state,later(7.99));
  assert.equal(first.action,"wait");
  assert.equal(read.length,0);
  const one=await collectExperimentReport(client,f.state,later(21));
  const two=await collectExperimentReport(client,f.state,later(27.99));
  assert.equal(one.asOf,two.asOf);
  assert.equal(read[0].query,read[2].query);
  const final=await collectExperimentReport(client,f.state,later(59));
  assert.equal(final.action,"keep-control");
  assert.equal(final.variant,"control");
  assert.equal(final.asOf, later(56).toISOString());
  assert.equal(read.length,5);
  assert.equal(final.metrics.primary.control.total,8000);
  const offline = await collectExperimentReport(async () => { throw Error("provider unavailable"); },f.state,later(65));
  assert.equal(offline.action,"keep-control");
  assert.equal(offline.metrics,null);
  assert.match(offline.summary,/unavailable/);
  assert.doesNotMatch(offline.summary,/0\/6394/);
});

async function runFixture(id, populate) {
  return withEvents(id, startDate, async ({add, aggregate}) => {
    populate(add);
    const f = fixture(id, 21);
    let rows;
    await collectExperimentReport(async (_method, _path, body) => {
      rows = aggregate(body.query.query);
      return {results: rows};
    }, f.state, f.now);
    return rows;
  });
}

test("E1 excludes a prior install, returning user, immature day 7 and mixed assignment, then respects both deadlines", async () => {
  const day = 1440;
  const rows = await runFixture("E1", add => {
    for (const name of ["valid","edge","old","return","late","mixed","bad"]) {
      add(name,"installed",10,{returning:name==="return"?"true":"false"});
      add(name,"experiment_exposed",11,{assigned:name==="bad"?"holdout":"control"});
    }
    add("old","installed",-day);
    add("mixed","experiment_exposed",12,{variant:"holdout"});
    add("valid","trial_started",10+7*day-1);
    add("valid","active",10+7*day,{surface:"safari-ios"});
    add("edge","trial_started",10+7*day);
    add("edge","active",10+8*day);
    add("edge","active",11+7*day,{surface:"app-ios"});
    add("immature","installed",14*day);
    add("immature","experiment_exposed",14*day+1);
    add("late","trial_started",9);
  });
  assert.deepEqual(rows,[["control",3,1,1,0,0,0,0]]);
});

test("E2 counts a visit once, excludes late and dismissed starts, and deduplicates server receipts without device IDs", async () => {
  const rows=await runFixture("E2", add=>{
    for(const key of ["trial","checkout","late","dismissed","reopened"]) {
      add(key,"paywall_viewed",1);
      add(key,"experiment_exposed",2);
    }
    add("trial","trial_started",4);
    add("trial","trial_started",5);
    add("checkout","purchase_started",30);
    add(null,"purchase_recorded",29,{person:"checkout",term:"monthly"});
    for(let i=0; i<2; i++) add(null,"purchase_recorded",50,{person:"checkout",term:"lifetime",receipt:"sale"});
    add("late","trial_started",31);
    add("dismissed","paywall_dismissed",4);
    add("dismissed","trial_started",5);
    add("reopened","paywall_viewed",5);
    add("reopened","trial_started",6);
    add("missing","experiment_exposed",6);
  });
  assert.deepEqual(rows,[["control",5,2,0,1,1,1,0]]);
});

test("E2 never attaches an exposure to an already dismissed visit", async () => {
  const rows = await runFixture("E2", add => {
    for (const device of ["closed", "reopened"]) {
      add(device, "paywall_viewed", 1);
      add(device, "paywall_dismissed", 2);
      if (device === "reopened") add(device, "paywall_viewed", 3);
      add(device, "experiment_exposed", 4);
      add(device, "trial_started", 5);
    }
  });
  assert.deepEqual(rows, [["control", 1, 1, 0, 0, 0, 0, 0]]);
});

test("receipts require a matching surface and one attributable device, including unexposed checkout attempts", async () => {
  for (const id of ["E1", "E2"]) {
    const rows = await runFixture(id, add => {
      const apple = {surface: "app-ios"};
      for (const device of ["web", "ambiguous", "foreign", "apple", "different", "missing"]) {
        const props = ["apple", "different", "missing"].includes(device) ? apple : {};
        add(device, id === "E1" ? "installed" : "paywall_viewed", 1, props);
        add(device, "experiment_exposed", 2, props);
        add(device, "purchase_started", 3, props);
      }
      // A different, unexposed device also opened a checkout on this account and browser.
      add("second", "purchase_started", 4, {person:"ambiguous"});
      add(null, "purchase_recorded", 5, {person:"ambiguous", term:"lifetime"});
      add(null, "purchase_recorded", 5, {person:"foreign", surface:"firefox", term:"lifetime"});
      add("somewhere-else", "purchase_recorded", 5, {...apple, person:"different", term:"lifetime"});
      add(null, "purchase_recorded", 5, {...apple, person:"missing", term:"lifetime"});
      // A competing attempt after payment cannot make this web receipt ambiguous retroactively.
      add(null, "purchase_recorded", 5, {person:"web", term:"monthly"});
      add("late", "purchase_started", 6, {person:"web"});
      for (let i = 0; i < 2; i++) add("apple", "purchase_recorded", 5, {...apple, term:"lifetime", receipt:"same-apple-sale"});
    });
    assert.deepEqual(rows, [["control", 6, id === "E1" ? 0 : 6, 0, 2, 2, 1, 0]]);
  }
});

test("an ETA rounded to zero can never substitute for the actual sample", () => {
  const f=fixture("E1",8);
  f.rows[1]=["holdout",100,80,90,1,1,1,0];
  assert.equal(decideExperiment(f).action,"wait");
});

test("without all required provider fields the report does not infer significance", () => {
  const f=fixture();
  delete f.posthog.variant_results[0].significant;
  assert.equal(decideExperiment(f).action,"wait");
  f.posthog.variant_results[0].significant=true;
  f.posthog.variant_results[0].validation_failures={status:"incomplete"};
  assert.equal(decideExperiment(f).action,"wait");
});

test("E1 ignores conflicting first-install evidence in either ingestion order", async () => {
  for (const flags of [["false", "true"], ["true", "false"]]) {
    const rows = await runFixture("E1", add => {
      for (const returning of flags) add("conflicting", "installed", 0, {returning});
      add("conflicting", "experiment_exposed", 1);
      add("conflicting", "trial_started", 2);
      // Exact duplicate delivery and a later reinstall do not invalidate a known first install.
      for (let i = 0; i < 2; i++) add("valid", "installed", 0);
      add("valid", "experiment_exposed", 1);
      add("valid", "installed", 5, {returning: "true"});
    });
    assert.deepEqual(rows, [["control", 1, 0, 0, 0, 0, 0, 0]]);
  }
});

test("a pre-launch checkout can make a later receipt ambiguous without joining the primary cohort", async () => {
  for (const id of ["E1", "E2"]) {
    const rows = await runFixture(id, add => {
      add(null, "purchase_recorded", 4, {person: "shared", term: "lifetime"});
      add("new", "purchase_started", 3, {person: "shared"});
      add("new", "experiment_exposed", 2);
      add("new", id === "E1" ? "installed" : "paywall_viewed", 1);
      add("old", "purchase_started", -5, {person: "shared"});
    });
    assert.deepEqual(rows, [["control", 1, id === "E1" ? 0 : 1, 0, 0, 0, 0, 0]]);
  }
});

test("conflicting copies of a receipt are rejected before the checkout join can hide one", async () => {
  for (const conflicting of [{person: "other"}, {surface: "firefox"}, {term: "monthly"}, {device: "other"}, {device: ""}, {minutes: 1}]) {
    const rows = await runFixture("E2", add => {
      add("one", "paywall_viewed", 1);
      add("one", "experiment_exposed", 2);
      add("one", "purchase_started", 3);
      const sale = {person: "one", term: "lifetime", receipt: "duplicate"};
      add(null, "purchase_recorded", 4, sale);
      add(conflicting.device ?? null, "purchase_recorded", conflicting.minutes ?? 4, {...sale, ...conflicting});
    });
    assert.deepEqual(rows, [["control", 1, 1, 0, 0, 0, 0, 0]]);
  }
});
