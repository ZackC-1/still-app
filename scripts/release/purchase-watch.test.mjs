// Tests for scripts/release/purchase-watch.mjs. PostHog and gh are fakes; nothing leaves the machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ISSUE_TITLE,
  PROJECT_ID,
  QUERIES,
  THRESHOLDS,
  SALES_SURFACE_OF,
  SURFACES,
  evaluate,
  failureRateAlarms,
  isListed,
  issueBody,
  label,
  main,
  noOutcomeAlarms,
  notAllowedFindings,
  openIssue,
  syncIssue,
} from "./purchase-watch.mjs";
import { SALES_SURFACES } from "./sales-list.mjs";

const KEY = ["phx", "TestOnlyNotAPostHogKey"].join("_");

/** Fake PostHog: answers by query name (from the request's `name`). */
function posthog(answers, status = 200) {
  const calls = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const name = body.name.replace("purchase-watch ", "");
    return new Response(JSON.stringify({ results: answers[name] ?? [] }), { status });
  };
  fetcher.calls = calls;
  return fetcher;
}
const quiet = { failedByReason: [], recentRates: [], baselineRates: [], noOutcome: [] };

const BOT = { login: "app/github-actions", is_bot: true };
const bot = (issue) => ({ author: BOT, ...issue });

/** Fake gh: records every call; `issues` is the open list it returns. */
function fakeGh(issues = []) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    return args[0] === "issue" && args[1] === "list" ? JSON.stringify(issues) : "";
  };
  gh.calls = calls;
  return gh;
}
const sink = () => {
  let text = "";
  return { write: (s) => (text += s), get text() { return text; } };
};

test("every query counts devices, stays inside its window and asks only for purchase events", () => {
  for (const [name, q] of Object.entries(QUERIES)) {
    assert.match(q, /properties\.\$device_id/, name);
    assert.match(q, /INTERVAL \d+ HOUR/, name);
    assert.ok(!/person|distinct_id|\$current_url|\$pathname|email/i.test(q), `${name} reads only device-level purchase fields`);
  }
  assert.match(QUERIES.failedByReason, /event = 'purchase_failed'/);
  assert.match(QUERIES.baselineRates, /INTERVAL 408 HOUR/);
  // Every query splits the apple and web channels, from purchase_origin.
  for (const [name, q] of Object.entries(QUERIES)) assert.match(q, /AS channel[\s\S]*GROUP BY [^\n]*channel/, name);
  assert.match(QUERIES.noOutcome, /anyIf\(multiIf\(properties\.purchase_origin IN \('app_store', 'mac_app_store'\), 'apple'/);
});

test("every selling analytics surface maps onto a sales surface", () => {
  for (const surface of SURFACES.filter((s) => s !== "firefox-android")) assert.ok(Object.hasOwn(SALES_SURFACES, SALES_SURFACE_OF[surface]), surface);
  assert.equal(SALES_SURFACE_OF["firefox-android"], undefined);
  assert.equal(isListed("chrome", "3.1.2"), true);
  assert.equal(isListed("app-ios", "3.1.0"), true);
  assert.equal(isListed("app-ios", "3.1.2"), false, "3.1.2 is an extension version only");
  assert.equal(isListed("firefox-android", "3.1.2"), false);
});

test("labels mask anything outside the closed surface list, version shape and channel set", () => {
  assert.equal(label("chrome", "3.1.2"), "chrome 3.1.2");
  assert.equal(label("chrome", "3.1.2", "web"), "chrome 3.1.2 (web channel)");
  assert.equal(label("app-ios", "3.1.0", "<b>"), "app-ios 3.1.0 (unrecognised channel)");
  assert.equal(label("evil <script>", "3.1.2"), "unrecognised surface 3.1.2");
  assert.equal(label("app-ios", "3.1.0 @everyone"), "app-ios unrecognised version");
  assert.equal(label(null, undefined), "unrecognised surface unrecognised version");
});

test("not-allowed alarms only on a listed version, with at least two devices and a fifth of the starters", () => {
  const rows = [
    ["chrome", "3.1.2", "web", "not_allowed", 2], // listed, 2 devices: alarm
    ["firefox", "3.1.2", "web", "not_allowed", 1], // listed, one device (forgeable): no alarm
    ["app-ios", "3.1.0", "apple", "network", 9], // another reason
    ["chrome", "9.9.9", "web", "not_allowed", 40], // unlisted: reported, never an alarm
    ["app-macos", "3.1.0", "apple", "not_allowed", 3], // listed but 3 of 100 starters: noise
  ];
  const recent = [["app-macos", "3.1.0", "apple", 100, 3], ["chrome", "3.1.2", "web", 4, 2]];
  assert.deepEqual(notAllowedFindings(rows, recent), { alarms: ["chrome 3.1.2 (web channel)"], unlisted: ["chrome 9.9.9 (web channel)"] });
  // Channels are judged apart: the apple channel of a version is not the web one.
  assert.deepEqual(notAllowedFindings([["app-ios", "3.1.0", "apple", "not_allowed", 2]], [["app-ios", "3.1.0", "web", 50, 0]]).alarms, ["app-ios 3.1.0 (apple channel)"]);
});

test("failure-rate compares with the same surface and channel's 14-day baseline and ignores tiny samples", () => {
  const baseline = [["chrome", "web", 100, 10], ["firefox", "web", 2, 1], ["app-ios", "apple", 100, 60]];
  // chrome web: 10% baseline. 60% now alarms; 20% does not (not 25 points above); 2 starters is too few.
  assert.deepEqual(failureRateAlarms([["chrome", "3.1.2", "web", 10, 6]], baseline), ["chrome 3.1.2 (web channel)"]);
  assert.deepEqual(failureRateAlarms([["chrome", "3.1.2", "web", 10, 2]], baseline), []);
  assert.deepEqual(failureRateAlarms([["chrome", "3.1.2", "web", 2, 2]], baseline), []);
  // firefox has too little baseline, so the no-baseline rule (half fail) applies.
  assert.deepEqual(failureRateAlarms([["firefox", "3.1.2", "web", 6, 3]], baseline), ["firefox 3.1.2 (web channel)"]);
  assert.deepEqual(failureRateAlarms([["firefox", "3.1.2", "web", 6, 2]], baseline), []);
  assert.deepEqual(failureRateAlarms([["app-macos", "3.1.0", "apple", THRESHOLDS.minStarted, THRESHOLDS.minFailed]], []), []);
  // The apple channel's high baseline does not hide a web failure on the same surface.
  assert.deepEqual(failureRateAlarms([["app-ios", "3.1.0", "web", 10, 6]], baseline), ["app-ios 3.1.0 (web channel)"]);
  assert.deepEqual(failureRateAlarms([["app-ios", "3.1.0", "apple", 10, 6]], baseline), []);
});

test("no-outcome alarms when at least three devices and half of the starters got no outcome", () => {
  assert.deepEqual(noOutcomeAlarms([["safari-ios", "3.1.0", "apple", 3, 5], ["chrome", "3.1.2", "web", 3, 10], ["firefox", "3.1.2", "web", 2, 2]]), ["safari-ios 3.1.0 (apple channel)"]);
});

test("evaluate sends HogQL to project 624923 with the key and reports per check", async () => {
  const fetcher = posthog({ ...quiet, failedByReason: [["chrome", "3.1.2", "web", "not_allowed", 2]] });
  const decision = await evaluate({ key: KEY, fetcher });
  assert.deepEqual(decision, { checks: { "not-allowed": ["chrome 3.1.2 (web channel)"], "failure-rate": [], "no-outcome": [] }, unlisted: [], alarm: true });
  assert.equal(fetcher.calls.length, 4);
  for (const call of fetcher.calls) {
    assert.equal(call.url, `https://us.posthog.com/api/projects/${PROJECT_ID}/query/`);
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(call.body.query.kind, "HogQLQuery");
  }
});

test("the issue body names checks, surfaces and versions and the run, never a count", () => {
  const body = issueBody({ "not-allowed": ["chrome 3.1.2"], "failure-rate": [], "no-outcome": ["app-ios 3.1.0"] }, "https://example.invalid/run/1", new Date("2026-12-21T00:00:00Z"));
  assert.match(body, /\*\*not-allowed\*\*.*chrome 3\.1\.2/);
  assert.match(body, /\*\*no-outcome\*\*.*app-ios 3\.1\.0/);
  assert.doesNotMatch(body, /failure-rate/);
  assert.match(body, /Run: https:\/\/example\.invalid\/run\/1/);
  assert.doesNotMatch(body.replace(/\d+\.\d+\.\d+/g, "").replace(/2026-12-21T00:00:00\.000Z/, "").replace(/\/run\/1/, "").replace(/72 hours|14 days/g, ""), /\d/);
});

test("the issue is opened once, updated while the alarm holds and closed when clear", () => {
  const opened = fakeGh([]);
  assert.equal(syncIssue({ gh: opened, alarm: true, body: "b\nRun: r1\nChecked: t1\n", runUrl: "r1" }), "opened");
  assert.deepEqual(opened.calls.at(-1), ["issue", "create", "--title", ISSUE_TITLE, "--body", "b\nRun: r1\nChecked: t1\n"]);
  const existing = [bot({ number: 7, title: ISSUE_TITLE, body: "b\nRun: r1\nChecked: t1\n" }), bot({ number: 8, title: "Purchase watch alert (old copy)", body: "" })];
  const same = fakeGh(existing);
  assert.equal(syncIssue({ gh: same, alarm: true, body: "b\nRun: r2\nChecked: t2\n", runUrl: "r2" }), "updated");
  assert.deepEqual(same.calls.map((c) => c.slice(0, 3)), [["issue", "list", "--state"], ["issue", "edit", "7"]]);
  const changed = fakeGh(existing);
  assert.equal(syncIssue({ gh: changed, alarm: true, body: "c\nRun: r2\nChecked: t2\n", runUrl: "r2" }), "updated (alarm changed)");
  assert.deepEqual(changed.calls.at(-1).slice(0, 3), ["issue", "comment", "7"]);
  const clear = fakeGh(existing);
  assert.equal(syncIssue({ gh: clear, alarm: false, body: "", runUrl: "r3" }), "closed");
  assert.deepEqual(clear.calls.at(-1).slice(0, 3), ["issue", "close", "7"]);
  const nothing = fakeGh([]);
  assert.equal(syncIssue({ gh: nothing, alarm: false, body: "", runUrl: "r3" }), "none");
  assert.equal(nothing.calls.length, 1);
});

test("only the workflow bot's issue is the alert issue: a same-titled issue from anyone else is ignored", () => {
  const outsider = { number: 9, title: ISSUE_TITLE, body: "", author: { login: "someone", is_bot: false } };
  const gh = fakeGh([outsider]);
  assert.equal(openIssue(gh), null);
  assert.ok(gh.calls[0].includes("--author") && gh.calls[0].includes("app/github-actions"));
  assert.equal(syncIssue({ gh, alarm: false, body: "", runUrl: "r" }), "none", "the outsider's issue is never closed");
  const opened = fakeGh([outsider]);
  assert.equal(syncIssue({ gh: opened, alarm: true, body: "b", runUrl: "r" }), "opened", "nor edited: the bot opens its own");
  assert.equal(openIssue(fakeGh([outsider, bot({ number: 10, title: ISSUE_TITLE, body: "" })])).number, 10);
});

test("main: no key fails a scheduled run and warns on a manual one", async () => {
  const scheduled = sink();
  assert.equal(await main(["run"], { env: { GITHUB_EVENT_NAME: "schedule" }, out: scheduled }), 1);
  assert.match(scheduled.text, /::error::purchase-watch could not run/);
  const manual = sink();
  assert.equal(await main(["run"], { env: { GITHUB_EVENT_NAME: "workflow_dispatch" }, out: manual }), 0);
  assert.match(manual.text, /::warning::purchase-watch skipped/);
});

test("main: an unlisted version's refusals are printed but do not alarm", async () => {
  const gh = fakeGh([]);
  const out = sink();
  assert.equal(await main(["run"], { env: { POSTHOG_AGENT_KEY: KEY }, fetch: posthog({ ...quiet, failedByReason: [["chrome", "9.9.9", "web", "not_allowed", 50]] }), gh, out }), 0);
  assert.match(out.text, /not-allowed: clear/);
  assert.match(out.text, /does not admit \(expected; no alarm\): chrome 9\.9\.9 \(web channel\)/);
});

test("main: a PostHog failure leaves the issue alone, an alarm fails the run", async () => {
  const gh = fakeGh([bot({ number: 3, title: ISSUE_TITLE, body: "x" })]);
  const out2 = sink();
  assert.equal(await main(["run"], { env: { POSTHOG_AGENT_KEY: KEY }, fetch: posthog(quiet, 503), gh, out: out2 }), 1);
  assert.equal(gh.calls.length, 0);
  assert.match(out2.text, /HTTP 503/);

  const gh3 = fakeGh([]);
  const out3 = sink();
  const env = { POSTHOG_AGENT_KEY: KEY, GITHUB_SERVER_URL: "https://github.example", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "42" };
  assert.equal(await main(["run"], { env, fetch: posthog({ ...quiet, noOutcome: [["app-macos", "3.1.0", "apple", 4, 4]] }), gh: gh3, out: out3 }), 1);
  assert.match(out3.text, /no-outcome: alarm \(app-macos 3\.1\.0 \(apple channel\)\)/);
  assert.match(gh3.calls.at(-1).at(-1), /Run: https:\/\/github\.example\/o\/r\/actions\/runs\/42/);
  assert.ok(!out3.text.includes(KEY));
  assert.doesNotMatch(out3.text.replace(/\d+\.\d+\.\d+/g, ""), /\d/, "no count in the log");

  const gh4 = fakeGh([bot({ number: 3, title: ISSUE_TITLE, body: "x" })]);
  const out4 = sink();
  assert.equal(await main(["run"], { env, fetch: posthog(quiet), gh: gh4, out: out4 }), 0);
  assert.match(out4.text, /alert issue closed/);

  const gh5 = fakeGh([]);
  const out5 = sink();
  assert.equal(await main(["run", "--dry-run"], { env, fetch: posthog({ ...quiet, failedByReason: [["chrome", "3.1.2", "web", "not_allowed", 2]] }), gh: gh5, out: out5 }), 0);
  assert.equal(gh5.calls.length, 0);
  assert.match(out5.text, /dry run; no issue changed/);

  assert.equal(await main(["watch"], { env, out: sink() }), 2);
});
