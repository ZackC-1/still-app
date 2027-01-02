# Still agent instructions

These instructions apply to every coding agent working in this repository. Claude Code, Codex
Personal, and Codex Work are separate runtimes, but they share the repository as their durable
Compound Engineering brain.

## Start every task here

1. Read [`STRATEGY.md`](STRATEGY.md) for product direction and non-negotiable product truths.
2. Read [`docs/README.md`](docs/README.md), use [`docs/PRODUCT.md`](docs/PRODUCT.md) for current
   release behavior, and read the relevant architecture, specification, ADR, or
   release runbook for the task.
3. Search [`docs/solutions/`](docs/solutions/) for prior decisions, failed approaches, and reusable
   fixes before investigating from scratch.
4. If resuming another agent's unfinished work, read the referenced file in
   [`docs/handoffs/`](docs/handoffs/) and verify its claims against Git and the current code.
5. Inspect `git status --short --branch`. Preserve unrelated changes and never assume an uncommitted
   file is disposable.

6. Follow [`docs/MEMORY.md`](docs/MEMORY.md): claude-mem is the only memory tool for this
   repository ([ADR 0007](docs/adr/0007-claude-mem-is-the-agent-memory-tool.md)). Use the Still
   context it loads at session start and search it before substantive work. It records the session
   on its own, so keep credentials, customer data and private account details out of the session.
   Do not read from or write to Mem0 or any other memory service here.

The complete shared-brain workflow is documented in
[`docs/SHARED-BRAIN.md`](docs/SHARED-BRAIN.md).

## CodeGraph: query structure before reading source

This project has a CodeGraph MCP server backed by a tree-sitter knowledge graph.

For questions about how code works, where a symbol is defined, what calls what, or what a change
would affect, the first tool call must be `codegraph_context` or `codegraph_search`. Prefer:

| Question | Tool |
|---|---|
| Focused context for a task or subsystem | `codegraph_context` |
| Find a symbol or definition | `codegraph_search` |
| Find callers or callees | `codegraph_callers` / `codegraph_callees` |
| Estimate change impact | `codegraph_impact` |
| Read a surfaced symbol's source | `codegraph_explore` |
| List indexed files or check health | `codegraph_files` / `codegraph_status` |

Do not repeat CodeGraph work with a grep-and-read loop. Use `rg` and direct file reads for literal
text, documentation, generated artifacts, or a specific file already surfaced by the graph.

For architecture or trace questions, answer directly with a small graph sequence: start with
`codegraph_context`, then use one `codegraph_explore` call for the surfaced symbols when source is
needed. Do not delegate repository exploration to a subagent, chain `codegraph_search` and repeated
`codegraph_node` calls, or loop over files that one graph query can return. Trust the parsed graph
results. After writing code, allow for the index watcher's short debounce before querying changed
symbols again.

If `.codegraph/` is missing, build it automatically before starting: run `codegraph init -i` from
the top of the working tree, wait for it to finish, then continue. A Git worktree needs its own
index. If indexing fails, say so in one line and use `rg` and direct file reads for that task.

## Compound Engineering loop

Use the same loop in every harness; only the invocation syntax differs.

| Purpose | Claude Code | Codex |
|---|---|---|
| Establish project tooling | `/ce-setup` | `$ce-setup` |
| Explore a direction | `/ce-ideate` | `$ce-ideate` |
| Clarify requirements | `/ce-brainstorm` | `$ce-brainstorm` |
| Produce an implementation plan | `/ce-plan` | `$ce-plan` |
| Execute an approved plan | `/ce-work` | `$ce-work` |
| Capture a durable learning | `/ce-compound` | `$ce-compound` |
| Refresh stale solution docs | `/ce-compound-refresh` | `$ce-compound-refresh` |
| Search supported local session history | `/ce-sessions` | `$ce-sessions` |

The normal delivery loop is:

```text
strategy/specification -> brainstorm when needed -> plan -> work -> verify -> compound
```

Do not invoke every skill mechanically. Use only the stages that add value for the task, but always
perform the read-first check and capture reusable learning after non-trivial work.

## Durable brain contract

Repository files are the authoritative source of shared memory. claude-mem adds cross-session
retrieval of project context under the [Still memory protocol](docs/MEMORY.md); it does not replace
repository evidence.

- `STRATEGY.md` records durable product direction and outcome priorities.
- `CONCEPTS.md` records the project's shared domain vocabulary — the agreed names for entities,
  named processes, and status concepts. Use these names; map synonyms back to them.
- `docs/ARCHITECTURE.md` records the current runtime map and module boundaries.
- `docs/adr/` records accepted architectural decisions.
- `docs/solutions/` records verified, reusable learnings from solved problems.
- `docs/plans/` records bounded implementation intent and verification scenarios.
- `docs/handoffs/` records temporary state when work must move between agents or sessions.
- `docs/release/` records operational store and deployment truth.
- `docs/release/history/` records per-release plans, build plans, screenshots, and release files by version (v1, v2, v3, …).

Before creating a solution document, check for overlap. Update an existing document when it covers
the same problem, root cause, and solution. Never put speculation, current status, secrets, or a raw
chat transcript in `docs/solutions/`.

When a non-trivial problem is solved, run the harness-appropriate `ce-compound` workflow or follow
[`docs/solutions/README.md`](docs/solutions/README.md) manually. Commit the resulting documentation
with the code that proves it whenever practical.

## Plans and handoffs

- Use a dated plan in `docs/plans/` for multi-file changes, migrations, or work with meaningful risk.
- Keep a plan's status and verification evidence current while it is active.
- Use `docs/handoffs/` only when another agent or future session must resume unfinished work.
- A handoff must name the branch, commit, dirty files, completed work, remaining work, verification,
  and blockers. Use [`docs/handoffs/_template.md`](docs/handoffs/_template.md).
- Archive (do not delete) a handoff after its work is merged or superseded. Promote reusable lessons into
  `docs/solutions/`; do not let handoffs become a second permanent knowledge store.

## Multi-agent Git safety

- Give concurrent agents separate branches and, whenever possible, separate worktrees.
- Before starting, fetch and base new work on the current `origin/main`.
- Never reset, overwrite, delete, or reformat another agent's changes to make a task easier.
- Keep commits scoped and intentional. Do not commit local secrets, generated packages, build output,
  or unrelated edits.
- Merge through the protected-branch workflow. After a merge, update other worktrees with a safe
  fast-forward or an explicit rebase/merge appropriate to their state.
- When store review is pending, do not alter or resubmit a store artifact merely to synchronize Git.
  Follow the current release runbook and record portal-only changes in the operational handoff.

## Product truths that must remain consistent

- Still removes YouTube Shorts and Instagram/Facebook Reels and blocks the TikTok website
  for free on supported web surfaces without an account.
- Sign-in is optional and enables free cross-device settings sync. It must never gate blocking.
- The current goal is adoption growth and a Still Pro that pays for the product. Do not promise
  permanent free pricing. Free blocking and sync must never gain a purchase requirement, a time
  limit, a trial or an account requirement. Still Pro is the only approved purchase: optional
  extras sold as a one-time lifetime purchase (V3, D514) and, from the owner decision of
  21 Dec 2026, also as monthly and yearly subscriptions, with a free trial of the extras. A trial
  or plan never gates the free outcome; when a trial or subscription ends, only the Pro extras turn
  off and free blocking keeps working. Lifetime is the plan the offer recommends. Both paid-tier
  flags remain disabled in shipped 2.x builds; preserve RevenueCat identity, historical
  entitlements, and purchase infrastructure.
- Everyone who has already bought Still (Still Pro, or the 1.x paid tier, which restores as Still Pro
  on sign-in) keeps lifetime access to all of the Still Pro features, including Pro features added later,
  whatever new pricing models are added. No Pro feature may be removed from what a past buyer gets; tests in
  `scripts/release/customer-protection.test.mjs` fail if one is. No job or agent may delete, archive, rename, remap or
  unmap a product, price or entitlement that a past purchase depends on, or take away an access
  right. A subscription or trial never replaces, shortens or downgrades a lifetime right, its expiry
  removes only the subscription or trial right, Still never offers a trial or subscription to
  anyone it knows owns lifetime, and the server refuses a web subscription checkout for them. A new plan maps onto an existing benefit (for example the same Still Pro entitlement) and
  is added to [`config/protected-purchases.json`](config/protected-purchases.json) in the same
  change. Payment and store jobs check every plan with `scripts/release/customer-protection.mjs`.
- Mobile support means websites opened in Safari on iPhone and iPad. Firefox on Android is deferred
  to a later update; its code paths stay, but no release copy promises it. Still does not block
  short-form video inside native YouTube, Instagram, Facebook, or TikTok apps.
- Say "every supported surface," never "everywhere."
- Product analytics follows [ADR 0004](docs/adr/0004-first-party-usage-analytics.md): a closed event
  schema with no pages, videos or searches, no fingerprinting, a per-device off switch, never used
  for advertising. New events need a privacy review and matching store declarations.
- Still does not collect browsing history. Host permissions remain limited to the four documented
  services and must never expand to `<all_urls>` without an explicit product and privacy review.
- Optimize first for qualified downloads, then reliable activation and continued use, while making
  supported surfaces and optional sign-in clear.

## Verification and completion

Run checks proportional to the change. The normal repository gates are:

```bash
pnpm lint
pnpm typecheck
pnpm -r --workspace-concurrency=1 --if-present test
pnpm build
pnpm exec playwright test --project=fixtures
```

Run the package tests one package at a time on a development machine. `pnpm test` starts every
package at once, and the popup tests that mount real UI then exceed their 5-second limit on a busy
machine and fail without a defect. CI still runs `pnpm test`, which also covers the repository-level
`node --test` suites.

Apple changes also require the relevant StillKit/Xcode checks and the human-gated device procedures
in `docs/release/`. Supabase changes require the relevant Deno checks, tests, migration review, and
deployment gates.

Any change a purchase depends on (a store release, a price, a store or payment catalog, a purchase
secret, the production sales list or a store portal setting) must pass the
[purchase gate](docs/release/purchase-gate.md) before and after it: run
`gh workflow run purchase-gate.yml --ref main` and read its receipt, or
`node scripts/release/purchase-gate.mjs check --offline` locally. The release and production deploy
workflows run it themselves. A refusal is fixed at its cause, never by bypassing the gate.

Do not claim completion without recording what was actually verified. If verification is impossible,
state exactly what remains and why.

## Secrets and external systems

- Never place credentials, tokens, private keys, customer data, or store secrets in plans, handoffs,
  solution docs, commits, or chat output.
- Treat App Store Connect, Chrome Web Store, Firefox AMO, RevenueCat, Supabase production, DNS, and
  payment changes as external state. Confirm scope before destructive or irreversible actions.
- Portal status is time-sensitive. Verify it directly before acting, then record only the minimum
  operational fact needed in the appropriate release document.
