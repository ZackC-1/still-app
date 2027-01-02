import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonical, hash } from "../plan.mjs";
import { defaultExec } from "./deploy.mjs";

export const DENO_VERSION = "2.8.3";
export const QA_FUNCTIONS = Object.freeze([
  ["qa-sandbox-product-policy", false],
  ["qa-sandbox-sync-settings", true],
  ["qa-sandbox-reconcile-entitlement", true],
  ["qa-sandbox-verify-apple-access", false],
  ["qa-sandbox-link-apple-access", true],
  ["qa-sandbox-start-trial", true],
  ["qa-sandbox-manage-web-subscription", true],
  ["qa-sandbox-complete-web-checkout", true],
  ["qa-sandbox-stripe-webhook", false],
  ["qa-sandbox-create-web-checkout", true],
].map(([name, verifyJwt]) => Object.freeze({ name, verifyJwt })));

/**
 * A closed set of routes compiled together. `perRouteConfig` routes each carry their own
 * `supabase/functions/<name>/deno.json` and a matching `import_map` line in config.toml (the QA
 * routes); the other routes are the long-lived production functions, which have neither and are
 * bundled with the shared import map. Every route's `verify_jwt` must match config.toml.
 */
const routeSet = (kind, routes, perRouteConfig) =>
  Object.freeze({ kind, routes, perRouteConfig });
export const QA_BUNDLE_SET = routeSet(
  "still-qa-function-bundles",
  QA_FUNCTIONS,
  true,
);
/** Production analytics routes, in deploy order (see analytics-subjects.mjs). */
export const ANALYTICS_FUNCTIONS = Object.freeze([
  ["analytics-erasure", false],
  ["analytics-identify", true],
  ["delete-user", true],
  ["analytics-purchase", true],
  ["analytics-apple-purchase", false],
].map(([name, verifyJwt]) => Object.freeze({ name, verifyJwt })));
export const ANALYTICS_BUNDLE_SET = routeSet(
  "still-analytics-function-bundles",
  ANALYTICS_FUNCTIONS,
  false,
);
/** Switch refresh also re-creates checkout, whose optional attribution config is cached. */
export const ANALYTICS_SWITCH_BUNDLE_SET = routeSet(
  "still-analytics-switch-function-bundles",
  Object.freeze([...ANALYTICS_FUNCTIONS, Object.freeze({ name: "create-web-checkout", verifyJwt: true })]),
  false,
);
/**
 * Production purchase routes, in deploy order (see purchase-operations.mjs): the read-only routes
 * first (the public policy read, the account export), then the cancellation worker before account
 * deletion and access changes can queue new work. The routes that READ checkout operations (Managed Payments completion and the
 * provider webhooks) precede the one route that WRITES new checkout operations, create-web-checkout.
 * `verify_jwt` equals config.toml. The analytics deploy also refreshes delete-user from this source.
 *
 * Readers before the writer: a new create-web-checkout writes operations in the new form (a new
 * configuration fingerprint and a recorded Price). An old completion route or Stripe webhook could not
 * resolve such an operation, so the writer goes last. New readers accept both forms, so no payment is
 * ever lost or misapplied in an intermediate state, but one is not seamless: the new readers' adoption
 * sweep moves operations the old writer created to the new fingerprint (and may close a claim that
 * never created a Session), which the old create-web-checkout cannot read. If a deploy stops after the
 * readers, the holders of those operations get a 502 from create-web-checkout until it deploys (no
 * money is at risk; completion and webhooks keep working). Rerun the operation to completion.
 */
export const PURCHASE_FUNCTIONS = Object.freeze([
  ["product-policy", false],
  ["export-user-data", true],
  ["retry-web-cancellations", false],
  ["delete-user", true],
  ["verify-apple-access", false],
  ["link-apple-access", true],
  ["reconcile-entitlement", true],
  ["start-trial", true],
  ["manage-web-subscription", true],
  ["complete-web-checkout", true],
  ["revenuecat-webhook", false],
  ["stripe-webhook", false],
  ["create-web-checkout", true],
].map(([name, verifyJwt]) => Object.freeze({ name, verifyJwt })));
export const PURCHASE_BUNDLE_SET = routeSet(
  "still-purchase-function-bundles",
  PURCHASE_FUNCTIONS,
  false,
);
/**
 * sync-settings serves the released 2.x apps' free sync, so it is its own separately approved step.
 * Its config.toml section carries a per-route import map, so it is bound like the QA routes.
 */
export const SYNC_SETTINGS_FUNCTIONS = Object.freeze([
  Object.freeze({ name: "sync-settings", verifyJwt: true }),
]);
export const SYNC_SETTINGS_BUNDLE_SET = routeSet(
  "still-sync-settings-function-bundles",
  SYNC_SETTINGS_FUNCTIONS,
  true,
);
/**
 * review-signin serves the App Review sign-in, so it is its own separately approved step too. It
 * is outside JWT (its gate is in the function) and bundled with the shared import map.
 */
export const REVIEW_SIGNIN_FUNCTIONS = Object.freeze([
  Object.freeze({ name: "review-signin", verifyJwt: false }),
]);
export const REVIEW_SIGNIN_BUNDLE_SET = routeSet(
  "still-review-signin-function-bundles",
  REVIEW_SIGNIN_FUNCTIONS,
  false,
);

const CONFIG = "supabase/functions/deno.json";
const LOCK = "supabase/functions/deno.lock";
const FLAGS = Object.freeze([
  "--config",
  CONFIG,
  "--lock",
  LOCK,
  "--frozen-lockfile",
  "--node-modules-dir=none",
  "--platform=deno",
  "--format=esm",
  "--minify",
]);
const TOOLING = [
  "scripts/backend/deploy/qa-function-bundles.mjs",
  "scripts/backend/deploy/deploy.mjs",
  "scripts/backend/plan.mjs",
];
const same = (a, b) => canonical(a) === canonical(b);
const refuse = (message) => {
  throw new Error(message);
};

const REQUIRE_IMPORT =
  'import{createRequire as __deno_internal_createRequire} from "node:module";';
const SEALED_REQUIRE =
  `import { createRequire as __still_qa_create_require, isBuiltin as __still_qa_is_builtin } from "node:module";
var __deno_internal_createRequire = (url) => {
  const load = __still_qa_create_require(url);
  return (specifier) => {
    if (typeof specifier !== "string" || !specifier.startsWith("node:") || !__still_qa_is_builtin(specifier)) {
      throw new Error("Unbound QA runtime require");
    }
    return load(specifier);
  };
};
`;

// Deno's ESM graph does not include CommonJS optional require('encoding') in
// node-fetch. Seal its generated loader so runtime discovery cannot add source
// beyond the uploaded bytes. Accept only the characterized pinned prologue.
export function sealQaRuntime(source) {
  // Closed ESM uploads lose Deno npm's automatic Node globals. Bind the builtin
  // explicitly, so PostgreSQL/SDK code works without ambient Buffer/global or
  // immediate timers (absent in the characterized Edge 1.77.1 runtime).
  // Keep these module-local; never mutate the Edge worker's global namespace.
  const globals =
    'import { Buffer } from "node:buffer";\nimport { setImmediate, clearImmediate } from "node:timers";\nconst global = globalThis;\n';
  if (!source.includes("createRequire")) return globals + source;
  const start = source.indexOf(REQUIRE_IMPORT);
  const end = start + REQUIRE_IMPORT.length;
  const loader = source.slice(end, source.indexOf(";", end) + 1);
  const factory =
    /^var [A-Za-z_$][A-Za-z0-9_$]*=__deno_internal_createRequire\(import\.meta\.url\);$/;
  if (
    start < 0 || !factory.test(loader) ||
    (source.slice(0, start) + source.slice(end + loader.length)).includes(
      "createRequire",
    ) ||
    source.includes("__still_qa_")
  ) {
    refuse("Unrecognized CommonJS compiler prologue");
  }
  return globals + source.slice(0, start) + SEALED_REQUIRE + source.slice(end);
}

// Check every component, not only the leaf: an ancestor symlink can escape an
// otherwise relative repository path. The caller owns an isolated source tree.
async function regularFile(root, path) {
  if (
    !path || path.startsWith("/") ||
    path.split("/").some((p) => p === ".." || p === "." || !p)
  ) {
    refuse("Unbound source path");
  }
  let current = resolve(root);
  for (const component of path.split("/")) {
    current = join(current, component);
    if ((await lstat(current)).isSymbolicLink()) {
      refuse("Symlinked source or upload");
    }
  }
  if (!(await lstat(current)).isFile()) {
    refuse("Source or upload is not a regular file");
  }
  return current;
}

async function run(exec, args, cwd) {
  const result = await exec("deno", args, { cwd });
  if (result.code !== 0) refuse(`Deno ${args[0]} failed`);
  return result.stdout;
}

async function toolchain(exec, cwd) {
  const identity = (await run(exec, ["--version"], cwd)).trim();
  if (
    !new RegExp(
      `^deno ${
        DENO_VERSION.replaceAll(".", "\\.")
      } \\([^\\n]+\\)\\nv8 [^\\n]+\\ntypescript [^\\n]+$`,
    ).test(identity)
  ) {
    refuse(`Deno ${DENO_VERSION} is required`);
  }
  return {
    identity,
    flags: [...FLAGS],
    runtimeRequire: "node-builtins-only-v1",
    runtimeGlobals: "node-buffer-global-timers-v3",
  };
}

function checkConfig(text, set) {
  // Only interpret the closed route sections and their two required settings;
  // duplicates and unfamiliar values are rejected rather than guessed.
  for (const { name, verifyJwt } of set.routes) {
    const sections = [...text.matchAll(/^\s*\[([^\]\n]+)\]\s*(?:#.*)?$/gm)];
    const matches = sections.filter((section) =>
      section[1] === `functions.${name}`
    );
    if (matches.length !== 1) {
      refuse("Missing or duplicate fixed function configuration");
    }
    const start = matches[0].index + matches[0][0].length;
    const next = sections.find((section) => section.index >= start);
    const body = text.slice(start, next?.index ?? text.length);
    const jwt = [
      ...body.matchAll(/^\s*verify_jwt\s*=\s*(true|false)\s*(?:#.*)?$/gm),
    ];
    if (jwt.length !== 1 || jwt[0][1] !== String(verifyJwt)) {
      refuse(`Function JWT configuration differs: ${name}`);
    }
    const maps = [
      ...body.matchAll(/^\s*import_map\s*=\s*"([^"\n]+)"\s*(?:#.*)?$/gm),
    ];
    if (
      set.perRouteConfig
        ? maps.length !== 1 || maps[0][1] !== `./functions/${name}/deno.json`
        : /^\s*import_map\s*=/m.test(body)
    ) {
      refuse("Unbound function import map");
    }
  }
}

function checkGraph(graph, rootSpecifier) {
  if (
    !graph || !same(graph.roots, [rootSpecifier]) ||
    !Array.isArray(graph.modules) || !graph.modules.length || graph.error
  ) {
    refuse("Invalid or unresolved dependency graph");
  }
  const resolved = new Set(graph.modules.map((module) => module.specifier));
  if (!resolved.has(rootSpecifier)) refuse("Unbound dependency graph root");
  const redirects = graph.redirects ?? {};
  for (const module of graph.modules) {
    if (module.error) refuse("Unresolved dependency graph module");
    for (const dependency of module.dependencies ?? []) {
      for (const edge of [dependency.code, dependency.type].filter(Boolean)) {
        if (edge.error || !edge.specifier) {
          refuse("Unresolved dependency graph edge");
        }
        let target = edge.specifier;
        const visited = new Set();
        while (redirects[target]) {
          if (visited.has(target)) refuse("Cyclic dependency graph redirect");
          visited.add(target);
          target = redirects[target];
        }
        if (!resolved.has(target)) refuse("Unbound dependency graph edge");
      }
    }
  }
}

async function sourceClosure(sourceDir, exec, set) {
  const paths = new Set(["supabase/config.toml", CONFIG, LOCK, ...TOOLING]);
  for (const { name } of set.routes) {
    if (set.perRouteConfig) paths.add(`supabase/functions/${name}/deno.json`);
    paths.add(`supabase/functions/${name}/index.ts`);
  }
  for (const path of paths) await regularFile(sourceDir, path);
  checkConfig(
    await readFile(join(sourceDir, "supabase/config.toml"), "utf8"),
    set,
  );
  const lock = JSON.parse(await readFile(join(sourceDir, LOCK), "utf8"));
  for (const { name } of set.routes) {
    const entry = `supabase/functions/${name}/index.ts`;
    const graph = JSON.parse(
      await run(exec, [
        "info",
        "--json",
        "--config",
        CONFIG,
        "--lock",
        LOCK,
        "--frozen",
        "--node-modules-dir=none",
        entry,
      ], sourceDir),
    );
    checkGraph(graph, pathToFileURL(join(sourceDir, entry)).href);
    const packages = new Set();
    for (const module of graph.modules) {
      if (module.specifier.startsWith("file:")) {
        const path = relative(sourceDir, fileURLToPath(module.specifier));
        if (
          !/^(supabase\/functions\/|packages\/(core|shared-types)\/src\/)/.test(
            path,
          ) || module.local !== join(sourceDir, path)
        ) {
          refuse("Dependency graph source outside reviewed runtime tree");
        }
        await regularFile(sourceDir, path);
        paths.add(path);
      } else if (
        module.kind === "node" && module.specifier.startsWith("node:") &&
        isBuiltin(module.specifier)
      ) {
        continue;
      } else if (module.kind === "npm" && module.npmPackage) {
        packages.add(module.npmPackage);
      } else {
        refuse("Unbound external source dependency");
      }
    }
    // Deno reports package modules rather than every npm file. Frozen lock
    // integrity pins each package and its transitive dependencies before bundling.
    for (const id of packages) {
      const pkg = graph.npmPackages?.[id];
      if (
        !pkg || !lock.npm?.[id]?.integrity ||
        pkg.registryUrl !== "https://registry.npmjs.org/"
      ) {
        refuse("Unbound npm dependency integrity");
      }
      for (const dependency of pkg.dependencies ?? []) packages.add(dependency);
    }
  }
  return Promise.all(
    [...paths].sort().map(async (path) => ({
      path,
      sha256: hash(await readFile(await regularFile(sourceDir, path))),
    })),
  );
}

async function closedUpload(artifactDir, file, exec) {
  const path = await regularFile(artifactDir, file);
  const graph = JSON.parse(
    await run(
      exec,
      ["info", "--no-config", "--no-lock", "--json", path],
      artifactDir,
    ),
  );
  const root = pathToFileURL(path).href;
  checkGraph(graph, root);
  if (
    Object.keys(graph.redirects ?? {}).length ||
    graph.modules.some((module) =>
      module.specifier === root
        ? module.kind !== "esm" || module.local !== path
        : module.kind !== "node" || !module.specifier.startsWith("node:") ||
          !isBuiltin(module.specifier)
    )
  ) refuse("Upload bundle has an external or unbound runtime module");
  const bytes = await readFile(path);
  if (!bytes.length) refuse("Empty upload bundle");
  return { sha256: hash(bytes), bytes: bytes.length };
}

async function artifactInventory(artifactDir, expected) {
  if (await realpath(artifactDir) !== artifactDir) {
    refuse("Symlinked artifact directory");
  }
  const actual = (await readdir(artifactDir)).sort();
  if (!same(actual, [...expected].sort())) {
    refuse("Upload artifact inventory differs");
  }
}

/** Compile all fixed QA routes. No remote deployment or provider calls occur. */
export const buildQaFunctionBundles = (options) =>
  buildFunctionBundles(QA_BUNDLE_SET, options);

/** Compile every route of one closed set. No remote deployment or provider calls occur. */
export async function buildFunctionBundles(
  set,
  { sourceDir, artifactDir, exec = defaultExec },
) {
  sourceDir = resolve(sourceDir);
  artifactDir = resolve(artifactDir);
  if (await realpath(sourceDir) !== sourceDir) {
    refuse("Symlinked source directory");
  }
  if (relative(sourceDir, artifactDir).split("/")[0] !== "..") {
    refuse("Uploads must be outside the source tree");
  }
  const compiler = await toolchain(exec, sourceDir);
  const sources = await sourceClosure(sourceDir, exec, set);
  await mkdir(artifactDir, { recursive: true });
  await artifactInventory(artifactDir, []);
  const functions = [];
  for (const { name, verifyJwt } of set.routes) {
    const file = `${name}.js`;
    await run(exec, [
      "bundle",
      ...FLAGS,
      `--output=${join(artifactDir, file)}`,
      `supabase/functions/${name}/index.ts`,
    ], sourceDir);
    await writeFile(
      join(artifactDir, file),
      sealQaRuntime(
        await readFile(await regularFile(artifactDir, file), "utf8"),
      ),
    );
    functions.push({
      name,
      verifyJwt,
      file,
      ...await closedUpload(artifactDir, file, exec),
    });
  }
  const manifest = {
    protocol: 1,
    kind: set.kind,
    toolchain: compiler,
    sources,
    functions,
  };
  await verifyFunctionBundles(set, { sourceDir, artifactDir, manifest, exec });
  return manifest;
}

/** Recheck a caller-bound QA manifest against current sources and sealed uploads. */
export const verifyQaFunctionBundles = (options) =>
  verifyFunctionBundles(QA_BUNDLE_SET, options);

/** Recheck a caller-bound manifest of one closed set against current sources and uploads. */
export async function verifyFunctionBundles(
  set,
  { sourceDir, artifactDir, manifest, exec = defaultExec },
) {
  sourceDir = resolve(sourceDir);
  artifactDir = resolve(artifactDir);
  if (await realpath(sourceDir) !== sourceDir) {
    refuse("Symlinked source directory");
  }
  if (
    !manifest ||
    !same(Object.keys(manifest).sort(), [
      "functions",
      "kind",
      "protocol",
      "sources",
      "toolchain",
    ]) ||
    manifest.protocol !== 1 || manifest.kind !== set.kind ||
    !same(
      manifest.functions?.map(({ name, verifyJwt, file }) => ({
        name,
        verifyJwt,
        file,
      })),
      set.routes.map((route) => ({ ...route, file: `${route.name}.js` })),
    )
  ) refuse("Invalid fixed QA bundle manifest");
  if (!same(await toolchain(exec, sourceDir), manifest.toolchain)) {
    refuse("Deno toolchain identity drift");
  }
  if (!same(await sourceClosure(sourceDir, exec, set), manifest.sources)) {
    refuse("QA source closure or hash drift");
  }
  await artifactInventory(
    artifactDir,
    manifest.functions.map(({ file }) => file),
  );
  for (const route of manifest.functions) {
    const actual = await closedUpload(artifactDir, route.file, exec);
    if (
      !same(route, {
        ...set.routes.find(({ name }) => name === route.name),
        file: route.file,
        ...actual,
      })
    ) {
      refuse("QA upload bundle bytes or metadata drift");
    }
  }
  return true;
}
