#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadExperimentState, postHogClient, readWeeklySummary, writeWeeklySummary } from "./posthog-config.mjs";
import { collectExperimentReport } from "./experiment-report.mjs";

const repository = "ZackC-1/still-app";
const issueTitle = "Still Pro experiment status";
const publicStatus = {
  setup: "The setup offer experiment is running.",
  paywall: "The paywall experiment is running.",
  complete: "The experiments have finished.",
};

function check(ok) {
  if (!ok) throw Error("Unverified experiment state");
}

async function readPair(client) {
  const [first, second] = await Promise.all(["E1", "E2"].map(id => loadExperimentState(client, id)));
  check(first && second && first.experimentId !== second.experimentId && first.flagId !== second.flagId);
  check(second.status === "draft" ||
    (first.status === "ended" && Date.parse(first.endDate) <= Date.parse(second.startDate)));
  return [first, second];
}

function decisionNote(state, variant) {
  return `Selected ${variant} for ${state.id} experiment ${state.experimentId}, flag ${state.flagId}, started ${state.startDate}.`;
}

async function confirmDecision(client, state) {
  const selected = state.variants.find(v => v.rollout_percentage === 100);
  const summary = await readWeeklySummary(client);
  check(selected && summary?.endsWith(decisionNote(state, selected.key)));
}

async function transition(client, pair, index, variant) {
  const before = pair[index];
  const launching = before.status === "draft";
  check(launching ? variant === undefined :
    before.status === "running" && before.variants.some(v => v.key === variant));
  if (launching && index === 1) await confirmDecision(client, pair[0]);
  check(isDeepStrictEqual(pair, await readPair(client)));
  const action = launching ? "launch" : "ship_variant";
  const reply = await client("POST", `experiments/${before.experimentId}/${action}/`,
    launching ? {} : { variant_key: variant });
  check(reply.id === before.experimentId);
  const next = await readPair(client);
  const after = next[index];
  check(isDeepStrictEqual(next[1 - index], pair[1 - index]) &&
    after.experimentId === before.experimentId && after.flagId === before.flagId &&
    after.status === (launching ? "running" : "ended"));
  if (!launching) {
    check(after.startDate === before.startDate &&
      after.variants.find(v => v.key === variant)?.rollout_percentage === 100);
  }
  return next;
}

export async function runManager(client, { apply = false, now = new Date(), report = collectExperimentReport } = {}) {
  check(typeof apply === "boolean");
  const pair = await readPair(client);
  if (pair[1].status === "ended") {
    await confirmDecision(client, pair[1]);
    return { status: "complete", plan: "No further experiment changes." };
  }
  const index = pair[0].status === "ended" ? 1 : 0;
  const current = pair[index];
  const status = index === 0 ? "setup" : "paywall";
  if (current.status === "draft") {
    if (!apply && index === 1) await confirmDecision(client, pair[0]);
    if (apply) {
      if (index === 0) await writeWeeklySummary(client, "Setup offer experiment ready to start. No winner yet.");
      await transition(client, pair, index);
    }
    return { status, plan: index === 0 ? "Start the setup offer experiment." : "Start the paywall experiment." };
  }

  const result = await report(client, current, now);
  check(result.id === current.id && typeof result.summary === "string" && result.summary.trim().length > 0);
  const elapsed = now.getTime() - Date.parse(current.startDate);
  check(elapsed >= 0);
  const expired = elapsed >= 56 * 86_400_000;
  if (result.action === "wait") {
    check(!expired && result.variant === null);
    if (apply) await writeWeeklySummary(client, result.summary);
    return { status, plan: "Continue the current experiment. No winner yet." };
  }
  check((result.action === "ship" && !expired && current.variants.some(v => v.key === result.variant)) ||
    (result.action === "keep-control" && expired && result.variant === "control"));
  if (apply) {
    // Keep the private sample and decision available even when the shipment response is lost.
    await writeWeeklySummary(client, `${result.summary}\n\n${decisionNote(current, result.variant)}`);
    const ended = await transition(client, pair, index, result.variant);
    if (index === 0) await transition(client, ended, 1);
  }
  return index === 0
    ? { status: "paywall", plan: "Finish the setup offer experiment and start the paywall experiment." }
    : { status: "complete", plan: "Finish the paywall experiment." };
}

const marker = "<!-- still-app/experiment-manager -->";
function owned(issue) {
  return issue.title === issueTitle && !issue.pull_request && issue.user?.login === "github-actions[bot]" &&
    issue.user.type === "Bot" && issue.body?.startsWith(marker + "\n");
}

export function syncStatus(status, gh) {
  check(Object.hasOwn(publicStatus, status));
  const path = `repos/${repository}/issues`;
  const pages = gh([path + "?state=all&per_page=100&creator=github-actions%5Bbot%5D", "--paginate", "--slurp"]);
  check(Array.isArray(pages) && pages.length > 0 && pages.every(Array.isArray));
  const matches = pages.flat().filter(owned);
  check(matches.length <= 1);
  const [current] = matches;
  const body = `${marker}\n${publicStatus[status]}`;
  const state = status === "complete" ? "closed" : "open";
  if (current?.body === body && current.state === state) return;
  if (current) check(Number.isSafeInteger(current.number) && current.number > 0);
  const updated = current
    ? gh([`${path}/${current.number}`, "--method", "PATCH", "-f", `body=${body}`, "-f", `state=${state}`])
    : gh([path, "--method", "POST", "-f", `title=${issueTitle}`, "-f", `body=${body}`]);
  check(owned(updated) && updated.body === body && (!current || updated.number === current.number));
  if (!current && state === "closed") {
    check(Number.isSafeInteger(updated.number) && updated.number > 0);
    const closed = gh([`${path}/${updated.number}`, "--method", "PATCH", "-f", "state=closed"]);
    check(owned(closed) && closed.number === updated.number && closed.state === "closed" && closed.body === body);
  } else check(updated.state === state);
}

function checkActivation(env) {
  check(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_ACTIONS === "true" && ["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) &&
    /^[a-f0-9]{40}$/.test(env.STILL_PRO_EXPERIMENT_RELEASE_SHA));
}

export async function main(argv, { env = process.env, out = console.log, client, gh } = {}) {
  const [mode = "plan"] = argv;
  if (argv.length > 1 || !["apply", "plan", "status"].includes(mode)) return 2;
  try {
    if (mode !== "plan") checkActivation(env);
    if (mode === "status") {
      syncStatus(env.EXPERIMENT_STATUS, gh ?? (args => JSON.parse(execFileSync("gh", ["api", ...args], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN },
      }))));
    } else {
      const result = await runManager(client ?? postHogClient({ key: env.POSTHOG_CONFIG_KEY }), { apply: mode === "apply" });
      out(mode === "apply" ? result.status : result.plan);
    }
    return 0;
  } catch {
    out("Experiment job stopped. Check the private project before retrying.");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
