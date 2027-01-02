#!/usr/bin/env node
// The unprivileged half of the Firefox release workflow: build the Firefox package and the complete
// source archive AMO requires for one commit on main, and fingerprint both. This job installs npm
// packages, so it never holds the AMO credentials: it references no secret and never contacts AMO.
//
//   node scripts/release/firefox-package.mjs --out <dir>
//
// Inputs (environment only): RELEASE_MODE, RELEASE_COMMIT, RELEASE_VERSION, RELEASE_ZIP_SHA256,
// RELEASE_NOTES, RELEASE_CONFIRM_SUBMIT, the public build values named in PUBLIC_ENV_KEYS (they are
// `firefox-release` environment variables and ship inside every copy of the add-on anyway),
// ACCESS_PROOF_SERVER_DIGESTS_JSON (digests only; required once the release declares the paid tier),
// and GitHub's own GITHUB_* values. Production access trust comes from the committed
// scripts/release/production-access-keys.json at the candidate commit, as for Chrome.
//
// Writes <dir>/still-firefox-<version>.zip, <dir>/still-source-<version>.zip (with
// AMO-BUILD-INSTRUCTIONS.md) and <dir>/SHA256SUMS.json, and the step outputs zip-sha256 and
// source-sha256. Outside package-only the package fingerprint must equal firefox_zip_sha256, or
// nothing is handed to the store job. The package's manifest must be the listed add-on at this
// version and, while Firefox for Android is deferred at that commit, must not declare gecko_android.

import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseServerDigests } from "./access-trust.mjs";
import { collectPublicEnv } from "./chrome-package.mjs";
import { StoreRefusal } from "./chrome-store.mjs";
import { checkFirefoxManifest, readAndroidDeferral, readZipEntry, redactAmo } from "./firefox-amo.mjs";
import { ANDROID_CONFIG_FILE, checkInputs, checkRunContext, sourceName, zipName } from "./firefox-release.mjs";
import { assertPaidTierDeclared, buildPackages, PAID_FLAG_FILE, sha256 } from "./package.mjs";
import { parseVersions, ROOT } from "./version.mjs";

/** Check what buildPackages produced against the inputs. Returns both fingerprints. */
export function verifyBuilt({ manifest, zipBytes, sourceBytes, inputs, androidDeferred }) {
  const name = zipName(inputs.version);
  const source = sourceName(inputs.version);
  if (manifest.version !== inputs.version) throw new StoreRefusal("version-mismatch", `version.json at this commit says ${manifest.version}, not ${inputs.version}`);
  const digest = sha256(zipBytes);
  const sourceDigest = sha256(sourceBytes);
  if (manifest.files?.[name]?.sha256 !== digest) throw new StoreRefusal("package-mismatch", `${name} does not match the build's own fingerprint`);
  if (manifest.files?.[source]?.sha256 !== sourceDigest) throw new StoreRefusal("package-mismatch", `${source} does not match the build's own fingerprint`);
  checkFirefoxManifest(readZipEntry(zipBytes, "manifest.json"), { version: inputs.version, androidDeferred });
  if (inputs.zipSha256 !== "" && inputs.zipSha256 !== digest)
    throw new StoreRefusal("package-mismatch", `The rebuilt package's fingerprint ${digest} is not the approved ${inputs.zipSha256}. Nothing goes to AMO.`);
  return { digest, sourceDigest };
}

const gitIn = (root) => (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Build and verify. `build` and `git` are injectable so tests never install or build anything.
 * The candidate commit must already be on main (an ancestor of, or equal to, the checked-out main tip).
 */
export function runPackage({ env, out, root = ROOT, build = buildPackages, git = gitIn(root), log = (_line) => {} }) {
  const inputs = checkInputs(env);
  checkRunContext(env);
  try {
    git(["merge-base", "--is-ancestor", inputs.commit, "HEAD"]);
  } catch {
    throw new StoreRefusal("commit-not-on-main", "That commit is not on main");
  }
  const publicEnv = collectPublicEnv(env, "firefox-release");
  const digestsText = env.ACCESS_PROOF_SERVER_DIGESTS_JSON ?? "";
  const serverDigests = digestsText === "" ? undefined : parseServerDigests(digestsText);
  const work = mkdtempSync(join(tmpdir(), "still-firefox-candidate-"));
  const stage = join(work, "out");
  const candidate = join(work, "tree");
  try {
    git(["worktree", "add", "--detach", candidate, inputs.commit]);
    assertPaidTierDeclared(readFileSync(join(candidate, PAID_FLAG_FILE), "utf8"), parseVersions(readFileSync(join(candidate, "version.json"), "utf8")).paidTier);
    const androidDeferred = readAndroidDeferral(readFileSync(join(candidate, ANDROID_CONFIG_FILE), "utf8"));
    log(`Building ${inputs.version} from ${inputs.commit}`);
    const manifest = build({ out: stage, root: candidate, env: publicEnv, ...(serverDigests ? { serverDigests } : {}) });
    const name = zipName(inputs.version);
    const source = sourceName(inputs.version);
    const { digest, sourceDigest } = verifyBuilt({ manifest, zipBytes: readFileSync(join(stage, name)), sourceBytes: readFileSync(join(stage, source)), inputs, androidDeferred });
    mkdirSync(out, { recursive: true });
    for (const file of [name, source, "SHA256SUMS.json"]) copyFileSync(join(stage, file), join(out, file));
    return { inputs, digest, sourceDigest, name, source, accessTrust: manifest.accessTrust, androidDeferred };
  } finally {
    try {
      git(["worktree", "remove", "--force", candidate]);
    } catch {
      // The worktree may not exist if `worktree add` itself failed.
    }
    rmSync(work, { recursive: true, force: true });
  }
}

export function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.stdout ?? ((s) => process.stdout.write(s));
  const err = deps.stderr ?? ((s) => process.stderr.write(s));
  try {
    if (argv.length !== 2 || argv[0] !== "--out" || !argv[1] || argv[1].startsWith("--")) throw new StoreRefusal("usage", "usage: firefox-package.mjs --out <dir>");
    const result = runPackage({ env, out: resolve(argv[1]), ...(deps.runOptions ?? {}), log: (line) => out(line + "\n") });
    const { inputs, digest, sourceDigest, name, source, accessTrust, androidDeferred } = result;
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `zip-sha256=${digest}\nsource-sha256=${sourceDigest}\n`);
    if (env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        `## Firefox package\n\n| | |\n|---|---|\n| Mode | ${inputs.mode} |\n| Version | ${inputs.version} |\n| Commit | ${inputs.commit} |\n| Package | ${name} |\n| Package fingerprint (SHA-256) | \`${digest}\` |\n| Source archive | ${source} |\n| Source fingerprint (SHA-256) | \`${sourceDigest}\` |\n| Firefox for Android | ${androidDeferred ? "deferred (not listed)" : "allowed by this commit"} |\n| Access trust | ${accessTrust ? `${accessTrust.environment}, ${accessTrust.kids.length ? accessTrust.kids.join(", ") : "no keys"}` : "unknown"} |\n\nTo submit this exact package, start the workflow again with this commit, version and package fingerprint.\n`,
      );
    out(`${digest}  ${name}\n${sourceDigest}  ${source}\n`);
    return 0;
  } catch (error) {
    err(redactAmo(`STOP (${error instanceof StoreRefusal ? error.code : "unexpected"}): ${error?.message ?? error}`) + "\n");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
