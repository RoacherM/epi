#!/usr/bin/env node
// Cuts a GitHub release for the version currently in package.json: builds a self-contained
// universal bundle (`paco-<version>-bundle.tar.gz`) using Bun (`bun install --production
// --ignore-scripts --frozen-lockfile --no-save`), hashes it, renders install.sh with that
// version+hash, and uploads both as release assets. The SHA-256 is computed here and only here --
// nothing in the repo ever carries a hand-edited hash (see docs/pi-upgrade-design.md §5).
// `git`/`bun`/`tar`/`gh`/`exec` are injectable so tests never touch the network or real binaries.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

export function readPackageVersion(cwd) {
  return JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version;
}

export function computeSha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Replaces the two placeholder tokens install.sh ships with. Throws if a token is missing, so a
 * typo in the template (or in a future edit to it) fails loudly instead of shipping a broken asset.
 * Also validates `version`/`sha256` themselves (pre-merge review must-fix #8): Paco's own version is
 * always a plain release version (no "v" prefix, no prerelease), and a malformed hash here would
 * mean the sha256 computation above is broken, not a value worth shipping either way. */
export function renderInstallScript(template, { version, sha256 }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`refusing to render install.sh with an invalid Paco version: ${JSON.stringify(version)}`);
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`refusing to render install.sh with an invalid sha256: ${JSON.stringify(sha256)}`);
  }
  for (const [token, value] of [
    ["__PACO_VERSION__", version],
    ["__PACO_PACKAGE_SHA256__", sha256],
  ]) {
    if (!template.includes(token)) {
      throw new Error(`install.sh template is missing the ${token} placeholder`);
    }
    template = template.split(token).join(value);
  }
  return template;
}

function defaultExec(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** `git ls-remote` reads the remote directly, so it works without a prior fetch and without
 * assuming the local clone has the tag (relevant for a shallow CI checkout). */
export function tagExists({ cwd, tag, exec = defaultExec }) {
  const result = exec("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { cwd });
  if (result.status !== 0) {
    throw new Error(`git ls-remote failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim().length > 0;
}

/** Assembles a self-contained universal bundle (`paco-<version>-bundle.tar.gz`) in a clean staging
 * directory: copies `package.json`, `npm-shrinkwrap.json`, `dist/` and `docs/model/`, installs production
 * dependencies via Bun (migrating `npm-shrinkwrap.json` with `--frozen-lockfile --ignore-scripts`),
 * and archives the `paco/` directory with `COPYFILE_DISABLE=1` so macOS xattrs never leak in. */
export function packBundle({
  cwd,
  version,
  outputDir,
  exec = defaultExec,
  stageTempDir = () => mkdtempSync(join(tmpdir(), "paco-bundle-stage-")),
}) {
  const distDir = join(cwd, "dist");
  const shrinkwrapPath = join(cwd, "npm-shrinkwrap.json");
  if (!existsSync(join(distDir, "cli.js"))) {
    throw new Error(`cannot pack bundle: ${join(distDir, "cli.js")} not found (run build first)`);
  }
  if (!existsSync(shrinkwrapPath)) {
    throw new Error(`cannot pack bundle: ${shrinkwrapPath} not found`);
  }
  const modelDocsDir = join(cwd, "docs", "model");
  if (!existsSync(join(modelDocsDir, "codemode.md"))) {
    throw new Error(`cannot pack bundle: ${join(modelDocsDir, "codemode.md")} not found`);
  }

  const bundleName = `paco-${version}-bundle.tar.gz`;
  const bundlePath = join(outputDir, bundleName);
  const stageDir = stageTempDir();
  const bundleRoot = join(stageDir, "paco");
  try {
    mkdirSync(bundleRoot, { recursive: true });
    cpSync(join(cwd, "package.json"), join(bundleRoot, "package.json"));
    cpSync(shrinkwrapPath, join(bundleRoot, "npm-shrinkwrap.json"));
    cpSync(distDir, join(bundleRoot, "dist"), { recursive: true });
    // Model-facing references the running app points the model at (src/extensions/codemode.ts).
    cpSync(modelDocsDir, join(bundleRoot, "docs", "model"), { recursive: true });

    const install = exec(
      "bun",
      ["install", "--production", "--ignore-scripts", "--frozen-lockfile", "--no-save"],
      { cwd: bundleRoot },
    );
    if (install.status !== 0) {
      throw new Error(`bun install failed: ${install.stderr || install.stdout}`);
    }

    // Keep npm-shrinkwrap.json as the sole lockfile inside the shipped bundle.
    rmSync(join(bundleRoot, "bun.lock"), { force: true });

    const archive = exec("tar", ["-czf", bundlePath, "-C", stageDir, "paco"], {
      cwd,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    if (archive.status !== 0) {
      throw new Error(`tar failed: ${archive.stderr || archive.stdout}`);
    }
    return { bundlePath, bundleName };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/** `gh release create` also creates the tag (from --target's commit), so there is no separate
 * `git tag`/`git push` step and no bot commit to main. */
export function createRelease({ tag, targetSha, assets, exec = defaultExec, cwd }) {
  const args = ["release", "create", tag, ...assets, "--generate-notes"];
  if (targetSha !== undefined) {
    args.push("--target", targetSha);
  }
  const result = exec("gh", args, { cwd });
  if (result.status !== 0) {
    throw new Error(`gh release create failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

/**
 * Runs the full release: skip if the tag already exists (so re-running after a no-op push, or
 * `release.yml` racing `ci.yml`, is harmless); otherwise bundle with Bun, hash, render, and publish.
 */
export function runRelease({
  cwd,
  installTemplate,
  exec = defaultExec,
  targetSha = process.env.GITHUB_SHA,
  writeFile = writeFileSync,
  tempDir = () => mkdtempSync(join(tmpdir(), "paco-release-")),
  stageTempDir = () => mkdtempSync(join(tmpdir(), "paco-bundle-stage-")),
  log = () => {},
}) {
  const version = readPackageVersion(cwd);
  const tag = `v${version}`;
  if (tagExists({ cwd, tag, exec })) {
    log(`tag ${tag} already exists; skipping release`);
    return { skipped: true, version, tag };
  }

  const directory = tempDir();
  const { bundlePath, bundleName } = packBundle({ cwd, version, outputDir: directory, exec, stageTempDir });
  const sha256 = computeSha256(bundlePath);
  const rendered = renderInstallScript(installTemplate, { version, sha256 });
  const installScriptPath = join(directory, "install.sh");
  writeFile(installScriptPath, rendered);

  createRelease({ tag, targetSha, assets: [bundlePath, installScriptPath], exec, cwd });
  log(`published ${tag} (${bundleName}, sha256 ${sha256})`);
  return { skipped: false, version, tag, bundlePath, bundleName, sha256, installScriptPath };
}

async function main() {
  const cwd = process.cwd();
  const installTemplate = readFileSync(join(cwd, "install.sh"), "utf8");
  const result = runRelease({ cwd, installTemplate, log: (message) => console.log(message) });
  if (result.skipped) {
    console.log(`Nothing to do: ${result.tag} already exists.`);
  } else {
    console.log(`Released ${result.tag}.`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
