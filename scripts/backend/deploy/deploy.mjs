// Protected exact-change deploy for the hosted Supabase database (CP-033, owner decision 9).
//
// One workflow run deploys ONE exact change: a commit on main plus the exact list of pending
// migration files. The plan job (no secrets) binds commit, file hashes, tooling and expected
// migration history into a digest and replays the change on a throwaway database inside the
// runner. The apply job (GitHub environment `supabase-production`: main only, no admin bypass; no
// owner approval since 21 Dec 2026) re-derives the same digest, refuses unexpected hosted history, applies only the listed
// migrations with the pinned Supabase CLI and then runs read-only verification queries.
// Before the secret step it also refuses if main moved and changed any planned file since dispatch.
//
// Public logs: on the production target nothing from the CLI, psql or Postgres is printed raw
// (an error DETAIL can quote row values). Only fixed categories, SQLSTATE codes, planned file
// names and counts per verification issue class appear. Full text only in the local rehearsal.
//
// No rollback: a failure stops, reports what is known, and requires a reviewed fix-forward.
// Dependency-free on purpose (node built-ins only): the secret-bearing job installs nothing.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const ENVIRONMENT_NAME = "supabase-production";
export const OWNER_REVIEWER_ID = 257643931; // GitHub user ZackC-1
export const CLI_VERSION = "2.119.0";
export const CLI_TARBALL_SHA256 =
  "bf1c3ae93be98533eb8a3105dbf4564bd0b2d9dc24690d8a920f980ef975c1b4";
export const MIGRATIONS_DIR = "supabase/migrations";
export const VERIFY_DIR = "scripts/backend/deploy/verify";
export const OPERATIONS_DIR = "scripts/backend/deploy/operations";
/** Plan kind of an owner-approved operation (pause/resume settings sync); see operations.mjs. */
export const OPERATION_KIND = "supabase-exact-operation";
export const CONFIG_PATH = "supabase/config.toml";
export const TOOLING_PATHS = Object.freeze([
  ".github/workflows/supabase-production-deploy.yml",
  "scripts/backend/deploy/deploy.mjs",
  "scripts/backend/deploy/operations.mjs",
  "scripts/backend/deploy/replay.sh",
  "scripts/backend/deploy/sql/catalog-facts.sql",
  "scripts/backend/deploy/sql/migration-history.sql",
  "scripts/backend/deploy/sql/rehearsal-data-fingerprint.sql",
  "scripts/backend/deploy/sql/role-facts.sql",
  "scripts/backend/deploy/sql/server-version.sql",
  "scripts/release/sales-list.mjs",
]);
const isOperation = (plan) => plan?.kind === OPERATION_KIND;
/** Plan kind of the qa-sandbox-secrets operation (qa-secrets.mjs via qa-secrets-operation.mjs). */
const SECRETS_KIND = "supabase-qa-secrets";
const SECRETS_OPERATION = "qa-sandbox-secrets";
/** Loaded on demand, like operations.mjs, to keep this module free of import cycles. */
const secretsOperation = () => import("./qa-secrets-operation.mjs");
/** Plan kind of the four analytics-subjects operations (analytics-subjects.mjs, loaded on demand). */
const ANALYTICS_KIND = "supabase-analytics-subjects";
const isAnalyticsName = (operation) => /^analytics-/.test(operation);
const analyticsOperations = () => import("./analytics-subjects.mjs");
/**
 * Plan kind of the purchase operations and review-signin-function (purchase-operations.mjs,
 * loaded on demand).
 */
const PURCHASE_KIND = "supabase-purchase-operations";
const isPurchaseName = (operation) =>
  /^purchase-/.test(operation) || operation === "review-signin-function";
const purchaseOperations = () => import("./purchase-operations.mjs");
/** Loaded on demand: operations.mjs imports this module, so a static import would be a cycle. */
const operations = () => import("./operations.mjs");
const HISTORY_SQL = "scripts/backend/deploy/sql/migration-history.sql";
const FACTS_SQL = "scripts/backend/deploy/sql/catalog-facts.sql";
const MIGRATION_FILE = /^([0-9]{4,14})_([a-z0-9_]+)\.sql$/;
const FUNCTION_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** A deliberate, explained stop. `category` is a fixed code that is safe to print publicly. */
export class Refusal extends Error {
  constructor(category, message) {
    super(message ?? category);
    this.category = category;
  }
}

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

// ── Inputs ─────────────────────────────────────────────────────────────────────────────────────

export function parseList(text, pattern, label) {
  const items = String(text ?? "")
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!pattern.test(item))
      throw new Refusal(
        "input-invalid",
        `Invalid ${label}: use bare file or function names`,
      );
  }
  if (new Set(items).size !== items.length)
    throw new Refusal("input-invalid", `Duplicate ${label}`);
  return items;
}

export function parseInputs({ sha, migrations, functions }) {
  if (!/^[0-9a-f]{40}$/.test(String(sha ?? ""))) {
    throw new Refusal(
      "input-invalid",
      "Commit must be a full 40-character lowercase SHA",
    );
  }
  const migrationList = parseList(
    migrations,
    MIGRATION_FILE,
    "migration file name",
  );
  if (migrationList.length === 0)
    throw new Refusal("input-invalid", "List at least one migration file");
  const functionList = parseList(functions, FUNCTION_NAME, "function name");
  if (functionList.length > 0) {
    // Arbitrary function lists lack a closed source/readback contract. The fixed QA
    // function operation is selected separately and never accepts this generic list.
    throw new Refusal(
      "functions-unsupported",
      "Edge Function deploys are not supported by this workflow; leave the function list empty",
    );
  }
  return { sha, migrations: migrationList, functions: functionList };
}

export function migrationParts(file) {
  const match = MIGRATION_FILE.exec(file);
  if (!match)
    throw new Refusal(
      "migration-name-invalid",
      "Unexpected migration file name in repository",
    );
  return { file, version: match[1], name: match[2] };
}

// ── Git (read-only) ────────────────────────────────────────────────────────────────────────────

export function makeGit(exec, cwd) {
  const git = async (args, { allowFail = false } = {}) => {
    const result = await exec("git", args, { cwd, binary: true });
    if (result.code !== 0 && !allowFail)
      throw new Refusal("git-failed", `git ${args[0]} failed`);
    return result;
  };
  return {
    async commit(ref) {
      const result = await git(
        ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
        {
          allowFail: true,
        },
      );
      if (result.code !== 0)
        throw new Refusal(
          "commit-unknown",
          "Commit not found in this checkout",
        );
      return result.stdout.toString("utf8").trim();
    },
    async isAncestor(ancestor, descendant) {
      const result = await git(
        ["merge-base", "--is-ancestor", ancestor, descendant],
        { allowFail: true },
      );
      if (result.code === 0) return true;
      if (result.code === 1) return false;
      throw new Refusal("git-failed", "Ancestry check failed");
    },
    async files(commit, dir) {
      const result = await git(
        ["ls-tree", "-z", "--name-only", `${commit}:${dir}`],
        { allowFail: true },
      );
      if (result.code !== 0) return [];
      return result.stdout.toString("utf8").split("\0").filter(Boolean).sort();
    },
    async onFirstParent(commit, main) {
      const result = await git(["rev-list", "--first-parent", main]);
      return result.stdout.toString("utf8").split("\n").includes(commit);
    },
    async blob(commit, path) {
      const result = await git(["cat-file", "blob", `${commit}:${path}`], {
        allowFail: true,
      });
      return result.code === 0 ? result.stdout : null;
    },
  };
}

export async function migrationsAt(git, commit) {
  const entries = (await git.files(commit, MIGRATIONS_DIR)).filter((name) =>
    name.endsWith(".sql"),
  );
  const parsed = entries
    .map(migrationParts)
    .sort((a, b) => compareVersions(a.version, b.version));
  if (new Set(parsed.map((m) => m.version)).size !== parsed.length) {
    throw new Refusal(
      "migration-version-duplicate",
      "Two migration files share a version",
    );
  }
  return parsed;
}

function compareVersions(a, b) {
  return a.length === b.length
    ? a < b
      ? -1
      : a > b
        ? 1
        : 0
    : a.length - b.length;
}

// ── Verification SQL contract ──────────────────────────────────────────────────────────────────

/** Defense in depth only; the runner also forces a read-only session. */
export function lintVerificationSql(text) {
  const stripped = String(text)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .trim();
  if (!/^(with|select)\b/i.test(stripped)) {
    throw new Refusal(
      "verification-sql-invalid",
      "Verification must be a single SELECT",
    );
  }
  const semicolons = stripped.match(/;/g)?.length ?? 0;
  if (semicolons !== 1 || !stripped.endsWith(";")) {
    throw new Refusal(
      "verification-sql-invalid",
      "Verification must be exactly one statement ending in ;",
    );
  }
  const forbidden =
    /\b(insert|update|delete|merge|truncate|alter|create|drop|grant|revoke|copy|call|do|set|reset|begin|start|commit|rollback|savepoint|vacuum|analyze|refresh|lock|notify|listen|prepare|execute|comment|reindex|cluster|discard|security|into|set_config|nextval|setval|dblink\w*|lo_\w+|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_notify|pg_advisory\w*)\b/i;
  const hit = forbidden.exec(stripped);
  if (hit)
    throw new Refusal(
      "verification-sql-invalid",
      `Verification uses a forbidden keyword: ${hit[1].toLowerCase()}`,
    );
  return true;
}

// ── Ordering between migrations listed together ──────────────────────────────────────────────

const ROUTINE = /([a-z_][a-z0-9_]*)\s*\.\s*([a-z_][a-z0-9_]*)\s*\(/g;

export function stripComments(sql) {
  return String(sql)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .toLowerCase();
}

/**
 * Schema-qualified routines a migration changes: created or replaced, altered (including its
 * configuration), dropped, or named in a GRANT/REVOKE on functions. `schema.*` marks a statement
 * that covers every function in a schema. Dynamic SQL is not seen; that limit is why the rule
 * below is a refusal, never permission.
 */
export function routinesChanged(sql) {
  const text = stripComments(sql);
  const names = new Set();
  for (const m of text.matchAll(
    /\b(?:create\s+(?:or\s+replace\s+)?|alter\s+|drop\s+)(?:function|procedure)\s+(?:if\s+exists\s+)?([a-z_][a-z0-9_]*)\s*\.\s*([a-z_][a-z0-9_]*)\s*\(/g,
  ))
    names.add(`${m[1]}.${m[2]}`);
  for (const m of text.matchAll(
    /\b(?:grant|revoke)\b[^;]*?\bon\s+(?:function|routine|procedure)s?\s+([^;]*?)\s+(?:to|from)\b/g,
  ))
    for (const r of m[1].matchAll(ROUTINE)) names.add(`${r[1]}.${r[2]}`);
  for (const m of text.matchAll(
    /\bon\s+all\s+(?:functions|routines|procedures)\s+in\s+schema\s+([a-z_][a-z0-9_]*)/g,
  ))
    names.add(`${m[1]}.*`);
  return names;
}

/** Schema-qualified routines a verification query names in a string literal, e.g. 'public.f(...)'. */
export function routinesPinned(verificationSql) {
  const names = new Set();
  for (const literal of stripComments(verificationSql).matchAll(
    /'((?:[^']|'')*)'/g,
  ))
    for (const r of literal[1].matchAll(ROUTINE)) names.add(`${r[1]}.${r[2]}`);
  return names;
}

/**
 * Refuse a plan in which a later listed migration changes a routine that an earlier listed
 * migration's post-apply verification pins. All verifications run after the whole push, so the
 * earlier check would judge the later migration's state and fail after the apply. Such
 * migrations deploy one at a time, each verified before the next.
 */
export function assertIndependentVerifications(migrations) {
  for (let i = 0; i < migrations.length; i++) {
    const pinned = routinesPinned(migrations[i].verificationText);
    for (let j = i + 1; j < migrations.length; j++) {
      const changed = routinesChanged(migrations[j].text);
      const hit = [...pinned].filter(
        (name) => changed.has(name) || changed.has(`${name.split(".")[0]}.*`),
      );
      if (hit.length > 0) {
        throw new Refusal(
          "verification-overlap",
          `${migrations[j].file} changes ${hit.sort().join(", ")}, which the post-apply check of ${migrations[i].file} pins; deploy ${migrations[i].file} alone and verify it first`,
        );
      }
    }
  }
}

// ── Plan ───────────────────────────────────────────────────────────────────────────────────────

export async function createDeployPlan({
  git,
  sha,
  migrations,
  functions = "",
  mainRef = "HEAD",
}) {
  const inputs = parseInputs({ sha, migrations, functions });
  const mainCommit = await git.commit(mainRef);
  if ((await git.commit(inputs.sha)) !== inputs.sha)
    throw new Refusal("commit-unknown", "Commit not found");
  if (!(await git.isAncestor(inputs.sha, mainCommit))) {
    throw new Refusal(
      "not-on-main",
      "The commit is not on main; only merged, reviewed commits can be deployed",
    );
  }

  const atSha = await migrationsAt(git, inputs.sha);
  const listed = inputs.migrations
    .map(migrationParts)
    .sort((a, b) => compareVersions(a.version, b.version));
  const atShaFiles = new Set(atSha.map((m) => m.file));
  for (const m of listed) {
    if (!atShaFiles.has(m.file))
      throw new Refusal(
        "migration-missing",
        `${m.file} does not exist at that commit`,
      );
  }
  const tail = atSha.slice(atSha.length - listed.length);
  if (
    canonical(tail.map((m) => m.file)) !== canonical(listed.map((m) => m.file))
  ) {
    throw new Refusal(
      "not-pending-tail",
      "The listed migrations must be exactly the newest migrations at that commit (no gaps, nothing left out)",
    );
  }
  const prior = atSha.slice(0, atSha.length - listed.length);
  if (prior.length === 0)
    throw new Refusal(
      "no-prior-history",
      "A first-ever migration is out of scope",
    );

  // Every migration at the target must be byte-identical on main, and main must not hold a
  // different set of migrations up to the newest listed version.
  const highest = listed[listed.length - 1].version;
  const atMain = await migrationsAt(git, mainCommit);
  const mainUpTo = atMain
    .filter((m) => compareVersions(m.version, highest) <= 0)
    .map((m) => m.file);
  if (canonical(mainUpTo) !== canonical(atSha.map((m) => m.file))) {
    throw new Refusal(
      "main-history-diverges",
      "Main's migrations up to this change differ from the commit's",
    );
  }
  const hashed = [];
  const sourceText = new Map();
  for (const m of atSha) {
    const path = `${MIGRATIONS_DIR}/${m.file}`;
    const bytes = await git.blob(inputs.sha, path);
    const onMain = await git.blob(mainCommit, path);
    if (!bytes || !onMain || sha256(bytes) !== sha256(onMain)) {
      throw new Refusal(
        "migration-changed-on-main",
        `${m.file} differs between the commit and main`,
      );
    }
    hashed.push({ ...m, sha256: sha256(bytes) });
    sourceText.set(m.file, bytes.toString("utf8"));
  }
  const byFile = new Map(hashed.map((m) => [m.file, m]));

  // Verification, invariant and config bytes must also be identical on main, so a commit that
  // reached main through a merge's second parent cannot bring a stale or weaker check.
  const boundFile = async (path, { optional = false, category }) => {
    const bytes = await git.blob(inputs.sha, path);
    const onMain = await git.blob(mainCommit, path);
    if (!bytes && !onMain && optional) return null;
    if (!bytes) throw new Refusal(category, `${path} missing at that commit`);
    if (!onMain || sha256(bytes) !== sha256(onMain)) {
      throw new Refusal(
        "file-changed-on-main",
        `${path} differs between the commit and main`,
      );
    }
    return { path, sha256: sha256(bytes), text: bytes.toString("utf8") };
  };
  const planned = [];
  const ordering = [];
  for (const m of listed) {
    const verification = await boundFile(`${VERIFY_DIR}/${m.file}`, {
      category: "verification-missing",
    });
    lintVerificationSql(verification.text);
    ordering.push({
      file: m.file,
      text: sourceText.get(m.file),
      verificationText: verification.text,
    });
    const invariant = await boundFile(invariantPath(m.file), {
      optional: true,
      category: "invariant-missing",
    });
    if (invariant) lintVerificationSql(invariant.text);
    const pick = (f) => (f ? { path: f.path, sha256: f.sha256 } : null);
    planned.push({
      ...byFile.get(m.file),
      verification: pick(verification),
      invariant: pick(invariant),
    });
  }
  assertIndependentVerifications(ordering);
  // A migration-era commit may predate later Edge Function entries in config.toml. `db push`
  // never reads [functions.*] tables, so only the rest of the file must match main.
  const configBytes = await git.blob(inputs.sha, CONFIG_PATH);
  const configOnMain = await git.blob(mainCommit, CONFIG_PATH);
  if (!configBytes) throw new Refusal("config-missing", `${CONFIG_PATH} missing at that commit`);
  const configMigrationSha256 = sha256(migrationConfigText(configBytes.toString("utf8")));
  if (
    !configOnMain ||
    sha256(migrationConfigText(configOnMain.toString("utf8"))) !== configMigrationSha256
  ) {
    throw new Refusal(
      "file-changed-on-main",
      `${CONFIG_PATH} database settings differ between the commit and main`,
    );
  }
  const config = { path: CONFIG_PATH, sha256: sha256(configBytes) };

  const tooling = [];
  for (const path of TOOLING_PATHS) {
    const bytes = await git.blob(mainCommit, path);
    if (!bytes) throw new Refusal("tooling-missing", `${path} missing on main`);
    tooling.push({ path, sha256: sha256(bytes) });
  }

  const history = (list) =>
    list.map(({ version, name }) => ({ version, name }));
  const manifest = {
    protocol: 1,
    kind: "supabase-exact-deploy",
    environment: ENVIRONMENT_NAME,
    revision: inputs.sha,
    workflowRevision: mainCommit,
    onFirstParent: await git.onFirstParent(inputs.sha, mainCommit),
    cli: { version: CLI_VERSION, tarballSha256: CLI_TARBALL_SHA256 },
    config: {
      path: config.path,
      sha256: config.sha256,
      migrationSha256: configMigrationSha256,
    },
    migrations: planned,
    functions: [],
    priorMigrations: hashed.filter(
      (m) => !planned.some((p) => p.file === m.file),
    ),
    expectedHistoryBefore: history(prior),
    expectedHistoryAfter: history(atSha),
    newerMigrationsOnMain: atMain.length - mainUpTo.length,
    tooling,
    recovery:
      "stop-and-fix-forward; never restore removed grants; no automatic rollback",
  };
  return { ...manifest, digest: sha256(canonical(manifest)) };
}

/** config.toml without its [functions.*] tables (Edge Function settings `db push` never reads). */
export function migrationConfigText(text) {
  // A multi-line string could hold a line that looks like a table header; never normalize one
  // (the byte-exact text is returned, so any difference is refused).
  if (/"""|'''/.test(String(text))) return String(text);
  const kept = [];
  let inFunctions = false;
  for (const line of String(text).split("\n")) {
    if (/^\s*\[/.test(line)) inFunctions = /^\s*\[functions\.[^\]]+\]\s*(#.*)?$/.test(line);
    if (!inFunctions) kept.push(line);
  }
  return kept.join("\n");
}

export const invariantPath = (file) =>
  `${VERIFY_DIR}/${file.replace(/\.sql$/, "")}.invariant.sql`;

/** Every file the deploy relies on, with its planned hash. */
export function boundFiles(plan) {
  if (plan?.kind === "supabase-exact-qa-functions") return plan.files;
  // The analytics operations bind their tooling, pinned SQL and bundled sources in one list.
  if (plan?.kind === ANALYTICS_KIND) return plan.files;
  // The purchase operations bind their tooling and bundled sources in one list.
  if (plan?.kind === PURCHASE_KIND) return plan.files;
  // The secrets operation binds its pinned SQL, role facts and its tooling.
  if (plan?.kind === SECRETS_KIND) return [...plan.files, ...plan.tooling];
  // An operation's apply uses only the deploy tooling and its own SQL and check.
  if (isOperation(plan)) return [...plan.tooling, plan.sql, plan.verification];
  return [
    // Deploy tooling (workflow, deploy.mjs, replay.sh, SQL helpers): main must not have
    // changed how the deploy runs or reads history while the approval was pending.
    ...plan.tooling,
    plan.config,
    ...plan.priorMigrations.map((m) => ({
      path: `${MIGRATIONS_DIR}/${m.file}`,
      sha256: m.sha256,
    })),
    ...plan.migrations.flatMap((m) => [
      { path: `${MIGRATIONS_DIR}/${m.file}`, sha256: m.sha256 },
      m.verification,
      ...(m.invariant ? [m.invariant] : []),
    ]),
  ];
}

/**
 * Staleness guard for a run that waited for approval while main moved. Passes when main's
 * current tip is still the dispatch revision, or when every bound file (deploy tooling, config,
 * every migration up to the change, verification and invariant queries) is byte-identical at
 * the tip and the tip holds exactly the planned migrations up to the newest planned version.
 */
export async function checkFreshness({ git, plan, tipRef }) {
  const tip = await git.commit(tipRef);
  if (tip === plan.workflowRevision) return { tip, mode: "tip-unchanged" };
  if (!(await git.isAncestor(plan.revision, tip))) {
    throw new Refusal(
      "main-moved",
      "The planned commit is no longer on main; plan again",
    );
  }
  for (const file of boundFiles(plan)) {
    const bytes = await git.blob(tip, file.path);
    // Migration plans bind config.toml by its database settings (see createDeployPlan).
    if (file === plan.config && plan.config.migrationSha256) {
      if (!bytes || sha256(migrationConfigText(bytes.toString("utf8"))) !== plan.config.migrationSha256) {
        throw new Refusal("main-moved", `main changed ${file.path} after dispatch; plan again`);
      }
      continue;
    }
    if (!bytes || sha256(bytes) !== file.sha256) {
      throw new Refusal(
        "main-moved",
        `main changed ${file.path} after dispatch; plan again`,
      );
    }
  }
  // An operation adds nothing to migration history, so newer migrations on main do not matter.
  if (
    isOperation(plan) || plan.kind === SECRETS_KIND || plan.kind === ANALYTICS_KIND ||
    plan.kind === PURCHASE_KIND
  )
    return { tip, mode: "files-identical" };
  if (plan.kind === "supabase-exact-qa-functions") {
    const history = (await migrationsAt(git, tip)).map(({ version, name }) => ({ version, name }));
    if (canonical(history) !== canonical(plan.expectedHistoryAfter))
      throw new Refusal("main-moved", "QA prerequisite history changed; plan again");
    return { tip, mode: "files-identical" };
  }
  const highest = plan.expectedHistoryAfter.at(-1).version;
  const atTip = (
    await migrationsAt(git, tip).catch(() => {
      throw new Refusal(
        "main-moved",
        "main's migrations are no longer valid; plan again",
      );
    })
  )
    .filter((m) => compareVersions(m.version, highest) <= 0)
    .map(({ version, name }) => ({ version, name }));
  if (canonical(atTip) !== canonical(plan.expectedHistoryAfter)) {
    throw new Refusal(
      "main-moved",
      "main's migrations changed after dispatch; plan again",
    );
  }
  return { tip, mode: "files-identical" };
}

export function assertSamePlan(plan, expectedDigest) {
  if (!/^[0-9a-f]{64}$/.test(String(expectedDigest ?? ""))) {
    throw new Refusal(
      "plan-digest-missing",
      "No plan digest from the plan job",
    );
  }
  const { digest, ...manifest } = plan;
  if (sha256(canonical(manifest)) !== digest || digest !== expectedDigest) {
    throw new Refusal(
      "plan-differs",
      "The re-derived plan differs from the plan shown for approval",
    );
  }
}

// ── Exact deploy directory ─────────────────────────────────────────────────────────────────────

/** Extract supabase/ at the exact commit; `prior` stage omits the listed migrations. */
export async function prepareWorkdir({ exec, cwd, plan, dir, stage }) {
  if (!["prior", "full"].includes(stage))
    throw new Refusal("input-invalid", "Unknown workdir stage");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const tarball = join(dir, ".source.tar");
  for (const [cmd, args] of [
    [
      "git",
      [
        "archive",
        "--format=tar",
        `--output=${tarball}`,
        plan.revision,
        "supabase",
        // An operation needs its own SQL folder; older commits (deployed for migrations) lack it.
        isOperation(plan) ? OPERATIONS_DIR : VERIFY_DIR,
      ],
    ],
    ["tar", ["-xf", tarball, "-C", dir]],
  ]) {
    const result = await exec(cmd, args, { cwd });
    if (result.code !== 0)
      throw new Refusal("workdir-failed", "Could not extract the exact commit");
  }
  await rm(tarball, { force: true });
  await rm(join(dir, "supabase", ".temp"), { recursive: true, force: true });
  if (stage === "prior" && !isOperation(plan)) {
    for (const m of plan.migrations)
      await rm(join(dir, MIGRATIONS_DIR, m.file), { force: true });
  }
  await verifyWorkdir({ plan, dir, stage });
}

export async function addListedMigrations({ exec, cwd, plan, dir }) {
  for (const m of plan.migrations) {
    const result = await exec(
      "git",
      ["cat-file", "blob", `${plan.revision}:${MIGRATIONS_DIR}/${m.file}`],
      {
        cwd,
        binary: true,
      },
    );
    if (result.code !== 0)
      throw new Refusal("workdir-failed", "Could not read a listed migration");
    await writeFile(join(dir, MIGRATIONS_DIR, m.file), result.stdout);
  }
  await verifyWorkdir({ plan, dir, stage: "full" });
}

export async function verifyWorkdir({ plan, dir, stage }) {
  // An operation's rehearsal database holds every migration at the commit, for either stage.
  const expected = isOperation(plan)
    ? plan.rehearsalMigrations
    : [...plan.priorMigrations, ...(stage === "full" ? plan.migrations : [])];
  const present = (await readdir(join(dir, MIGRATIONS_DIR)))
    .filter((f) => !f.startsWith("."))
    .sort();
  if (canonical(present) !== canonical(expected.map((m) => m.file).sort())) {
    throw new Refusal(
      "workdir-differs",
      "Deploy directory migrations differ from the plan",
    );
  }
  for (const m of expected) {
    if (
      sha256(await readFile(join(dir, MIGRATIONS_DIR, m.file))) !== m.sha256
    ) {
      throw new Refusal(
        "hash-mismatch",
        `${m.file} hash differs from the plan`,
      );
    }
  }
  if (sha256(await readFile(join(dir, CONFIG_PATH))) !== plan.config.sha256) {
    throw new Refusal(
      "hash-mismatch",
      "config.toml hash differs from the plan",
    );
  }
  const checked = isOperation(plan)
    ? [plan.sql, plan.verification]
    : plan.migrations.flatMap((m) => [
        m.verification,
        ...(m.invariant ? [m.invariant] : []),
      ]);
  for (const file of checked) {
    if (sha256(await readFile(join(dir, file.path))) !== file.sha256) {
      throw new Refusal(
        "hash-mismatch",
        `${file.path} hash differs from the plan`,
      );
    }
  }
}

// ── Database connection (never printed) ────────────────────────────────────────────────────────

export function parseDbUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    throw new Refusal(
      "db-url-invalid",
      "Database URL secret is missing or malformed",
    );
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.username ||
    !url.password ||
    !url.hostname ||
    url.hash
  ) {
    throw new Refusal(
      "db-url-invalid",
      "Database URL secret is missing or malformed",
    );
  }
  const decode = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      throw new Refusal(
        "db-url-invalid",
        "Database URL secret is missing or malformed",
      );
    }
  };
  return {
    raw: String(raw),
    user: decode(url.username),
    password: decode(url.password),
    rawUser: url.username,
    rawPassword: url.password,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port || "5432",
    database: decode(url.pathname.replace(/^\//, "")) || "postgres",
    sslmode: url.searchParams.get("sslmode"),
  };
}

export const isLoopback = (conn) =>
  ["127.0.0.1", "localhost", "::1"].includes(conn.host);

export function maskValues(conn) {
  const values = new Set([
    conn.raw,
    conn.password,
    conn.rawPassword,
    conn.user,
    conn.rawUser,
    conn.host,
  ]);
  for (const part of conn.user.split(/[.@]/)) values.add(part);
  return [...values]
    .filter((v) => typeof v === "string" && v.length >= 4 && v !== "postgres")
    .sort((a, b) => b.length - a.length);
}

export function redact(text, conn) {
  let out = String(text ?? "").replace(
    /postgres(?:ql)?:\/\/[^\s'"<>]+/gi,
    "[redacted-url]",
  );
  if (conn)
    for (const value of maskValues(conn)) out = out.split(value).join("***");
  return out;
}

function sslmodeFor(conn, target) {
  if (target === "production") {
    if (
      conn.sslmode &&
      !["require", "verify-ca", "verify-full"].includes(conn.sslmode)
    ) {
      throw new Refusal(
        "db-url-insecure",
        "Production database URL must not weaken TLS",
      );
    }
    return conn.sslmode ?? "require";
  }
  return "disable";
}

export function pgEnv(conn, target) {
  return {
    PGHOST: conn.host,
    PGPORT: conn.port,
    PGUSER: conn.user,
    PGPASSWORD: conn.password,
    PGDATABASE: conn.database,
    PGSSLMODE: sslmodeFor(conn, target),
    PGCONNECT_TIMEOUT: "20",
    PGAPPNAME: "still-exact-deploy",
  };
}

export function cliDbUrl(conn, target) {
  const host = conn.host.includes(":") ? `[${conn.host}]` : conn.host;
  return `postgresql://${encodeURIComponent(conn.user)}:${encodeURIComponent(conn.password)}@${host}:${conn.port}/${encodeURIComponent(conn.database)}?sslmode=${sslmodeFor(conn, target)}`;
}

/** True when output from tools may be shown in full (only the runner's own throwaway database). */
export const showsRawOutput = (target) => target === "local-replay";

/** Extracts only a SQLSTATE code and a planned migration file name from tool output. */
export function failureFacts(text, plannedFiles = []) {
  const source = String(text ?? "");
  const codes = [
    ...source.matchAll(/SQLSTATE[\s:=]*([0-9A-Z]{5})\b/g),
    // psql VERBOSITY=sqlstate: "ERROR:  42501", or with a script location prefix
    // "psql:/path/file.sql:12: ERROR:  42501".
    ...source.matchAll(
      /(?:^|:\s*)(?:ERROR|FATAL|PANIC):\s+([0-9A-Z]{5})\s*$/gm,
    ),
  ].map((m) => m[1]);
  let migration = null;
  let at = -1;
  for (const file of plannedFiles) {
    const index = source.lastIndexOf(file);
    if (index > at) [at, migration] = [index, file];
  }
  return { sqlstate: codes.at(-1) ?? "unknown", migration };
}

/**
 * Runs one bound read-only query file; returns the last output line. `vars` (environment name to
 * value) reach the query only through psql's environment, as psql variables named after the
 * lower-cased environment name; they never appear in argv.
 */
export async function runReadOnlySql({ exec, conn, target, file, cwd, vars = {} }) {
  const raw = showsRawOutput(target);
  const getenv = Object.keys(vars).flatMap((name) => {
    if (!/^STILL_OPERATION_[A-Z_]+$/.test(name))
      throw new Refusal("input-invalid", "Unexpected query input name");
    return ["-c", `\\getenv ${name.toLowerCase()} ${name}`];
  });
  const result = await exec(
    "psql",
    [
      "-X",
      "-q",
      "-A",
      "-t",
      "-v",
      "ON_ERROR_STOP=1",
      // Production errors carry only the SQLSTATE: no message, DETAIL or row values.
      "-v",
      `VERBOSITY=${raw ? "default" : "sqlstate"}`,
      ...getenv,
      "-c",
      "set session characteristics as transaction read only",
      "-c",
      "set statement_timeout = '60s'",
      "-c",
      "set lock_timeout = '10s'",
      "-f",
      file,
    ],
    { cwd, env: { ...pgEnv(conn, target), ...vars } },
  );
  if (result.code !== 0) {
    const { sqlstate } = failureFacts(result.stderr);
    const detail = raw
      ? redact(result.stderr, conn).slice(0, 2000)
      : `SQLSTATE ${sqlstate}`;
    const error = new Refusal(
      "sql-failed",
      `Read-only query failed: ${detail}`,
    );
    error.sqlstate = sqlstate;
    throw error;
  }
  const lines = result.stdout
    .toString()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "";
}

export function parseJsonArray(line, category) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Refusal(category, "Query output was not the expected JSON array");
  }
  if (!Array.isArray(value))
    throw new Refusal(category, "Query output was not the expected JSON array");
  return value;
}

/** Private invariant output contains non-negative counts or bounded MD5 fingerprints; never printed. */
export function parseRowCounts(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    value = null;
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length === 0 ||
    !Object.values(value).every(
      (n) =>
        (Number.isInteger(n) && n >= 0) ||
        (typeof n === "string" && /^[0-9a-f]{32}$/.test(n)),
    )
  )
    throw new Refusal(
      "row-count-output-invalid",
      "Row-count output was not the expected JSON object",
    );
  return line;
}

export function parseHistory(line) {
  const value = parseJsonArray(line, "history-unreadable");
  for (const entry of value) {
    if (
      !entry ||
      typeof entry.version !== "string" ||
      typeof entry.name !== "string" ||
      Object.keys(entry).length !== 2
    ) {
      throw new Refusal(
        "history-unreadable",
        "Migration history has an unexpected shape",
      );
    }
  }
  return value;
}

/** Compares migration history without ever returning its raw contents. */
export function compareHistory(observed, expected, { alreadyApplied } = {}) {
  const key = (e) => `${e.version}\u0000${e.name}`;
  const expectedKeys = new Set(expected.map(key));
  const observedKeys = new Set(observed.map(key));
  const unexpected = observed.filter((e) => !expectedKeys.has(key(e))).length;
  const missing = expected.filter((e) => !observedKeys.has(key(e))).length;
  const ok = canonical(observed) === canonical(expected);
  let category = "matches";
  if (!ok) {
    if (alreadyApplied && canonical(observed) === canonical(alreadyApplied))
      category = "already-applied";
    else if (unexpected > 0) category = "unexpected-entries";
    else if (missing > 0) category = "missing-entries";
    else category = "order-differs";
  }
  return {
    ok,
    category,
    observedCount: observed.length,
    expectedCount: expected.length,
    unexpected,
    missing,
  };
}

/** Extracts migration file names from `supabase db push --dry-run` output (text or JSON). */
export function parseDryRun(text) {
  const found = new Set();
  const source = String(text ?? "");
  for (const match of source.matchAll(/\b([0-9]{4,14}_[a-z0-9_]+\.sql)\b/g))
    found.add(match[1]);
  for (const candidate of source.match(/\{[\s\S]*\}/g) ?? []) {
    let value;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    for (const entry of Array.isArray(value?.migrations)
      ? value.migrations
      : []) {
      if (typeof entry === "string") {
        const base = entry.split("/").at(-1);
        found.add(base.endsWith(".sql") ? base : `${base}.sql`);
      } else if (
        entry &&
        typeof entry.version === "string" &&
        typeof entry.name === "string"
      ) {
        found.add(`${entry.version}_${entry.name}.sql`);
      }
    }
  }
  return [...found].sort();
}

// ── Orchestration ──────────────────────────────────────────────────────────────────────────────

export const LOCK_TIMEOUT = "15s";

async function supabasePush({ exec, conn, target, dir, dryRun }) {
  const args = [
    "db",
    "push",
    "--db-url",
    cliDbUrl(conn, target),
    "--workdir",
    dir,
    "--yes",
  ];
  if (dryRun) args.push("--dry-run");
  const result = await exec("supabase", args, {
    cwd: dir,
    env: {
      DO_NOT_TRACK: "1",
      SUPABASE_TELEMETRY_DISABLED: "1",
      // pgx reads PGOPTIONS: give up instead of queueing behind a long-held lock.
      PGOPTIONS: `-c lock_timeout=${LOCK_TIMEOUT}`,
    },
  });
  return {
    code: result.code,
    output: redact(`${result.stdout}\n${result.stderr}`, conn).slice(0, 20000),
  };
}

/** Public description of an error: fixed category plus SQLSTATE when one is known. */
export const publicError = (error) =>
  error instanceof Refusal
    ? `${error.category}${error.sqlstate ? ` sqlstate=${error.sqlstate}` : ""}`
    : "unexpected-error";

/** Splits verification output into failing issues and the reviewed, reported residual. */
export function classifyIssues(list) {
  if (list.some((i) => typeof i !== "string")) {
    throw new Refusal(
      "verification-output-invalid",
      "Issue codes must be strings",
    );
  }
  return {
    failing: list.filter((i) => !i.startsWith("residual:")),
    residual: list.filter((i) => i.startsWith("residual:")),
  };
}

/** Public form of issue codes: counts per class (text before the first colon), never names. */
export function issueCounts(list) {
  const counts = new Map();
  for (const issue of list) {
    const kind = issue.split(":")[0];
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([kind, n]) => `${kind}×${n}`)
    .join(", ");
}

/**
 * Applies exactly the planned migrations to `conn`. Never throws: always returns a receipt.
 * status: verified | refused (nothing written) | stopped (write attempted, needs review) |
 * verification-failed (write done; end state wrong, or a post-push check, including the second
 * row-count read, could not run) | applied-verified-counts-changed (everything passed; only the
 * row counts moved, likely live traffic). While running the status is in-progress;
 * `onProgress` receives the receipt after every step so an interrupted run leaves a record.
 */
export async function runDeploy({
  exec,
  plan,
  dir,
  conn,
  target,
  cwd,
  log = () => {},
  onProgress = async () => {},
}) {
  const raw = showsRawOutput(target);
  const planned = plan.migrations.map((m) => m.file);
  const receipt = {
    status: "in-progress",
    target,
    digest: plan.digest,
    revision: plan.revision,
    migrations: plan.migrations.map((m) => ({
      file: m.file,
      sha256: m.sha256,
    })),
    writeAttempted: false,
    historyKnown: false,
    steps: [],
    issues: [],
    warnings: [],
    recovery: "none needed: nothing was written",
  };
  const step = async (name, outcome, detail) => {
    receipt.steps.push(detail ? { name, outcome, detail } : { name, outcome });
    log(
      `${outcome === "ok" ? "PASS" : outcome === "warning" ? "WARN" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`,
    );
    await onProgress(receipt);
  };
  // Raw tool text only for the local rehearsal; production gets category + SQLSTATE + file.
  const toolFailure = (category, output) =>
    raw
      ? output
      : (({ sqlstate, migration }) =>
          `${category} sqlstate=${sqlstate} migration=${migration ?? "none"}`)(
          failureFacts(output, planned),
        );
  const history = async () =>
    parseHistory(
      await runReadOnlySql({
        exec,
        conn,
        target,
        cwd,
        file: join(cwd, HISTORY_SQL),
      }),
    );
  const verification = async (m) =>
    classifyIssues(
      parseJsonArray(
        await runReadOnlySql({
          exec,
          conn,
          target,
          cwd,
          file: join(dir, m.verification.path),
        }),
        "verification-output-invalid",
      ),
    );
  const invariant = async (m) =>
    parseRowCounts(
      await runReadOnlySql({
        exec,
        conn,
        target,
        cwd,
        file: join(dir, m.invariant.path),
      }),
    );
  const invariantsBefore = new Map();
  try {
    await verifyWorkdir({ plan, dir, stage: "full" });
    await step("deploy directory matches plan hashes", "ok");

    const before = compareHistory(await history(), plan.expectedHistoryBefore, {
      alreadyApplied: plan.expectedHistoryAfter,
    });
    receipt.historyKnown = true;
    if (!before.ok) {
      await step(
        "migration history before",
        "refused",
        `${before.category} (observed ${before.observedCount}, expected ${before.expectedCount}, unexpected ${before.unexpected}, missing ${before.missing})`,
      );
      throw new Refusal(`history-${before.category}`);
    }
    await step(
      "migration history before",
      "ok",
      `${before.observedCount} entries, as expected`,
    );

    // Baseline: the end-state check is expected to report issues before the change.
    for (const m of plan.migrations) {
      const { failing, residual } = await verification(m);
      await step(
        `baseline ${m.file}`,
        "ok",
        `${failing.length} open issue(s) before the change${failing.length ? ` (${raw ? failing.join(", ") : issueCounts(failing)})` : ""}; residual ${residual.length}`,
      );
    }

    const dry = await supabasePush({ exec, conn, target, dir, dryRun: true });
    const pending = dry.code === 0 ? parseDryRun(dry.output) : null;
    const wanted = [...planned].sort();
    if (!pending || canonical(pending) !== canonical(wanted)) {
      await step(
        "dry run lists exactly the planned migrations",
        "refused",
        pending ? `dry run listed ${pending.length}` : "dry run failed",
      );
      if (!pending) log(toolFailure("dry-run-failed", dry.output));
      throw new Refusal("dry-run-differs");
    }
    await step(
      "dry run lists exactly the planned migrations",
      "ok",
      wanted.join(", "),
    );

    const recheck = compareHistory(await history(), plan.expectedHistoryBefore);
    if (!recheck.ok) {
      await step(
        "migration history unchanged before apply",
        "refused",
        recheck.category,
      );
      throw new Refusal(`history-${recheck.category}`);
    }
    await step("migration history unchanged before apply", "ok");

    // Row-count baseline as late as possible: the next database action is the push itself.
    for (const m of plan.migrations.filter((x) => x.invariant)) {
      invariantsBefore.set(m.file, await invariant(m));
      await step(
        `row-count baseline ${m.file}`,
        "ok",
        "recorded (not printed)",
      );
    }
  } catch (error) {
    receipt.status = "refused";
    receipt.issues.push(
      error instanceof Refusal ? error.category : "unexpected-error",
    );
    if (error instanceof Refusal && error.message !== error.category)
      // Our own messages; on production a query failure's message carries only its SQLSTATE.
      log(error.message);
    await onProgress(receipt);
    return receipt;
  }

  receipt.writeAttempted = true;
  receipt.historyKnown = false;
  receipt.recovery =
    "fix-forward only: keep payments off, do not restore removed grants, inspect the recorded state, " +
    "write a new forward migration, and approve it as a new deploy";
  await onProgress(receipt);
  const windowStart = Date.now();
  const pushed = await supabasePush({ exec, conn, target, dir, dryRun: false });
  const invariantsAfter = new Map();
  if (pushed.code === 0) {
    // Record "applied" the moment the push succeeds, so an interruption from here on produces
    // "applied, not yet verified: do not re-run the apply" rather than "result unknown".
    receipt.applied = true;
    await onProgress(receipt);
    // Second row-count read immediately after the push, before any other read.
    for (const m of plan.migrations.filter((x) => x.invariant)) {
      invariantsAfter.set(
        m.file,
        await invariant(m).catch((error) =>
          error instanceof Refusal
            ? { error: error.category }
            : { error: "unexpected-error" },
        ),
      );
    }
    receipt.countWindowMs = Date.now() - windowStart;
  }
  if (raw) log(pushed.output);
  if (pushed.code !== 0) {
    receipt.status = "stopped";
    receipt.issues.push("apply-failed");
    await step(
      "apply",
      "failed",
      raw
        ? "supabase db push exited with an error"
        : toolFailure("apply-failed", pushed.output),
    );
    try {
      const observed = await history();
      receipt.historyKnown = true;
      const recorded = new Set(
        observed.map((e) => `${e.version}_${e.name}.sql`),
      );
      const applied = planned.filter((f) => recorded.has(f)).length;
      receipt.appliedListed = `${applied} of ${planned.length}`;
      await step(
        "history after failure",
        "ok",
        `${applied} of ${planned.length} planned migrations recorded`,
      );
    } catch (error) {
      receipt.appliedListed = "unknown";
      await step(
        "history after failure",
        "failed",
        `state unknown (${publicError(error)}); inspect privately`,
      );
    }
    return receipt;
  }
  await step("apply", "ok");

  receipt.status = "in-progress";
  try {
    const observedAfter = await history();
    const after = compareHistory(observedAfter, plan.expectedHistoryAfter);
    receipt.historyKnown = true;
    const recordedAfter = new Set(
      observedAfter.map((e) => `${e.version}_${e.name}.sql`),
    );
    receipt.historyAfter = `${planned.filter((f) => recordedAfter.has(f)).length} of ${planned.length} planned recorded`;
    if (!after.ok) {
      receipt.issues.push(`history-after-${after.category}`);
      await step("migration history after", "failed", after.category);
    } else
      await step(
        "migration history after",
        "ok",
        `${after.observedCount} entries, as expected`,
      );
  } catch (error) {
    receipt.issues.push(
      error instanceof Refusal ? error.category : "unexpected-error",
    );
    await step(
      "migration history after",
      "failed",
      `unreadable (${publicError(error)})`,
    );
  }
  for (const m of plan.migrations) {
    try {
      const { failing, residual } = await verification(m);
      if (failing.length > 0) {
        receipt.issues.push(`verification-issues:${m.file}`);
        await step(
          `verify ${m.file}`,
          "failed",
          `${failing.length} issue(s): ${raw ? failing.join(", ").slice(0, 4000) : issueCounts(failing)}`,
        );
      } else
        await step(
          `verify ${m.file}`,
          "ok",
          `no issues; reviewed residual reported ${residual.length}${raw && residual.length ? ` (${residual.join(", ")})` : ""}`,
        );
    } catch (error) {
      receipt.issues.push(`verification-error:${m.file}`);
      await step(
        `verify ${m.file}`,
        "failed",
        raw && error instanceof Refusal ? error.message : publicError(error),
      );
    }
    if (m.invariant) {
      const now = invariantsAfter.get(m.file);
      const window = `${receipt.countWindowMs} ms window around the push`;
      if (typeof now !== "string") {
        // The data-loss cross-check did not run, so this can never pass as a warning.
        receipt.issues.push(`row-count-unreadable:${m.file}`);
        await step(
          `row counts ${m.file}`,
          "failed",
          `second read failed (${now?.error ?? "missing"}); the data-loss cross-check did not run; ${window}`,
        );
      } else if (now !== invariantsBefore.get(m.file)) {
        receipt.warnings.push(`row-count-changed:${m.file}`);
        await step(
          `row counts ${m.file}`,
          "warning",
          raw
            ? `before ${invariantsBefore.get(m.file)} after ${now}; ${window}`
            : `changed during the ${window} (counts not printed; likely live traffic during the run)`,
        );
      } else
        await step(
          `row counts ${m.file}`,
          "ok",
          `unchanged across the ${window}`,
        );
    }
  }
  const countReadFailed = receipt.issues.some((i) =>
    i.startsWith("row-count-unreadable:"),
  );
  const countCheck = `Check the counts privately in the Supabase SQL editor by running ${plan.migrations
    .filter((m) => m.invariant)
    .map((m) => m.invariant.path)
    .join(", ")}; never post the counts publicly.`;
  if (receipt.issues.length > 0) {
    receipt.status = "verification-failed";
    if (
      countReadFailed &&
      receipt.issues.every((i) => i.startsWith("row-count-unreadable:"))
    )
      receipt.recovery =
        "The change was applied and the end-state checks passed, but the second row-count read " +
        "failed, so the data-loss cross-check did not run. Do not re-run the apply. " +
        countCheck;
    else if (countReadFailed)
      receipt.recovery +=
        ". The second row-count read also failed, so the data-loss cross-check did not run. " +
        "Do not re-run the apply. " +
        countCheck;
  } else if (receipt.warnings.length === 0) {
    receipt.status = "verified";
    receipt.recovery = "none needed";
  } else {
    // Applied and every verification passed; only the row-count cross-check moved. That is not
    // a failed deploy and needs no forward migration.
    receipt.status = "applied-verified-counts-changed";
    receipt.recovery =
      "no forward migration needed: the change applied and every verification passed, but the " +
      "row-count check changed (likely live sign-ups, deletions or purchase events during the run). " +
      "To confirm privately, the owner runs " +
      plan.migrations
        .filter((m) => m.invariant)
        .map((m) => m.invariant.path)
        .join(", ") +
      " in the Supabase SQL editor and compares with expected activity. Never post the counts publicly.";
  }
  await onProgress(receipt);
  return receipt;
}

/** Plan-job rehearsal: the same runDeploy against a throwaway database, plus a before/after diff. */
export async function runReplay({
  exec,
  plan,
  dir,
  conn,
  cwd,
  log = () => {},
}) {
  if (!isLoopback(conn))
    throw new Refusal(
      "replay-not-local",
      "Replay only runs against the runner's own database",
    );
  const facts = async () =>
    parseJsonArray(
      await runReadOnlySql({
        exec,
        conn,
        target: "local-replay",
        cwd,
        file: join(cwd, FACTS_SQL),
      }),
      "facts-unreadable",
    );
  const before = await facts();
  // Negative control: verification must NOT pass before the change, or it proves nothing.
  const vacuous = [];
  for (const m of plan.migrations) {
    // An error or any failing issue both count as "not passing" here; residual does not count.
    const passes = await runReadOnlySql({
      exec,
      conn,
      target: "local-replay",
      cwd,
      file: join(dir, m.verification.path),
    })
      .then(
        (out) =>
          classifyIssues(parseJsonArray(out, "verification-output-invalid"))
            .failing.length === 0,
      )
      .catch(() => false);
    if (passes) vacuous.push(m.file);
  }
  if (vacuous.length) {
    throw new Refusal(
      "verification-vacuous",
      `Verification already passes before the change: ${vacuous.join(", ")}`,
    );
  }
  await addListedMigrations({ exec, cwd, plan, dir });
  const receipt = await runDeploy({
    exec,
    plan,
    dir,
    conn,
    target: "local-replay",
    cwd,
    log,
  });
  const after = receipt.status === "verified" ? await facts() : null;
  return { receipt, diff: after ? diffFacts(before, after) : null };
}

export function diffFacts(before, after) {
  const b = new Set(before);
  const a = new Set(after);
  return {
    removed: before.filter((f) => !a.has(f)).sort(),
    added: after.filter((f) => !b.has(f)).sort(),
  };
}

// ── GitHub environment protection (read-only REST) ─────────────────────────────────────────────

/**
 * The production environment must be limited to main with no admin bypass (the run itself is
 * separately required to be a manual dispatch on main by requireProductionContext). Agents run
 * production operations without an owner click (owner decision, 21 Dec 2026), so a required-reviewer
 * rule is optional and no approval record is required. A reviewer rule that is present must still
 * name exactly the owner. `requireOwnerApproval` keeps the older per-run owner gate for callers that
 * still want it (the read-only checks' per-run mode): the owner must be the required reviewer and
 * every approval for this environment in this run must be the owner's.
 */
export function checkProtection({
  environment,
  branches,
  approvals,
  requireOwnerApproval = false,
  ownerId = OWNER_REVIEWER_ID,
  name = ENVIRONMENT_NAME,
}) {
  const issues = [];
  const warnings = [];
  if (
    !environment ||
    environment.name !== name ||
    !Number.isSafeInteger(environment.id)
  ) {
    return { ok: false, issues: ["environment-missing"], warnings };
  }
  const rules = Array.isArray(environment.protection_rules)
    ? environment.protection_rules
    : [];
  const reviewers = rules.filter((r) => r.type === "required_reviewers");
  // With no reviewer rule (and no per-run gate asked for) only the branch and bypass checks apply.
  const reviewerGate = reviewers.length > 0 || requireOwnerApproval;
  if (
    reviewerGate &&
    (reviewers.length !== 1 ||
      reviewers[0].reviewers?.length !== 1 ||
      reviewers[0].reviewers[0].type !== "User" ||
      reviewers[0].reviewers[0].reviewer?.id !== ownerId)
  ) {
    issues.push("required-reviewer-not-exactly-owner");
  } else if (reviewerGate && reviewers[0].prevent_self_review === true) {
    warnings.push(
      "prevent-self-review-on: the owner cannot approve a run they started",
    );
  }
  if (environment.can_admins_bypass !== false)
    issues.push("admin-bypass-not-disabled");
  const policy = environment.deployment_branch_policy;
  const allowed = branches?.branch_policies;
  if (
    policy?.custom_branch_policies !== true ||
    policy?.protected_branches !== false ||
    branches?.total_count !== 1 ||
    !Array.isArray(allowed) ||
    allowed.length !== 1 ||
    allowed[0].name !== "main" ||
    (allowed[0].type ?? "branch") !== "branch"
  ) {
    issues.push("deployment-branches-not-main-only");
  }
  if (requireOwnerApproval) {
    const relevant = Array.isArray(approvals)
      ? approvals.filter((a) =>
          a.environments?.some((env) => env.id === environment.id),
        )
      : [];
    // A re-run attempt adds one approval per attempt; every one must be the owner's approval.
    if (
      relevant.length < 1 ||
      relevant.some((a) => a.state !== "approved" || a.user?.id !== ownerId)
    ) {
      issues.push("owner-approval-not-observed");
    }
  }
  return { ok: issues.length === 0, issues, warnings };
}

export async function readProtection({
  fetchImpl = fetch,
  repository,
  token,
  runId,
  requireOwnerApproval = false,
  name = ENVIRONMENT_NAME,
}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repository))) {
    throw new Refusal("input-invalid", "Bad repository name");
  }
  const base = `https://api.github.com/repos/${repository}`;
  const get = async (path) => {
    const response = await fetchImpl(`${base}${path}`, {
      method: "GET",
      redirect: "error",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (response.status === 404) return null;
    if (!response.ok)
      throw new Refusal(
        "github-unavailable",
        "GitHub settings could not be read",
      );
    return response.json();
  };
  const env = encodeURIComponent(name);
  const environment = await get(`/environments/${env}`);
  if (!environment)
    return checkProtection({ environment: null, requireOwnerApproval, name });
  const branches = await get(
    `/environments/${env}/deployment-branch-policies?per_page=100`,
  );
  let approvals;
  if (requireOwnerApproval) {
    if (!Number.isSafeInteger(Number(runId)) || Number(runId) < 1)
      throw new Refusal("input-invalid", "Bad run id");
    approvals = (await get(`/actions/runs/${Number(runId)}/approvals`)) ?? [];
  }
  return checkProtection({
    environment,
    branches,
    approvals,
    requireOwnerApproval,
    name,
  });
}

// ── Rendering (public, privacy-safe) ───────────────────────────────────────────────────────────

export function renderPlan(plan) {
  const lines = [
    "## Supabase production deploy plan",
    "",
    `- Commit: \`${plan.revision}\` (on main; workflow from \`${plan.workflowRevision}\`)`,
    `- Plan digest: \`${plan.digest}\``,
    `- Protected environment: \`${plan.environment}\` (main only, no admin bypass; the only place the secrets are available)`,
    `- Edge Functions: none`,
    `- Supabase CLI ${plan.cli.version}, download SHA-256 \`${plan.cli.tarballSha256}\``,
    `- Config: \`${plan.config.path}\` SHA-256 \`${plan.config.sha256}\`` +
      (plan.config.migrationSha256
        ? `; database settings (Edge Function sections removed) SHA-256 \`${plan.config.migrationSha256}\`, identical on main`
        : ""),
    `- Hosted migration history must be exactly ${plan.expectedHistoryBefore.length} entries ending at \`${plan.expectedHistoryBefore.at(-1).version}\`; after the deploy, exactly ${plan.expectedHistoryAfter.length}.`,
    plan.newerMigrationsOnMain > 0
      ? `- Note: main has ${plan.newerMigrationsOnMain} newer migration(s) that this deploy does NOT include.`
      : "- Main has no newer migrations.",
    plan.onFirstParent
      ? "- The commit is on main's own line of history (first parent)."
      : "- ⚠️ **The commit is not on main's own line of history**: it reached main through a merged branch. " +
        "That is allowed only because every migration and check it uses is byte-identical on main, and its config.toml matches main apart from Edge Function sections; " +
        "if you expected a commit made directly on main, reject and check the commit you pasted.",
    "",
    "| File | Role | SHA-256 |",
    "|---|---|---|",
    ...plan.migrations.flatMap((m) => [
      `| \`${m.file}\` | migration to apply | \`${m.sha256}\` |`,
      `| \`${m.verification.path}\` | read-only end-state check (before and after) | \`${m.verification.sha256}\` |`,
      m.invariant
        ? `| \`${m.invariant.path}\` | read-only row-count check (counts never printed) | \`${m.invariant.sha256}\` |`
        : `| — | no row-count check for \`${m.file}\` | — |`,
    ]),
    "",
    "**If anything fails:** nothing is rolled back automatically. The job stops, reports what it saw, and",
    "the fix is a new reviewed forward migration approved as a new deploy. Removed grants are never restored.",
    "",
  ];
  return lines.join("\n");
}

export function renderReplay({ receipt, diff, sql }) {
  const lines = [
    "## Rehearsal on a throwaway database (no production access)",
    "",
  ];
  lines.push(...renderSteps(receipt.steps));
  lines.push("");
  if (diff) {
    const cap = (list) =>
      list.length > 400
        ? [...list.slice(0, 400), `… ${list.length - 400} more`]
        : list;
    lines.push(
      `### What changes (${diff.removed.length} removed, ${diff.added.length} added)`,
      "",
      "```diff",
    );
    for (const f of cap(diff.removed)) lines.push(`- ${f}`);
    for (const f of cap(diff.added)) lines.push(`+ ${f}`);
    lines.push("```", "");
  }
  for (const { file, text } of sql) {
    lines.push(
      `<details><summary>Exact SQL in <code>${file}</code></summary>`,
      "",
      "```sql",
      text.replace(/```/g, "``​`"),
      "```",
      "</details>",
      "",
    );
  }
  return lines.join("\n");
}

const STEP_ICON = { ok: "✅", warning: "⚠️" };
const renderSteps = (steps) =>
  steps.map(
    (s) =>
      `- ${STEP_ICON[s.outcome] ?? "❌"} ${s.name}${s.detail ? ` — ${s.detail}` : ""}`,
  );

/** What is actually known about migration history, from steps that really ran. */
export function historyStatus(receipt) {
  if (receipt.historyAfter) return `known: ${receipt.historyAfter}`;
  if (receipt.appliedListed && receipt.appliedListed !== "unknown")
    return `known: ${receipt.appliedListed} planned recorded`;
  if (!receipt.writeAttempted && receipt.historyKnown)
    return "known: unchanged (nothing was written)";
  return "UNKNOWN: inspect privately before any new deploy";
}

export function renderReceipt(receipt) {
  const icon =
    receipt.status === "verified"
      ? "✅"
      : receipt.status === "applied-verified-counts-changed"
        ? "⚠️"
        : "❌";
  const lines = [
    `## ${icon} Production deploy: ${receipt.status}`,
    "",
    `- Commit \`${receipt.revision}\`, plan digest \`${receipt.digest}\``,
    ...receipt.migrations.map(
      (m) => `- Migration \`${m.file}\` SHA-256 \`${m.sha256}\``,
    ),
    `- Write attempted: ${receipt.writeAttempted ? "yes" : "no"}; migration history ${historyStatus(receipt)}`,
    ...(receipt.appliedListed
      ? [
          `- Planned migrations recorded after the failure: ${receipt.appliedListed}`,
        ]
      : []),
    ...(receipt.issues.length
      ? [`- Issues: ${receipt.issues.join(", ")}`]
      : []),
    ...(receipt.warnings?.length
      ? [`- Warnings: ${receipt.warnings.join(", ")}`]
      : []),
    `- Recovery: ${receipt.recovery}`,
    "",
    ...renderSteps(receipt.steps),
    "",
  ];
  return lines.join("\n");
}

/** Always-run, secret-free closing summary; covers cancellation and timeouts. */
export function renderFinal(receipt, { applyOutcome, jobStatus }) {
  const lines = ["## Deploy closing record", ""];
  if (!receipt) {
    lines.push(
      `- The apply step did not leave a record (step outcome: ${applyOutcome || "not run"}, job: ${jobStatus || "unknown"}).`,
      "- Nothing reached the database unless the step started; treat migration history as UNKNOWN and do not re-run the apply until history is checked privately.",
    );
  } else {
    const interrupted = receipt.status === "in-progress";
    const how =
      jobStatus === "cancelled" ? "cancelled" : "stopped or timed out";
    let outcome = receipt.status;
    let recovery = receipt.recovery;
    if (interrupted && receipt.applied) {
      outcome = `applied; verification not completed (interrupted: ${how})`;
      recovery =
        "do not re-run the apply. Run " +
        receipt.migrations.map((m) => `${VERIFY_DIR}/${m.file}`).join(", ") +
        " privately in the Supabase SQL editor; if it lists issues, fix forward with a new reviewed migration. Never restore removed grants.";
    } else if (interrupted && receipt.writeAttempted) {
      outcome = `apply started; result unknown (interrupted: ${how})`;
      recovery =
        "do not re-run the apply until history is checked: inspect migration history privately before anything else; fix forward only, never restore removed grants.";
    } else if (interrupted) {
      outcome = `interrupted before any write (${how})`;
      recovery = "nothing was written; plan and approve again.";
    }
    lines.push(
      `- Outcome: ${outcome}; apply step ${applyOutcome || "unknown"}, job ${jobStatus || "unknown"}`,
      `- Write attempted: ${receipt.writeAttempted ? "yes" : "no"}`,
      `- Migration history: ${historyStatus(receipt)}`,
      ...receipt.migrations.map(
        (m) => `- Planned \`${m.file}\` SHA-256 \`${m.sha256}\``,
      ),
      `- Recovery: ${recovery}`,
      "",
      "Steps recorded before the end of the run:",
      "",
      ...renderSteps(receipt.steps),
    );
  }
  lines.push("");
  return lines.join("\n");
}

// ── Process plumbing ───────────────────────────────────────────────────────────────────────────

/** Spawns with a minimal environment: secrets reach a child only when passed explicitly. */
export function defaultExec(cmd, args, { cwd, env = {}, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const base = {};
    for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "RUNNER_TEMP"]) {
      if (process.env[key] !== undefined) base[key] = process.env[key];
    }
    const child = spawn(cmd, args, {
      cwd,
      env: { ...base, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.on("data", (b) => err.push(b));
    child.on("error", () =>
      reject(new Refusal("tool-unavailable", `${cmd} is not available`)),
    );
    child.on("close", (code) => {
      const stdout = Buffer.concat(out);
      resolve({
        code: code ?? 1,
        stdout: binary ? stdout : stdout.toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

function requireRunner(env, platform) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    platform !== "linux"
  ) {
    throw new Refusal(
      "runner-required",
      "Database steps run only on an ephemeral GitHub-hosted Linux runner",
    );
  }
}

export function requireProductionContext(env, platform) {
  requireRunner(env, platform);
  if (
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main"
  ) {
    throw new Refusal(
      "context-invalid",
      "Production deploys run only from a manual dispatch on main",
    );
  }
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function writeSummary(text, env) {
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

export async function main(
  argv,
  env = process.env,
  {
    exec = defaultExec,
    cwd = process.cwd(),
    out = process.stdout,
    platform = process.platform,
    // Test seams for operations only: the settle wait and the rehearsal's held connection.
    settleMs,
    spawnHeld,
    stdin = process.stdin,
  } = {},
) {
  const [command, ...args] = argv;
  const say = (text) => out.write(`${text}\n`);
  const readPlan = async () =>
    JSON.parse(await readFile(option(args, "--plan"), "utf8"));
  if (command === "plan") {
    // DEPLOY_OPERATION selects numbered migrations (empty or "migrations", the default) or one
    // owner-approved operation; an operation refuses to run together with any migration.
    const operation = String(env.DEPLOY_OPERATION ?? "").trim();
    if (env.DEPLOY_MODE === "baseline-only" && !["qa-sandbox-functions", "purchase-retry-schedule"].includes(operation))
      throw new Refusal("mode-invalid", "baseline-only is reserved for QA functions and the cancellation retry schedule");
    if (
      ["rotate", "disable"].includes(env.DEPLOY_MODE) && operation !== SECRETS_OPERATION &&
      !(env.DEPLOY_MODE === "rotate" &&
        ["analytics-subjects-secrets", "purchase-secrets"].includes(operation))
    )
      throw new Refusal("mode-invalid", "rotate and disable are modes of qa-sandbox-secrets (and rotate of analytics-subjects-secrets and purchase-secrets) only");
    if (operation === SECRETS_OPERATION && String(env.DEPLOY_BASELINE_SHA256 ?? "").trim() !== "")
      throw new Refusal("operation-input-invalid", "qa-sandbox-secrets takes no baseline_sha256");
    const request = {
      git: makeGit(exec, cwd),
      sha: env.DEPLOY_SHA,
      migrations: env.DEPLOY_MIGRATIONS,
      functions: env.DEPLOY_FUNCTIONS,
      mainRef: option(args, "--main-ref") ?? "HEAD",
    };
    if (isPurchaseName(operation)) {
      const purchase = await purchaseOperations();
      if (!purchase.isPurchaseOperation(operation))
        throw new Refusal("operation-unknown", "Unknown purchase operation");
      const plan = await purchase.createPurchasePlan({ ...request, cwd, exec, operation,
        sourceDir: option(args, "--source-dir"), artifactDir: option(args, "--artifact-dir"),
        projectRef: env.SUPABASE_PRODUCTION_PROJECT_REF, mode: env.DEPLOY_MODE ?? "plan-only",
        policyMode: env.DEPLOY_POLICY_MODE, expectedRevision: env.DEPLOY_POLICY_EXPECTED_REVISION,
        subjectsSha256: env.DEPLOY_SUBJECTS_SHA256, baselineSha256: env.DEPLOY_BASELINE_SHA256 });
      const expect = option(args, "--expect-digest");
      if (expect !== undefined) assertSamePlan(plan, expect);
      if (option(args, "--out"))
        await writeFile(option(args, "--out"), `${JSON.stringify(plan, null, 2)}\n`);
      if (args.includes("--summary")) await writeSummary(purchase.renderPurchasePlan(plan), env);
      if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `plan-digest=${plan.digest}\n`);
      say(args.includes("--print") ? purchase.renderPurchasePlan(plan) : plan.digest);
      return 0;
    }
    if (isAnalyticsName(operation)) {
      const analytics = await analyticsOperations();
      if (!analytics.isAnalyticsOperation(operation))
        throw new Refusal("operation-unknown", "Unknown analytics operation");
      const plan = await analytics.createAnalyticsPlan({ ...request, cwd, exec, operation,
        sourceDir: option(args, "--source-dir"), artifactDir: option(args, "--artifact-dir"),
        projectRef: env.SUPABASE_PRODUCTION_PROJECT_REF, mode: env.DEPLOY_MODE ?? "plan-only",
        policyMode: env.DEPLOY_POLICY_MODE, expectedRevision: env.DEPLOY_POLICY_EXPECTED_REVISION,
        subjectsSha256: env.DEPLOY_SUBJECTS_SHA256, baselineSha256: env.DEPLOY_BASELINE_SHA256 });
      const expect = option(args, "--expect-digest");
      if (expect !== undefined) assertSamePlan(plan, expect);
      if (option(args, "--out"))
        await writeFile(option(args, "--out"), `${JSON.stringify(plan, null, 2)}\n`);
      if (args.includes("--summary")) await writeSummary(analytics.renderAnalyticsPlan(plan), env);
      if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `plan-digest=${plan.digest}\n`);
      say(args.includes("--print") ? analytics.renderAnalyticsPlan(plan) : plan.digest);
      return 0;
    }
    const ops =
      operation === "" || operation === "migrations" || operation === "qa-sandbox-functions" ||
      operation === SECRETS_OPERATION
        ? null
        : await operations();
    const secrets = operation === SECRETS_OPERATION ? await secretsOperation() : null;
    // The QA sales-policy and subjects inputs belong to those operations only.
    const operationInputs = {
      policyMode: String(env.DEPLOY_POLICY_MODE ?? "").trim(),
      expectedRevision: String(env.DEPLOY_POLICY_EXPECTED_REVISION ?? "").trim(),
      subjectsSha256: String(env.DEPLOY_SUBJECTS_SHA256 ?? "").trim(),
    };
    if (
      !ops &&
      (!["", "none"].includes(operationInputs.policyMode) ||
        operationInputs.expectedRevision !== "" ||
        operationInputs.subjectsSha256 !== "")
    )
      throw new Refusal(
        "operation-input-invalid",
        "policy_mode, policy_expected_revision and subjects_sha256 apply only to an owner-approved operation; leave them at none and empty",
      );
    const qa = operation === "qa-sandbox-functions" ? await import("./qa-functions.mjs") : null;
    const plan = secrets
      ? await secrets.createSecretsOperationPlan({ ...request, cwd, exec,
          sourceDir: option(args, "--source-dir"),
          projectRef: env.SUPABASE_PRODUCTION_PROJECT_REF, mode: env.DEPLOY_MODE ?? "plan-only" })
      : qa
      ? await qa.createQaFunctionPlan({ ...request, cwd, exec,
          sourceDir: option(args, "--source-dir"), artifactDir: option(args, "--artifact-dir"),
          projectRef: env.SUPABASE_PRODUCTION_PROJECT_REF,
          baselineSha256: env.DEPLOY_BASELINE_SHA256, mode: env.DEPLOY_MODE ?? "plan-only" })
      : ops
      ? await ops.createOperationPlan({ ...request, operation, ...operationInputs,
          mode: env.DEPLOY_MODE ?? "plan-only" })
      : await createDeployPlan(request);
    const render = secrets ? secrets.renderSecretsOperationPlan
      : qa ? qa.renderQaPlan : ops ? ops.renderOperationPlan : renderPlan;
    const expect = option(args, "--expect-digest");
    if (expect !== undefined) assertSamePlan(plan, expect);
    if (option(args, "--out"))
      await writeFile(
        option(args, "--out"),
        `${JSON.stringify(plan, null, 2)}\n`,
      );
    if (args.includes("--summary")) await writeSummary(render(plan), env);
    if (env.GITHUB_OUTPUT)
      await appendFile(env.GITHUB_OUTPUT, `plan-digest=${plan.digest}\n`);
    say(args.includes("--print") ? render(plan) : plan.digest);
    return 0;
  }
  if (command === "protection") {
    // --phase plan|apply is still accepted; both phases check the same safeguards now that no
    // owner approval is required.
    const result = await readProtection({
      repository: env.GITHUB_REPOSITORY,
      token: env.GH_TOKEN,
      runId: env.GITHUB_RUN_ID,
    });
    const text = [
      `## GitHub protection for \`${ENVIRONMENT_NAME}\`: ${result.ok ? "verified" : "NOT verified"}`,
      ...result.issues.map((i) => `- ❌ ${i}`),
      ...result.warnings.map((w) => `- ⚠️ ${w}`),
      "",
    ].join("\n");
    await writeSummary(text, env);
    say(text);
    if (env.GITHUB_OUTPUT)
      await appendFile(env.GITHUB_OUTPUT, `environment-ready=${result.ok}\n`);
    if (!result.ok && args.includes("--require")) return 1;
    return 0;
  }
  if (command === "workdir") {
    const plan = await readPlan();
    if (plan.kind === "supabase-exact-qa-functions")
      throw new Refusal("qa-workdir-prepared-by-plan", "QA source and bundles are re-derived together by plan");
    if (plan.kind === SECRETS_KIND) {
      await (await secretsOperation()).prepareSecretsWorkdir({
        exec, cwd, plan, dir: option(args, "--dir") });
      say(`deploy directory ready (${option(args, "--stage")})`);
      return 0;
    }
    if (plan.kind === PURCHASE_KIND) {
      await (await purchaseOperations()).preparePurchaseWorkdir({
        exec, cwd, plan, dir: option(args, "--dir") });
      say(`deploy directory ready (${option(args, "--stage")})`);
      return 0;
    }
    if (plan.kind === ANALYTICS_KIND) {
      await (await analyticsOperations()).prepareAnalyticsWorkdir({
        exec, cwd, plan, dir: option(args, "--dir") });
      say(`deploy directory ready (${option(args, "--stage")})`);
      return 0;
    }
    await prepareWorkdir({
      exec,
      cwd,
      plan,
      dir: option(args, "--dir"),
      stage: option(args, "--stage"),
    });
    say(`deploy directory ready (${option(args, "--stage")})`);
    return 0;
  }
  if (command === "freshness") {
    const plan = await readPlan();
    const result = await checkFreshness({
      git: makeGit(exec, cwd),
      plan,
      tipRef: option(args, "--main-ref") ?? "refs/remotes/origin/main",
    });
    const text = `Main is still safe to deploy from: ${result.mode} (current tip \`${result.tip}\`).`;
    await writeSummary(text, env);
    say(text);
    return 0;
  }
  if (command === "final-summary") {
    const receipt = await readFile(option(args, "--receipt"), "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => null);
    const context = {
      applyOutcome: env.APPLY_OUTCOME,
      jobStatus: env.JOB_STATUS,
    };
    // With no receipt, an operation run still gets an operation record (never the migration
    // fallback, which would wrongly hold back an urgent pause until history is checked).
    const operation = String(env.DEPLOY_OPERATION ?? "").trim();
    if (receipt?.kind === SECRETS_KIND || operation === SECRETS_OPERATION) {
      const text = (await secretsOperation()).renderQaSecretsFinal(
        receipt?.kind === SECRETS_KIND ? receipt : null,
        { applyOutcome: env.APPLY_OUTCOME },
      );
      await writeSummary(text, env);
      say(text);
      return 0;
    }
    if (receipt?.kind === PURCHASE_KIND || (!receipt && isPurchaseName(operation))) {
      const text = (await purchaseOperations()).renderPurchaseFinal(
        receipt?.kind === PURCHASE_KIND ? receipt : null,
        { applyOutcome: env.APPLY_OUTCOME, operation },
      );
      await writeSummary(text, env);
      say(text);
      return 0;
    }
    if (receipt?.kind === ANALYTICS_KIND || (!receipt && isAnalyticsName(operation))) {
      const text = (await analyticsOperations()).renderAnalyticsFinal(
        receipt?.kind === ANALYTICS_KIND ? receipt : null,
        { applyOutcome: env.APPLY_OUTCOME, operation },
      );
      await writeSummary(text, env);
      say(text);
      return 0;
    }
    if (receipt?.kind === "supabase-exact-qa-functions" || operation === "qa-sandbox-functions") {
      const qa = await import("./qa-functions.mjs");
      const text = qa.renderQaFinal(receipt, context);
      await writeSummary(text, env);
      say(text);
      return 0;
    }
    const ops =
      receipt?.kind === "operation" || (!receipt && operation)
        ? await operations()
        : null;
    const text =
      receipt?.kind === "operation"
        ? ops.renderOperationFinal(receipt, context)
        : !receipt && ops?.isKnownOperation(operation)
          ? ops.renderOperationFinalWithoutReceipt(operation, context)
          : renderFinal(receipt, context);
    await writeSummary(text, env);
    say(text);
    return 0;
  }
  if (command === "apply") {
    requireProductionContext(env, platform);
    const plan = await readPlan();
    assertSamePlan(plan, env.EXPECTED_PLAN_DIGEST);
    if (plan.kind === "supabase-exact-qa-functions") {
      const qa = await import("./qa-functions.mjs");
      const receipt = await qa.runQaFunctionOperation({ plan, env, platform, cwd, exec,
        sourceDir: option(args, "--source-dir"), artifactDir: option(args, "--artifact-dir"),
        onProgress: async (r) => {
          if (option(args, "--receipt"))
            await writeFile(option(args, "--receipt"), JSON.stringify(r));
        } });
      const text = qa.renderQaFinal(receipt);
      await writeSummary(text, env);
      say(text);
      return ["verified", "baseline-read-only"].includes(receipt.status) ? 0 : 1;
    }
    if (plan.kind === PURCHASE_KIND) {
      // The module re-checks the approval, digest, mode, target, every bound file and every gate.
      const mod = await purchaseOperations();
      const receipt = await mod.runPurchaseOperation({ plan, env, platform, cwd, exec,
        sourceDir: option(args, "--source-dir"), artifactDir: option(args, "--artifact-dir"),
        onProgress: async (r) => {
          if (option(args, "--receipt"))
            await writeFile(option(args, "--receipt"), JSON.stringify(r));
        } });
      const text = mod.renderPurchaseFinal(receipt);
      await writeSummary(text, env);
      say(text);
      return ["verified", "no-change"].includes(receipt.status) ? 0 : 1;
    }
    if (plan.kind === ANALYTICS_KIND) {
      // The module re-checks the approval, digest, mode, target, every bound file and every gate.
      const mod = await analyticsOperations();
      const receipt = await mod.runAnalyticsOperation({ plan, env, platform, cwd, exec,
        sourceDir: option(args, "--source-dir"), artifactDir: option(args, "--artifact-dir"),
        onProgress: async (r) => {
          if (option(args, "--receipt"))
            await writeFile(option(args, "--receipt"), JSON.stringify(r));
        } });
      const text = mod.renderAnalyticsFinal(receipt);
      await writeSummary(text, env);
      say(text);
      return ["verified", "no-change"].includes(receipt.status) ? 0 : 1;
    }
    if (plan.kind === SECRETS_KIND) {
      // The module re-checks the approval, digest, mode, target and every pinned file itself.
      const mod = await secretsOperation();
      const receipt = await mod.runSecretsOperation({ plan, env, platform, cwd,
        sourceDir: option(args, "--source-dir"),
        onProgress: async (r) => {
          if (option(args, "--receipt"))
            await writeFile(option(args, "--receipt"), JSON.stringify(r));
        } });
      const text = mod.renderQaSecretsFinal(receipt);
      await writeSummary(text, env);
      say(text);
      return receipt.status === "verified" ? 0 : 1;
    }
    const conn = parseDbUrl(env.SUPABASE_DB_URL);
    if (isLoopback(conn))
      throw new Refusal(
        "target-invalid",
        "Production URL points at this runner",
      );
    for (const value of maskValues(conn)) say(`::add-mask::${value}`);
    if (isOperation(plan)) {
      const ops = await operations();
      const receipt = await ops.runOperation({
        exec,
        plan,
        dir: option(args, "--dir"),
        conn,
        target: "production",
        cwd,
        log: (l) => say(redact(l, conn)),
        onProgress: async (r) => {
          if (option(args, "--receipt"))
            await writeFile(option(args, "--receipt"), JSON.stringify(r));
        },
        ...(settleMs !== undefined ? { settleMs } : {}),
        // Only the qa-sandbox-subjects apply step receives this environment secret.
        subjectEmails: env.QA_SANDBOX_SUBJECT_EMAILS_JSON,
      });
      await writeSummary(ops.renderOperationReceipt(receipt), env);
      say(JSON.stringify(receipt));
      if (!["verified", "no-change"].includes(receipt.status)) {
        say(
          `::error title=Production operation ${receipt.status}::${receipt.issues.join(", ")}. ${receipt.recovery}`,
        );
        return 1;
      }
      return 0;
    }
    const receipt = await runDeploy({
      exec,
      plan,
      dir: option(args, "--dir"),
      conn,
      target: "production",
      cwd,
      log: (l) => say(redact(l, conn)),
      onProgress: async (r) => {
        if (option(args, "--receipt"))
          await writeFile(option(args, "--receipt"), JSON.stringify(r));
      },
    });
    await writeSummary(renderReceipt(receipt), env);
    say(JSON.stringify(receipt));
    if (receipt.status === "applied-verified-counts-changed") {
      say(
        `::warning title=Applied and verified; row-count check changed::${receipt.recovery}`,
      );
      return 0;
    }
    if (receipt.status !== "verified") {
      say(
        `::error title=Production deploy ${receipt.status}::${receipt.issues.join(", ")}. ${receipt.recovery}`,
      );
      return 1;
    }
    return 0;
  }
  if (command === "replay") {
    requireRunner(env, platform);
    const plan = await readPlan();
    const conn = parseDbUrl(env.SUPABASE_DB_URL);
    if (plan.kind === PURCHASE_KIND) {
      const mod = await purchaseOperations();
      const result = await mod.runPurchaseReplay({ exec, plan, dir: option(args, "--dir"),
        conn, cwd, log: say });
      await writeSummary(mod.renderPurchaseReplay(result), env);
      say(JSON.stringify({ status: result.status, proofs: result.proofs }));
      return result.status === "verified" ? 0 : 1;
    }
    if (plan.kind === ANALYTICS_KIND) {
      const mod = await analyticsOperations();
      const result = await mod.runAnalyticsReplay({ exec, plan, dir: option(args, "--dir"),
        conn, cwd, log: say });
      await writeSummary(mod.renderAnalyticsReplay(result), env);
      say(JSON.stringify({ status: result.status, proofs: result.proofs }));
      return result.status === "verified" ? 0 : 1;
    }
    if (plan.kind === SECRETS_KIND) {
      const mod = await secretsOperation();
      const result = await mod.runSecretsReplay({ exec, plan, dir: option(args, "--dir"),
        conn, cwd, log: say });
      await writeSummary(mod.renderSecretsReplay(result), env);
      say(JSON.stringify({ status: result.status, proofs: result.proofs }));
      return result.status === "verified" ? 0 : 1;
    }
    if (isOperation(plan)) {
      const ops = await operations();
      const result = await ops.runOperationReplay({
        exec,
        plan,
        dir: option(args, "--dir"),
        conn,
        cwd,
        log: say,
        ...(spawnHeld ? { spawnHeld } : {}),
        ...(settleMs !== undefined ? { settleMs } : {}),
      });
      await writeSummary(ops.renderOperationReplay(result), env);
      say(JSON.stringify(result));
      return result.status === "verified" ? 0 : 1;
    }
    const { receipt, diff } = await runReplay({
      exec,
      plan,
      dir: option(args, "--dir"),
      conn,
      cwd,
      log: say,
    });
    const sql = [];
    for (const m of plan.migrations) {
      sql.push({
        file: m.file,
        text: await readFile(
          join(option(args, "--dir"), MIGRATIONS_DIR, m.file),
          "utf8",
        ),
      });
    }
    await writeSummary(renderReplay({ receipt, diff, sql }), env);
    say(JSON.stringify({ receipt, diff }));
    return receipt.status === "verified" ? 0 : 1;
  }
  if (command === "subjects-digest") {
    // Local helper for staging QA_SANDBOX_SUBJECT_EMAILS_JSON: reads the list on stdin and prints
    // only the subjects_sha256 the owner approves and the account count, never the list.
    const chunks = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
    const list = (await operations()).canonicalSubjects(
      Buffer.concat(chunks).toString("utf8"),
    );
    say(`subjects_sha256=${list.binding} accounts=${list.count}`);
    return 0;
  }
  throw new Refusal(
    "input-invalid",
    "Use plan, protection, workdir, freshness, apply, final-summary, replay or subjects-digest",
  );
}

// No top-level await here, on purpose: main() loads operations.mjs on demand, and that module
// imports this one. A top-level await would leave this module unevaluated while that import waits
// for it, so Node would exit 13 ("unsettled top-level await") before main() finished.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      // Only fixed categories and our own messages are printed; never driver or provider text.
      const category =
        error instanceof Refusal ? error.category : "unexpected-error";
      const message =
        error instanceof Refusal
          ? error.message
          : "Unexpected failure; no further detail is printed";
      process.stderr.write(`Refused (${category}): ${message}\n`);
      if (process.env.GITHUB_ACTIONS === "true")
        process.stdout.write(
          `::error title=Deploy refused::${category}: ${message}\n`,
        );
      process.exitCode = 1;
    },
  );
}
