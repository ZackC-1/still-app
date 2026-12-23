import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// U3-W4 P6 / T13: the release-build env guard. It runs the guard in isolation (no Xcode, no pnpm,
// no archive) against fixture env files created in a temp dir. Nothing here reads a real .env: the
// secrets below are made-up fixture strings, and the tests assert they never appear in any output.
//
// The guard decides with the REAL Vite and WXT env loaders (release-env-state.mjs). The
// differential tests below run those loaders independently and assert the guard's verdict agrees.

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPTS, "../../..");
const GUARD = join(SCRIPTS, "release-env-guard.sh");
const ARCHIVE = join(SCRIPTS, "archive.sh");
const MARKER = join(SCRIPTS, "modern-sync-shipped");
const PBXPROJ = join(SCRIPTS, "../Still/Still.xcodeproj/project.pbxproj");
const URL_SECRET = "https://fixture-secret-host.invalid/path-xyzzy";
const KEY_SECRET = "FIXTURE-ANON-KEY-do-not-print-0123456789";
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};

/** Two package dirs with the given env files (name -> text), and a marker file. */
function fixture({ web = {}, ext = {}, marker = "not-shipped\n", packageJson = true }) {
  const root = temp("still-guard-");
  const dirs = { web: join(root, "app-webview"), ext: join(root, "ext-safari") };
  for (const [dir, files] of [[dirs.web, web], [dirs.ext, ext]]) {
    mkdirSync(dir);
    if (packageJson) writeFileSync(join(dir, "package.json"), "{}\n");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  }
  const markerPath = join(root, "modern-sync-shipped");
  if (marker !== null) writeFileSync(markerPath, marker);
  return { ...dirs, marker: markerPath };
}

function run(f, { script = GUARD, env = {}, trace = false, after = "", stamp = "" } = {}) {
  const r = spawnSync(
    "bash",
    [...(trace ? ["-x"] : []), "-c", `source "$1"; release_env_guard "$2" "$3" "$4" "$5"; status=$?; ${after || ":"}; exit $status`, "guard", script, f.web, f.ext, f.marker, stamp],
    { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" },
  );
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

const CONFIGURED = `VITE_SUPABASE_URL=${URL_SECRET}\nVITE_SUPABASE_ANON_KEY="${KEY_SECRET}"\n`;
const MODERN = "VITE_MODERN_SETTINGS_SYNC_ENABLED=true\n";
const noSecrets = (output) => {
  for (const secret of [URL_SECRET, KEY_SECRET, "fixture-secret-host", "xyzzy", "FIXTURE-ANON"]) {
    assert.equal(output.includes(secret), false, `output must not contain ${secret}`);
  }
};

// The independent oracle: the real loaders, called directly (no guard code), then the same rules.
const ORACLE = `
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
const [repo, web, ext] = process.argv.slice(1);
const req = (pkg) => createRequire(join(repo, "packages", pkg, "package.json"));
const vite = await import(pathToFileURL(req("app-webview").resolve("vite")).href);
const wxtEntry = req("ext-safari").resolve("wxt");
const { loadEnv } = await import(pathToFileURL(join(dirname(wxtEntry), "core/utils/env.mjs")).href);
const state = (e) => ({
  cfg: e.VITE_SUPABASE_URL && e.VITE_SUPABASE_ANON_KEY ? "configured" : !e.VITE_SUPABASE_URL && !e.VITE_SUPABASE_ANON_KEY ? "unconfigured" : "partial",
  modern: e.VITE_MODERN_SETTINGS_SYNC_ENABLED === "true" ? "on" : "off",
  atomic: e.VITE_APPLE_ATOMIC_SETTINGS === "true" ? "on" : "off",
});
const w = state(vite.loadEnv("production", web, "VITE_"));
process.chdir(ext);
loadEnv("production", "safari");
const x = state(vite.loadEnv("production", ext, "VITE_"));
console.log(JSON.stringify({ w, x }));
`;
function oracle(f, env = {}) {
  const r = spawnSync("node", ["--input-type=module", "-e", ORACLE, REPO, f.web, f.ext], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const { w, x } = JSON.parse(r.stdout);
  const agree = w.cfg !== "partial" && x.cfg !== "partial" && w.cfg === x.cfg && w.modern === x.modern && w.atomic === x.atomic;
  return { w, x, passes: agree };
}

/** A copy of guard + state helper (symlinked packages for dependency resolution) with mutations. */
function mutatedBundle({ guard, state } = {}) {
  const root = temp("still-guard-mut-");
  const scripts = join(root, "apps/apple/scripts");
  mkdirSync(scripts, { recursive: true });
  symlinkSync(join(REPO, "packages"), join(root, "packages"));
  for (const [name, mutation] of [["release-env-guard.sh", guard], ["release-env-state.mjs", state]]) {
    let text = readFileSync(join(SCRIPTS, name), "utf8");
    const pairs = !mutation ? [] : Array.isArray(mutation[0]) ? mutation : [mutation];
    for (const [from, to] of pairs) {
      assert.ok(text.includes(from), `mutation target missing in ${name}: ${from}`);
      text = text.replace(from, to);
    }
    writeFileSync(join(scripts, name), text);
  }
  return join(scripts, "release-env-guard.sh");
}

describe("release env guard", () => {
  test("agreeing configured builds pass", () => {
    const f = fixture({ web: { ".env": CONFIGURED + MODERN }, ext: { ".env": CONFIGURED + MODERN } });
    const r = run(f);
    assert.equal(r.status, 0, r.output);
    noSecrets(r.output);
  });

  test("agreeing unconfigured builds pass", () => {
    const f = fixture({ web: { ".env": "VITE_SUPABASE_URL=\n" }, ext: {} });
    assert.equal(run(f).status, 0);
  });

  test("a configured mismatch is refused", () => {
    const r = run(fixture({ web: { ".env": CONFIGURED }, ext: {} }));
    assert.equal(r.status, 1);
    assert.match(r.output, /app-webview is configured but ext-safari is unconfigured/);
    noSecrets(r.output);
  });

  test("a half-configured build is refused, even when both are alike", () => {
    const half = { ".env": `VITE_SUPABASE_URL=${URL_SECRET}\n` };
    const r = run(fixture({ web: half, ext: half }));
    assert.equal(r.status, 1);
    assert.match(r.output, /must be set together/);
    noSecrets(r.output);
  });

  test("a modern-flag mismatch is refused", () => {
    const r = run(fixture({ web: { ".env": CONFIGURED + MODERN }, ext: { ".env": CONFIGURED } }));
    assert.equal(r.status, 1);
    assert.match(r.output, /VITE_MODERN_SETTINGS_SYNC_ENABLED is on for app-webview but off for ext-safari/);
    noSecrets(r.output);
  });

  test("an Apple atomic-flag mismatch is refused", () => {
    const r = run(fixture({ web: { ".env": "VITE_APPLE_ATOMIC_SETTINGS=true\n" }, ext: {} }));
    assert.equal(r.status, 1);
    assert.match(r.output, /VITE_APPLE_ATOMIC_SETTINGS is on for app-webview but off for ext-safari/);
  });

  test("the process environment applies to both builds alike", () => {
    const r = run(fixture({}), { env: { VITE_SUPABASE_URL: URL_SECRET, VITE_SUPABASE_ANON_KEY: KEY_SECRET } });
    assert.equal(r.status, 0, r.output);
    noSecrets(r.output);
  });

  test("once shipped: refused without the flag, refused when unconfigured, accepted with both", () => {
    const shipped = (web, ext) => fixture({ web: { ".env": web }, ext: { ".env": ext }, marker: "shipped\n" });
    const noFlag = run(shipped(CONFIGURED, CONFIGURED));
    assert.equal(noFlag.status, 1);
    assert.match(noFlag.output, /already shipped/);
    noSecrets(noFlag.output);
    const unconfigured = run(shipped(MODERN, MODERN));
    assert.equal(unconfigured.status, 1);
    assert.match(unconfigured.output, /both builds must be configured/);
    assert.equal(run(shipped(CONFIGURED + MODERN, CONFIGURED + MODERN)).status, 0);
  });

  test("while not shipped, building without the flag is still fine", () => {
    assert.equal(run(fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED } })).status, 0);
  });

  test("an unreadable marker value, a missing marker and a non-file marker are all refused", () => {
    assert.equal(run(fixture({ marker: "maybe\n" })).status, 1);
    const missing = run(fixture({ marker: null }));
    assert.equal(missing.status, 1);
    assert.match(missing.output, /missing or not a regular file/);
    const dirMarker = fixture({});
    rmSync(dirMarker.marker);
    mkdirSync(dirMarker.marker);
    assert.equal(run(dirMarker).status, 1);
  });

  test("both package directories must exist and hold a package.json", () => {
    const noPackage = run(fixture({ packageJson: false }));
    assert.equal(noPackage.status, 1);
    assert.match(noPackage.output, /not a package directory/);
    const f = fixture({});
    const gone = run({ ...f, ext: join(dirname(f.ext), "does-not-exist") });
    assert.equal(gone.status, 1);
    assert.match(gone.output, /not a package directory/);
  });

  test("the committed marker says shipped from the 3.0 release on (owner decision D7), so every archive keeps modern sync", () => {
    assert.equal(readFileSync(MARKER, "utf8").trim(), "shipped");
  });

  test("run directly (as the Xcode phase does), the exit code is the verdict", () => {
    const run1 = (f) => spawnSync("/bin/bash", [GUARD, f.web, f.ext, f.marker], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    assert.equal(run1(fixture({})).status, 0);
    const refused = run1(fixture({ web: { ".env": CONFIGURED }, ext: {} }));
    assert.equal(refused.status, 1);
    noSecrets(`${refused.stdout}${refused.stderr}`);
  });

  test("an archive refuses without the app's public RevenueCat key, and never prints it", () => {
    const dir = temp("still-rc-key-");
    const local = join(dir, "Secrets.local.xcconfig");
    const value = ["appl", "fixturepublickey"].join("_");
    const check = (env = {}) => {
      const r = spawnSync("bash", ["-c", 'source "$1"; release_revenuecat_key_guard "$2"', "guard", GUARD, local], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
      assert.ok(!(r.stdout + r.stderr).includes("fixturepublickey"), "the key was printed");
      return r;
    };
    assert.equal(check().status, 1);
    assert.match(check().stderr, /REVENUECAT_PUBLIC_API_KEY/);
    assert.equal(check({ REVENUECAT_PUBLIC_API_KEY: ["sk", "fixturepublickey"].join("_") }).status, 1, "a secret key is refused");
    assert.equal(check({ REVENUECAT_PUBLIC_API_KEY: value }).status, 0);
    writeFileSync(local, "REVENUECAT_PUBLIC_API_KEY =\n");
    assert.equal(check().status, 1, "an empty local value is not a key");
    writeFileSync(local, `REVENUECAT_PUBLIC_API_KEY = ${value}\n`);
    assert.equal(check().status, 0);
  });

  test("archive.sh asks for the RevenueCat key before it builds, and gives an exported one to Xcode", () => {
    const text = readFileSync(ARCHIVE, "utf8");
    const guard = text.indexOf('\nrelease_revenuecat_key_guard "$PROJECT_DIR/Config/Secrets.local.xcconfig" || exit 1\n');
    assert.ok(guard > 0 && guard < text.indexOf("pnpm --filter"));
    assert.match(text, /xcodebuild archive \\\n[\s\S]*?REVENUECAT_PUBLIC_API_KEY=\$REVENUECAT_PUBLIC_API_KEY/);
  });

  test("archive.sh runs the guard before it builds anything", () => {
    const script = readFileSync(ARCHIVE, "utf8");
    const guard = script.indexOf("release_env_guard ");
    assert.ok(guard > 0, "archive.sh calls release_env_guard");
    assert.ok(script.includes('"$HERE/modern-sync-shipped"'), "it passes the committed marker");
    assert.ok(guard < script.indexOf("pnpm --filter"), "the guard comes before the first build");
    assert.ok(guard < script.indexOf("xcodebuild archive"), "and before the archive");
  });

  test("a raw xcodebuild Release archive runs the guard in both extension-resources phases", () => {
    const phases = readFileSync(PBXPROJ, "utf8")
      .split("\n")
      .filter((line) => line.includes("shellScript") && line.includes("@still/ext-safari build"));
    assert.equal(phases.length, 2, "the iOS and macOS extension-resources phases");
    for (const phase of phases) {
      const guard = phase.indexOf("release-env-guard.sh");
      assert.ok(guard > 0, "the phase runs the guard");
      assert.ok(phase.includes('if [ \\"${CONFIGURATION:-}\\" = \\"Release\\" ]'), "gated on Release");
      assert.ok(phase.includes("modern-sync-shipped"), "with the committed marker");
      assert.ok(phase.includes("packages/app-webview/dist/.env-state"), "and the web build stamp");
      assert.ok(guard < phase.indexOf("@still/ext-safari build"), "before the extension build");
      assert.ok(phase.includes("set -euo pipefail"), "a refusal fails the phase");
    }
  });
});

describe("the web build stamp (a prebuilt app-webview/dist on the raw Xcode path)", () => {
  const TOKENS = (cfg, modern = "off", atomic = "off") =>
    `app-webview.configured=${cfg}\napp-webview.modern=${modern}\napp-webview.atomic=${atomic}\n`;
  const withStamp = (text) => {
    const f = fixture({ web: {}, ext: { ".env": CONFIGURED } }); // what the extension is built with
    const stamp = join(dirname(f.web), "env-state");
    if (text !== null) writeFileSync(stamp, text);
    return { f, stamp };
  };

  test("a matching stamp passes; the web dir's files are not consulted (the bundle is already built)", () => {
    const { f, stamp } = withStamp(TOKENS("configured"));
    const r = run(f, { stamp });
    assert.equal(r.status, 0, r.output);
    noSecrets(r.output);
  });

  test("a missing stamp is refused", () => {
    const { f, stamp } = withStamp(null);
    const r = run(f, { stamp });
    assert.equal(r.status, 1);
    assert.match(r.output, /no build stamp/);
  });

  test("a stamp that differs from the extension build is refused", () => {
    for (const tokens of [TOKENS("unconfigured"), TOKEN_MODERN_ON(), TOKENS("configured", "off", "on")]) {
      const { f, stamp } = withStamp(tokens);
      const r = run(f, { stamp });
      assert.equal(r.status, 1, tokens);
      assert.match(r.output, /refusing to archive/);
    }
  });

  test("a stamp that is not plain state tokens is refused, so a value can never ride in it", () => {
    for (const text of ["", TOKENS("configured") + `leak=${KEY_SECRET}\n`, `app-webview.configured=${URL_SECRET}\n`, TOKENS("configured").split("\n")[0]]) {
      const { f, stamp } = withStamp(text);
      const r = run(f, { stamp });
      assert.equal(r.status, 1, JSON.stringify(text.slice(0, 40)));
      noSecrets(r.output);
    }
  });

  test("once shipped, the stamp must show the flag and a configured web bundle", () => {
    const f = fixture({ ext: { ".env": CONFIGURED + MODERN }, marker: "shipped\n" });
    const stamp = join(dirname(f.web), "env-state");
    writeFileSync(stamp, TOKENS("configured", "off"));
    assert.equal(run(f, { stamp }).status, 1);
    writeFileSync(stamp, TOKENS("configured", "on"));
    assert.equal(run(f, { stamp }).status, 0);
  });

  test("the app-webview build writes the stamp from the real loaders, tokens only", () => {
    const pkg = JSON.parse(readFileSync(join(REPO, "packages/app-webview/package.json"), "utf8"));
    assert.match(pkg.scripts.build, /vite build && node \.\.\/\.\.\/apps\/apple\/scripts\/release-env-state\.mjs --web-only \. > dist\/\.env-state$/);
    const f = fixture({ web: { ".env": CONFIGURED + MODERN } });
    const r = spawnSync("node", [join(SCRIPTS, "release-env-state.mjs"), "--web-only", f.web], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, TOKENS("configured", "on"));
    noSecrets(`${r.stdout}${r.stderr}`);
  });

  test("both Xcode copy phases package only the self-contained app page", () => {
    const phases = readFileSync(PBXPROJ, "utf8").split("\n")
      .filter(line => line.includes("shellScript = ") && line.includes("app-webview/dist") && line.includes("/WebUI"));
    assert.equal(phases.length, 2);
    for (const phase of phases) {
      const script = JSON.parse(phase.trim().slice("shellScript = ".length, -1));
      const root = temp("still-copy-webui-");
      const srcRoot = join(root, "apps/apple/Still");
      const dist = join(root, "packages/app-webview/dist");
      const products = join(root, "products");
      const dest = join(products, "resources/WebUI");
      mkdirSync(srcRoot, { recursive: true });
      mkdirSync(join(dist, "assets"), { recursive: true });
      mkdirSync(join(dest, "assets"), { recursive: true });
      writeFileSync(join(dist, "index.html"), "<script>0</script>");
      writeFileSync(join(dist, ".env-state"), "build stamp");
      writeFileSync(join(dist, "assets/current.js"), "0");
      writeFileSync(join(dest, "assets/previous.js"), "previous build");
      const copy = spawnSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH, SRCROOT: srcRoot, BUILT_PRODUCTS_DIR: products, UNLOCALIZED_RESOURCES_FOLDER_PATH: "resources" },
        encoding: "utf8",
      });
      assert.equal(copy.status, 0, copy.stderr);
      assert.deepEqual(readdirSync(dest), ["index.html"]);
      assert.deepEqual(readFileSync(join(dest, "index.html")), readFileSync(join(dist, "index.html")));
    }
  });
});
const TOKEN_MODERN_ON = () => "app-webview.configured=configured\napp-webview.modern=on\napp-webview.atomic=off\n";

describe("the state helper never prints values", () => {
  test("a DEBUG setting that would make the loaders print values is ignored, even run directly", () => {
    const f = fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED } });
    for (const mode of [[f.web, f.ext], ["--web-only", f.web], ["--ext-only", f.ext]]) {
      const r = spawnSync("node", [join(SCRIPTS, "release-env-state.mjs"), ...mode], {
        env: { PATH: process.env.PATH, DEBUG: "*,vite:*", NODE_DEBUG: "module" },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      noSecrets(`${r.stdout}${r.stderr}`);
    }
  });

  test("pins: WXT still loads env through ./utils/env.mjs's loadEnv(mode, browser), and neither build moves its env dir", () => {
    const require = createRequire(join(REPO, "packages/ext-safari/package.json"));
    const resolveConfig = join(dirname(require.resolve("wxt")), "core/resolve-config.mjs");
    const text = readFileSync(resolveConfig, "utf8");
    assert.ok(text.includes('import { loadEnv } from "./utils/env.mjs"'), "WXT's resolve-config imports the loader the helper uses");
    assert.ok(/loadEnv\(mode, browser\)/.test(text), "and calls it with (mode, browser)");
    for (const config of ["packages/app-webview/vite.config.ts", "packages/ext-safari/wxt.config.ts"]) {
      assert.equal(/envDir|envPrefix|loadEnv/.test(readFileSync(join(REPO, config), "utf8")), false, `${config} reads env from the package root`);
    }
  });
});

describe("it reads env the way the real loaders do (differential)", () => {
  /** The guard's verdict equals the verdict the real loaders imply; returns the oracle for checks. */
  function agrees(f, env = {}) {
    const expected = oracle(f, env);
    const r = run(f, { env });
    assert.equal(r.status === 0, expected.passes, `guard ${r.status}, loaders ${JSON.stringify(expected)}\n${r.output}`);
    noSecrets(r.output);
    return { expected, r };
  }

  test("a quoted value with a trailing comment", () => {
    agrees(fixture({ web: { ".env": CONFIGURED + 'VITE_MODERN_SETTINGS_SYNC_ENABLED="true" # on\n' }, ext: { ".env": CONFIGURED + MODERN } }));
    agrees(fixture({ web: { ".env": CONFIGURED + "VITE_MODERN_SETTINGS_SYNC_ENABLED=true # on\n" }, ext: { ".env": CONFIGURED + MODERN } }));
  });

  test("spaces around =", () => {
    agrees(fixture({ web: { ".env": CONFIGURED + "VITE_MODERN_SETTINGS_SYNC_ENABLED = true\n" }, ext: { ".env": CONFIGURED + MODERN } }));
    agrees(fixture({ web: { ".env": `VITE_SUPABASE_URL = ${URL_SECRET}\nVITE_SUPABASE_ANON_KEY = ${KEY_SECRET}\n` }, ext: { ".env": CONFIGURED } }));
  });

  test("backticks", () => {
    agrees(fixture({ web: { ".env": CONFIGURED + "VITE_MODERN_SETTINGS_SYNC_ENABLED=`true`\n" }, ext: { ".env": CONFIGURED + MODERN } }));
    agrees(fixture({ web: { ".env": `VITE_SUPABASE_URL=\`${URL_SECRET}\`\nVITE_SUPABASE_ANON_KEY=\`${KEY_SECRET}\`\n` }, ext: { ".env": CONFIGURED } }));
  });

  test(".env.safari overrides for ext-safari only (WXT loads it; the web build never does)", () => {
    const f = fixture({
      web: { ".env": CONFIGURED + MODERN },
      ext: { ".env": CONFIGURED, ".env.safari": MODERN },
    });
    const { expected } = agrees(f);
    assert.equal(expected.x.modern, "on", "WXT picks up .env.safari");
    // And a safari-only file on the web package is not read by Vite, so it never counts.
    const webOnlySafari = fixture({ web: { ".env": CONFIGURED, ".env.safari": MODERN }, ext: { ".env": CONFIGURED + MODERN } });
    assert.equal(agrees(webOnlySafari).expected.w.modern, "off");
    agrees(fixture({ web: { ".env": CONFIGURED + MODERN }, ext: { ".env": CONFIGURED + MODERN, ".env.production.safari.local": "VITE_MODERN_SETTINGS_SYNC_ENABLED=false\n" } }));
  });

  test("an exported empty variable: Vite lets it win, WXT ignores it", () => {
    const f = fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED } });
    const { expected } = agrees(f, { VITE_SUPABASE_URL: "" });
    assert.equal(expected.w.cfg, "partial", "Vite: the empty process variable wins");
    assert.equal(expected.x.cfg, "configured", "WXT: the empty process variable is replaced by the file");
    assert.equal(expected.passes, false);
    agrees(f, { VITE_MODERN_SETTINGS_SYNC_ENABLED: "" });
  });

  test("a non-empty process variable beats the files in both loaders", () => {
    agrees(fixture({ web: { ".env": CONFIGURED + MODERN }, ext: { ".env": CONFIGURED + MODERN } }), { VITE_MODERN_SETTINGS_SYNC_ENABLED: "false" });
    agrees(fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED } }), { VITE_MODERN_SETTINGS_SYNC_ENABLED: "true" });
  });

  test("exact-value rules: only true is on; later files win", () => {
    agrees(fixture({
      web: { ".env": "VITE_MODERN_SETTINGS_SYNC_ENABLED=false\n", ".env.production": MODERN },
      ext: { ".env": MODERN, ".env.production.local": "export VITE_MODERN_SETTINGS_SYNC_ENABLED='1' # off\n" },
    }));
    agrees(fixture({ web: { ".env": CONFIGURED + "VITE_MODERN_SETTINGS_SYNC_ENABLED=TRUE\n" }, ext: { ".env": CONFIGURED } }));
  });
});

describe("xtrace never leaks", () => {
  test("under bash -x the guard prints no fixture value, and tracing resumes afterwards", () => {
    const f = fixture({ web: { ".env": CONFIGURED + MODERN }, ext: { ".env": CONFIGURED + MODERN } });
    const r = run(f, {
      trace: true,
      env: { VITE_SUPABASE_URL: URL_SECRET, VITE_SUPABASE_ANON_KEY: KEY_SECRET },
      after: 'echo "tracing-resumed:$-"',
    });
    assert.equal(r.status, 0, r.output);
    noSecrets(r.output);
    assert.match(r.output, /tracing-resumed:\S*x/, "xtrace is restored after the guard returns");
  });
});

describe("negative controls: each broken guard fails the matching test", () => {
  const stampFixture = (text) => {
    const f = fixture({ web: {}, ext: { ".env": CONFIGURED } });
    const stamp = join(dirname(f.web), "env-state");
    if (text !== null) writeFileSync(stamp, text);
    return { f, stamp };
  };

  test("without the stamp checks, a missing or differing stamp passes", () => {
    const script = mutatedBundle({
      guard: [
        ['if [ ! -f "$stamp" ]; then', "if false; then"],
        ['if ! extstate="$(node "$_GUARD_DIR/release-env-state.mjs" --ext-only "$ext" 2>/dev/null)"; then', 'extstate="ext-safari.configured=configured\next-safari.modern=off\next-safari.atomic=off"; stamped="app-webview.configured=configured\napp-webview.modern=off\napp-webview.atomic=off\n"; if false; then'],
      ],
    });
    const { f, stamp } = stampFixture(null);
    assert.equal(run(f, { stamp, script }).status, 0);
    assert.equal(run(f, { stamp }).status, 1, "the real guard refuses the same fixture");
  });

  test("a helper that ignored --ext-only's stamp mode would read the web dir instead", () => {
    // Stand-in for "skip the stamp comparison": the stamp is read but the web side is re-resolved.
    const script = mutatedBundle({ guard: ['state="$stamped$(printf', 'state="$(printf'] });
    const { f, stamp } = stampFixture("app-webview.configured=unconfigured\napp-webview.modern=off\napp-webview.atomic=off\n");
    assert.notEqual(run(f, { stamp }).status, 0, "the real guard compares the stamp");
    assert.notEqual(run(f, { stamp, script }).status, 0, "without the stamp tokens the answer is incomplete, so it still refuses, by a different message");
    assert.match(run(f, { stamp, script }).output, /incomplete answer/);
  });

  test("without removing DEBUG, the helper prints a value", () => {
    const script = mutatedBundle({ state: ["delete process.env.DEBUG;\n", ""] });
    const f = fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED } });
    const helper = join(dirname(script), "release-env-state.mjs");
    const r = spawnSync("node", [helper, f.web, f.ext], { env: { PATH: process.env.PATH, DEBUG: "*" }, encoding: "utf8" });
    assert.equal(`${r.stdout}${r.stderr}`.includes("fixture-secret-host"), true, "the control proves the check can fail");
  });

  const mismatch = () => fixture({ web: { ".env": CONFIGURED }, ext: {} });

  test("a guard that always passes lets a configured mismatch through", () => {
    const script = mutatedBundle({ guard: ["  local failed=0 dir\n", "  return 0\n  local failed=0 dir\n"] });
    assert.equal(run(mismatch(), { script }).status, 0);
  });

  test("without the modern-flag comparison, a flag mismatch passes", () => {
    const script = mutatedBundle({ guard: ['if [ "$web_mod" != "$ext_mod" ]; then', "if false; then"] });
    assert.equal(run(fixture({ web: { ".env": MODERN }, ext: {} }), { script }).status, 0);
  });

  test("without the atomic comparison, an atomic mismatch passes", () => {
    const script = mutatedBundle({ guard: ['if [ "$web_atom" != "$ext_atom" ]; then', "if false; then"] });
    assert.equal(run(fixture({ web: { ".env": "VITE_APPLE_ATOMIC_SETTINGS=true\n" }, ext: {} }), { script }).status, 0);
  });

  test("without the one-way guard, a shipped marker no longer explains a missing flag", () => {
    const script = mutatedBundle({ guard: ["    shipped)\n", "    NEVER-MATCHES)\n"] });
    const r = run(fixture({ marker: "shipped\n" }), { script });
    assert.equal(/already shipped/.test(r.output), false);
  });

  test("without the fail-closed marker check, a missing marker passes", () => {
    // Both the explicit check and the unreadable-file fallback removed: a missing marker reads as "not-shipped".
    const script = mutatedBundle({
      guard: [
        ['if [ ! -f "$marker" ]; then', "if false; then"],
        ['shipped="$(tr -d \'[:space:]\' < "$marker" 2>/dev/null)" || shipped="unreadable"', 'shipped="$(tr -d \'[:space:]\' < "$marker" 2>/dev/null)" || shipped="not-shipped"'],
      ],
    });
    assert.equal(run(fixture({ marker: null }), { script }).status, 0);
  });

  test("without the package check, a directory with no package.json passes", () => {
    const script = mutatedBundle({ guard: ['if [ ! -d "$dir" ] || [ ! -f "$dir/package.json" ]; then', "if false; then"] });
    assert.equal(run(fixture({ packageJson: false }), { script }).status, 0);
  });

  test("a reimplemented loader that misses .env.safari would pass what the real loaders refuse", () => {
    // Stand-in for the old bash parser: ignore WXT's loader entirely.
    const script = mutatedBundle({ state: ['wxtLoadEnv("production", "safari");', "/* WXT loader skipped */"] });
    const f = fixture({ web: { ".env": CONFIGURED + MODERN }, ext: { ".env": CONFIGURED, ".env.safari": MODERN } });
    assert.equal(run(f).status, 0, "the real guard sees .env.safari and agrees");
    assert.equal(run(fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED, ".env.safari": MODERN } })).status, 1);
    assert.equal(run(fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED, ".env.safari": MODERN } }), { script }).status, 0);
  });

  test("a guard that leaked a value (state helper stdout) would show it under bash -x only if xtrace stayed on", () => {
    const leak = ['process.stdout.write(`${out.join("\\n")}\\n`);', 'process.stdout.write(`leak=${process.env.VITE_SUPABASE_URL}\\n${out.join("\\n")}\\n`);'];
    const f = fixture({ web: { ".env": CONFIGURED }, ext: { ".env": CONFIGURED } });
    const env = { VITE_SUPABASE_URL: URL_SECRET };
    // The guard that switches xtrace off: nothing leaks even with a leaking helper.
    const guarded = run(f, { script: mutatedBundle({ state: leak }), trace: true, env });
    noSecrets(guarded.output);
    // The same, with xtrace left on: the trace of the parsing loop shows the secret.
    const unguarded = run(f, {
      script: mutatedBundle({ state: leak, guard: ["  { set +x; } 2>/dev/null\n", "  :\n"] }),
      trace: true,
      env,
    });
    assert.equal(unguarded.output.includes("fixture-secret-host"), true, "the control proves the check can fail");
  });
});

describe("archive.sh runs to its end", () => {
  /** archive.sh in a copy of the repository's layout, with every tool it calls replaced by a fake. */
  function runArchive({ platform = "ios", env = {}, edit = (text) => text } = {}) {
    const root = temp("still-archive-");
    const scripts = join(root, "apps/apple/scripts");
    const bin = join(root, "bin");
    const dirs = [scripts, bin, "packages/app-webview/dist", "packages/ext-safari/dist/safari-mv3", "apps/apple/Still"];
    for (const dir of dirs) mkdirSync(resolve(root, dir), { recursive: true });
    for (const name of ["release-env-guard.sh", "modern-sync-shipped", "ExportOptions.plist"]) copyFileSync(join(SCRIPTS, name), join(scripts, name));
    writeFileSync(join(scripts, "archive.sh"), edit(readFileSync(ARCHIVE, "utf8")));
    const state = (name) => `${name}.configured=configured\n${name}.modern=on\n${name}.atomic=on\n`;
    for (const name of ["app-webview", "ext-safari"]) writeFileSync(join(root, "packages", name, "package.json"), "{}\n");
    writeFileSync(join(root, "packages/app-webview/dist/.env-state"), state("app-webview"));
    writeFileSync(join(root, "packages/ext-safari/dist/safari-mv3/manifest.json"), "{}\n");
    const calls = join(root, "calls");
    const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s|' ${name} "$@" >> "${calls}"; echo >> "${calls}"\n${body}\n`, { mode: 0o755 });
    fake("node", `case "$1" in *release-env-state.mjs) printf '${state("app-webview")}${state("ext-safari")}' ;; esac`);
    fake("pnpm", "");
    fake("xcrun", "");
    fake("xcodebuild", 'while [ $# -gt 0 ]; do if [ "$1" = -exportPath ]; then mkdir -p "$2"; : > "$2/Still.ipa"; : > "$2/Still.pkg"; fi; shift; done');
    const r = spawnSync("bash", [join(scripts, "archive.sh")], {
      encoding: "utf8",
      // The system bash (3.2 on a Mac), in the UTF-8 locale GitHub's Mac uses.
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        LC_ALL: "en_US.UTF-8",
        ASC_KEY_ID: "FIXTUREKEY",
        ASC_ISSUER_ID: "fixture-issuer",
        ASC_KEY_PATH: join(root, "fixture-key"),
        STILL_ARCHIVE_PLATFORM: platform,
        STILL_WEB_BUNDLES: "prebuilt",
        REVENUECAT_PUBLIC_API_KEY: ["appl", "fixture"].join("_"),
        ...env,
      },
    });
    return { status: r.status, output: r.stdout + r.stderr, calls: readFileSync(calls, "utf8").split("\n") };
  }

  for (const [platform, scheme, artifact] of [["ios", "Still (iOS)", "Still.ipa"], ["macos", "Still (macOS)", "Still.pkg"]])
    test(`${platform}: archives, exports and reports the package, and restores the plists`, () => {
      const { status, output, calls } = runArchive({ platform });
      assert.equal(status, 0, output);
      assert.match(output, new RegExp(`==> Exported: .*/${artifact}\\n`));
      const [archive, exported] = calls.filter((c) => c.startsWith("xcodebuild|"));
      assert.ok(archive.startsWith(`xcodebuild|archive|-scheme|${scheme}|`), archive);
      assert.ok(exported.startsWith("xcodebuild|-exportArchive|"), exported);
      assert.ok(calls.some((c) => c.includes("|apple-restore|")));
      assert.ok(!calls.some((c) => c.startsWith("pnpm|") || c.startsWith("xcrun|")), "nothing is rebuilt or uploaded");
    });

  test("building the web bundles only ends well without a key", () => {
    const { status, output, calls } = runArchive({ env: { STILL_WEB_BUNDLES: "only", ASC_KEY_ID: "", ASC_ISSUER_ID: "", ASC_KEY_PATH: "" } });
    assert.equal(status, 0, output);
    assert.ok(!calls.some((c) => c.startsWith("xcodebuild|")));
  });

  test("a script stopped by an unset variable fails, and still restores the plists", () => {
    const { status, calls } = runArchive({ edit: (text) => text.replace("-scheme \"$SCHEME\"", "-scheme \"$NEVER_SET\"") });
    assert.notEqual(status, 0);
    assert.ok(calls.some((c) => c.includes("|apple-restore|")));
  });

  // Bash 3.2 reads the first byte of "…" as part of the name in "$SCHEME…".
  test("no shell script puts a non-ASCII character straight after an unbraced variable", () => {
    for (const name of readdirSync(SCRIPTS).filter((n) => n.endsWith(".sh")))
      assert.doesNotMatch(readFileSync(join(SCRIPTS, name), "utf8"), /\$[A-Za-z_][A-Za-z0-9_]*[^ -~\s]/, name);
  });
});
