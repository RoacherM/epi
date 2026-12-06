import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { renderInstallScript } from "../scripts/release.mjs";

const projectRoot = new URL("../", import.meta.url);
const projectRootPath = projectRoot.pathname;
const installTemplate = readFileSync(new URL("../install.sh", import.meta.url), "utf8");

const pacoVersion = JSON.parse(readFileSync(join(projectRootPath, "package.json"), "utf8")).version;
const piVersion = JSON.parse(readFileSync(join(projectRootPath, "package.json"), "utf8"))
  .dependencies["@earendil-works/pi-coding-agent"];

/** The release-rendered installer (what actually ships) -- see scripts/release.mjs and
 * The repo's own install.sh is only a template. */
function renderedInstallerPath(fixtureRoot, version, sha256) {
  const rendered = renderInstallScript(installTemplate, { version, sha256 });
  const path = join(fixtureRoot, `install-${version}.sh`);
  writeFileSync(path, rendered);
  chmodSync(path, 0o755);
  return path;
}

/** Creates a valid paco-<version>-bundle.tar.gz containing paco/dist/cli.js and paco/package.json. */
function createBundleArchive(root, version) {
  const stage = join(root, `stage-${version}`);
  const pacoDir = join(stage, "paco");
  mkdirSync(join(pacoDir, "dist"), { recursive: true });
  writeFileSync(join(pacoDir, "package.json"), JSON.stringify({ name: "paco", version }));
  writeFileSync(join(pacoDir, "dist", "cli.js"), `// fixture paco ${version}\n`);
  const archivePath = join(root, `paco-${version}-bundle.tar.gz`);
  const tar = spawnSync("tar", ["-czf", archivePath, "-C", stage, "paco"], {
    encoding: "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(tar.status, 0, tar.stderr);
  const sha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  return { archivePath, sha256, url: pathToFileURL(archivePath).href };
}

/** Fake `bun` runtime script that logs invocations and implements `--version` and executing cli.js. */
function writeFakeBun(path, versionOutput) {
  writeFileSync(
    path,
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf '1.4.5\\n'
  exit 0
fi
if [ -n "\${BUN_LOG:-}" ]; then
  printf '%s\\n' "$*" >> "$BUN_LOG"
fi
[ -f "$1" ] || exit 1
printf '${versionOutput}'
`,
  );
  chmodSync(path, 0o755);
}

/** Minimal system PATH that excludes node, npm, and bun so tests prove zero Node/npm dependency. */
const SYSTEM_ONLY_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

function createFixture(t, version = pacoVersion) {
  const root = mkdtempSync(join(tmpdir(), "paco-installer-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const installDir = join(root, "paco-install");
  const fakeBun = join(root, "fake-bun");
  const bunLog = join(root, "bun.log");
  mkdirSync(home, { recursive: true });
  writeFakeBun(fakeBun, `paco ${version}\\npi ${piVersion}\\n`);
  const bundle = createBundleArchive(root, version);
  const installerPath = renderedInstallerPath(root, version, bundle.sha256);
  return { root, home, binDir, installDir, fakeBun, bunLog, bundle, installerPath };
}

test("curl installer verifies bundle, installs without node/npm, and runs paco via Bun", (t) => {
  const f = createFixture(t);
  const result = spawnSync("/bin/sh", [f.installerPath, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: SYSTEM_ONLY_PATH,
      HOME: f.home,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_BUN: f.fakeBun,
      BUN_LOG: f.bunLog,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, new RegExp(`Downloading Paco ${pacoVersion}`));
  assert.match(result.stdout, new RegExp(`Installed Paco at ${f.binDir}/paco \\(runtime: ${f.fakeBun}\\)`));
  assert.match(result.stdout, new RegExp(`paco ${pacoVersion}\\npi ${piVersion}`));
  assert.match(result.stdout, new RegExp(`export PATH="${f.binDir}:\\$PATH"`));
  assert.equal(existsSync(join(f.binDir, "paco")), true);
  assert.equal(lstatSync(join(f.installDir, "current")).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(f.installDir, "current")), `releases/${pacoVersion}`);
  assert.equal(existsSync(join(f.installDir, "releases", pacoVersion, "dist", "cli.js")), true);
  assert.match(readFileSync(f.bunLog, "utf8"), new RegExp(`${f.installDir}/current/dist/cli\\.js --version\\n$`));
});

test("installer auto-downloads and SHA-256-verifies a private Bun runtime when no bun/node exists", (t) => {
  const f = createFixture(t);
  // Determine the exact target name install.sh detects on this host so we can serve a file:// zip.
  const targetProbe = spawnSync(
    "/bin/sh",
    ["-c", `${installTemplate.slice(0, installTemplate.indexOf("custom_dir="))}\ndetect_bun_target`],
    { encoding: "utf8", env: { PATH: SYSTEM_ONLY_PATH } },
  );
  assert.equal(targetProbe.status, 0, targetProbe.stderr);
  const target = targetProbe.stdout.trim();
  assert.match(target, /^(darwin|linux)-(aarch64|x64)/);

  const bunDistDir = join(f.root, "bun-mirror");
  const bunZipStage = join(f.root, "bun-zip-stage", `bun-${target}`);
  mkdirSync(bunDistDir, { recursive: true });
  mkdirSync(bunZipStage, { recursive: true });
  writeFakeBun(join(bunZipStage, "bun"), `paco ${pacoVersion}\\npi ${piVersion}\\n`);

  const zipPath = join(bunDistDir, `bun-${target}.zip`);
  const zipCmd = spawnSync(
    "python3",
    ["-c", `import os, zipfile, sys
with zipfile.ZipFile(sys.argv[1], "w") as z:
  z.write(sys.argv[2], sys.argv[3])
`, zipPath, join(bunZipStage, "bun"), `bun-${target}/bun`],
    { encoding: "utf8" },
  );
  assert.equal(zipCmd.status, 0, zipCmd.stderr);
  const bunSha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");

  const result = spawnSync("/bin/sh", [f.installerPath], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: SYSTEM_ONLY_PATH,
      HOME: f.home,
      PACO_BIN_DIR: f.binDir,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_BUN_BASE_URL: pathToFileURL(bunDistDir).href,
      PACO_BUN_SHA256: bunSha256,
    },
  });

  const expectedPrivateBun = join(f.installDir, "runtime", "bun", "bin", "bun");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Downloading Bun .* runtime/);
  assert.equal(existsSync(expectedPrivateBun), true);
  assert.match(result.stdout, new RegExp(`Installed Paco at ${f.binDir}/paco \\(runtime: ${expectedPrivateBun}\\)`));
  assert.match(result.stdout, new RegExp(`paco ${pacoVersion}\\npi ${piVersion}`));
});

test("installer rejects a private Bun download with the wrong checksum", (t) => {
  const f = createFixture(t);
  const targetProbe = spawnSync(
    "/bin/sh",
    ["-c", `${installTemplate.slice(0, installTemplate.indexOf("custom_dir="))}\ndetect_bun_target`],
    { encoding: "utf8", env: { PATH: SYSTEM_ONLY_PATH } },
  );
  const target = targetProbe.stdout.trim();
  const bunDistDir = join(f.root, "bun-mirror");
  mkdirSync(bunDistDir, { recursive: true });
  writeFileSync(join(bunDistDir, `bun-${target}.zip`), "corrupted zip");

  const result = spawnSync("/bin/sh", [f.installerPath], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: SYSTEM_ONLY_PATH,
      HOME: f.home,
      PACO_BIN_DIR: f.binDir,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_BUN_BASE_URL: pathToFileURL(bunDistDir).href,
      PACO_BUN_SHA256: "0".repeat(64),
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Bun runtime checksum mismatch/);
  assert.equal(existsSync(join(f.installDir, "runtime", "bun", "bin", "bun")), false);
  assert.equal(existsSync(join(f.binDir, "paco")), false);
});

test("installer rejects a bundle with the wrong checksum without modifying install directories", (t) => {
  const f = createFixture(t);
  const result = spawnSync("/bin/sh", [f.installerPath], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: SYSTEM_ONLY_PATH,
      HOME: f.home,
      PACO_BIN_DIR: f.binDir,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_PACKAGE_SHA256: "0".repeat(64),
      PACO_BUN: f.fakeBun,
    },
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, `Downloading Paco ${pacoVersion}...\n`);
  assert.match(result.stderr, /package checksum mismatch/);
  assert.equal(existsSync(join(f.installDir, "current")), false);
  assert.equal(existsSync(join(f.binDir, "paco")), false);
});

test("upgrading swaps current, keeps N-1 release for live sessions, and prunes older releases", (t) => {
  const f = createFixture(t, "0.2.8");
  const envBase = {
    PATH: `${f.binDir}${delimiter}${SYSTEM_ONLY_PATH}`,
    HOME: f.home,
    PACO_BIN_DIR: f.binDir,
    PACO_INSTALL_DIR: f.installDir,
    PACO_BUN: f.fakeBun,
  };

  const first = spawnSync("/bin/sh", [f.installerPath], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...envBase, PACO_DOWNLOAD_URL: f.bundle.url },
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readlinkSync(join(f.installDir, "current")), "releases/0.2.8");

  const v2Bundle = createBundleArchive(f.root, "0.2.9");
  const v2Installer = renderedInstallerPath(f.root, "0.2.9", v2Bundle.sha256);
  const second = spawnSync("/bin/sh", [v2Installer], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...envBase, PACO_DOWNLOAD_URL: v2Bundle.url },
  });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readlinkSync(join(f.installDir, "current")), "releases/0.2.9");
  assert.equal(existsSync(join(f.installDir, "releases", "0.2.9", "dist", "cli.js")), true);
  assert.equal(existsSync(join(f.installDir, "releases", "0.2.8")), true, "N-1 release kept for concurrently open sessions");

  const v3Bundle = createBundleArchive(f.root, "0.2.10");
  const v3Installer = renderedInstallerPath(f.root, "0.2.10", v3Bundle.sha256);
  const third = spawnSync("/bin/sh", [v3Installer], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...envBase, PACO_DOWNLOAD_URL: v3Bundle.url },
  });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(readlinkSync(join(f.installDir, "current")), "releases/0.2.10");
  assert.equal(existsSync(join(f.installDir, "releases", "0.2.9")), true, "new N-1 release retained");
  assert.equal(existsSync(join(f.installDir, "releases", "0.2.8")), false, "older N-2 release pruned");
});

test("custom --dir / PACO_INSTALL_DIR launcher propagates install metadata so paco update upgrades in place", (t) => {
  const f = createFixture(t, "0.2.8");
  // Fake Bun executes a tiny JS-like sh dispatcher: --version prints the release's version from
  // package.json, and `update <installerPath>` invokes `sh <installerPath>` just like src/update.ts.
  const dispatchBun = join(f.root, "dispatch-bun");
  writeFileSync(
    dispatchBun,
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  printf '1.4.5\\n'
  exit 0
fi
cli_js=$1
shift
if [ "\${1:-}" = "--version" ]; then
  ver=$(sed -n 's/.*"version":"\\([^"]*\\)".*/\\1/p' "$(dirname "$cli_js")/../package.json")
  printf 'paco %s\\npi ${piVersion}\\n' "$ver"
  exit 0
fi
if [ "\${1:-}" = "update" ]; then
  exec /bin/sh "$2"
fi
exit 1
`,
  );
  chmodSync(dispatchBun, 0o755);

  const installV1 = spawnSync("/bin/sh", [f.installerPath, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: `${f.binDir}${delimiter}${SYSTEM_ONLY_PATH}`,
      HOME: f.home,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_BUN: dispatchBun,
    },
  });
  assert.equal(installV1.status, 0, installV1.stderr);

  const v2Bundle = createBundleArchive(f.root, "0.2.9");
  const v2Installer = renderedInstallerPath(f.root, "0.2.9", v2Bundle.sha256);

  // Run `paco update` WITHOUT PACO_INSTALL_DIR, PACO_BIN_DIR, or PACO_BUN in caller env.
  const upd = spawnSync(join(f.binDir, "paco"), ["update", v2Installer], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: `${f.binDir}${delimiter}${SYSTEM_ONLY_PATH}`,
      HOME: f.home,
      PACO_DOWNLOAD_URL: v2Bundle.url,
    },
  });
  assert.equal(upd.status, 0, upd.stderr);
  assert.equal(existsSync(join(f.home, ".local", "bin", "paco")), false, "must not duplicate into ~/.local/bin");
  assert.equal(existsSync(join(f.home, ".paco", "current")), false, "must not duplicate into ~/.paco");

  const ver = spawnSync(join(f.binDir, "paco"), ["--version"], {
    encoding: "utf8",
    env: { PATH: SYSTEM_ONLY_PATH, HOME: f.home },
  });
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout, /paco 0\.2\.9/);
});

test("installer cleans up staging directory when archive extraction fails", (t) => {
  const f = createFixture(t);
  const badTar = join(f.root, "not-a-tar.tar.gz");
  writeFileSync(badTar, "not a gzip archive\n");
  const badSha = createHash("sha256").update(readFileSync(badTar)).digest("hex");
  const installer = renderedInstallerPath(f.root, pacoVersion, badSha);

  const result = spawnSync("/bin/sh", [installer, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: SYSTEM_ONLY_PATH,
      HOME: f.home,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: pathToFileURL(badTar).href,
      PACO_BUN: f.fakeBun,
    },
  });
  assert.notEqual(result.status, 0);
  const releasesDir = join(f.installDir, "releases");
  if (existsSync(releasesDir)) {
    const leftover = spawnSync("ls", ["-A", releasesDir], { encoding: "utf8" }).stdout.trim();
    assert.equal(leftover, "", `expected no orphaned staging dir, found: ${leftover}`);
  }
});

test("installer skips system bun older than 1.2.0 and falls back to private Bun download", (t) => {
  const f = createFixture(t);
  const oldBin = join(f.root, "old-bun-bin");
  mkdirSync(oldBin, { recursive: true });
  writeFileSync(join(oldBin, "bun"), "#!/bin/sh\nprintf '1.1.9\\n'\n");
  chmodSync(join(oldBin, "bun"), 0o755);

  const result = spawnSync("/bin/sh", [f.installerPath, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: `${oldBin}${delimiter}${SYSTEM_ONLY_PATH}`,
      HOME: f.home,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_BUN_BASE_URL: "file:///nonexistent-bun-mirror",
      PACO_BUN_SHA256: "a".repeat(64),
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Downloading Bun .* runtime/, "must ignore Bun < 1.2.0 and attempt private Bun download");
});

test("installer warns when another paco binary appears earlier in PATH", (t) => {
  const f = createFixture(t);
  const legacyBin = join(f.root, "legacy-bin");
  mkdirSync(legacyBin, { recursive: true });
  writeFileSync(join(legacyBin, "paco"), "#!/bin/sh\necho old\n");
  chmodSync(join(legacyBin, "paco"), 0o755);

  const result = spawnSync("/bin/sh", [f.installerPath, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: `${legacyBin}${delimiter}${f.binDir}${delimiter}${SYSTEM_ONLY_PATH}`,
      HOME: f.home,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
      PACO_BUN: f.fakeBun,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`another paco was found earlier in PATH at ${legacyBin}/paco`));
});

test("an unrendered install.sh (placeholders left in) fails with a clear error", () => {
  const result = spawnSync("/bin/sh", [new URL("../install.sh", import.meta.url).pathname], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { PATH: SYSTEM_ONLY_PATH, HOME: tmpdir() },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid package SHA-256/);
});

test("install.sh --help prints usage without requiring placeholders", () => {
  const result = spawnSync("/bin/sh", [new URL("../install.sh", import.meta.url).pathname, "--help"], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { PATH: SYSTEM_ONLY_PATH, HOME: tmpdir() },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--dir <path>/);
});

// Epi 0.2.10's `epi update` runs the latest release's install.sh with Epi's own variable names
// (src/update.ts at that version): EPI_BIN_DIR, EPI_INSTALL_DIR and EPI_BUN, never PACO_*.
function epiUpdateEnv(f, epiBun) {
  const epiHome = join(f.home, ".epi");
  mkdirSync(join(epiHome, "releases", "0.2.10"), { recursive: true });
  mkdirSync(join(epiHome, "pi"), { recursive: true });
  symlinkSync("releases/0.2.10", join(epiHome, "current"));
  return {
    epiHome,
    env: {
      PATH: SYSTEM_ONLY_PATH,
      HOME: f.home,
      PACO_DOWNLOAD_URL: f.bundle.url,
      EPI_BIN_DIR: f.binDir,
      EPI_INSTALL_DIR: epiHome,
      EPI_BUN: epiBun,
    },
  };
}

test("epi update from Epi 0.2.10 installs paco next to epi with its Bun, leaving Epi's install alone", (t) => {
  const f = createFixture(t);
  const { epiHome, env } = epiUpdateEnv(f, f.fakeBun);
  const result = spawnSync("/bin/sh", [f.installerPath], { cwd: projectRoot, encoding: "utf8", env });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Installed Paco at ${f.binDir}/paco \\(runtime: ${f.fakeBun}\\)`));
  const pacoHome = join(f.home, ".paco");
  assert.equal(readlinkSync(join(pacoHome, "current")), `releases/${pacoVersion}`);
  assert.equal(readlinkSync(join(epiHome, "current")), "releases/0.2.10");
  // The reminder names the directory paco reads (~/.paco here), quoted, and overwrites nothing.
  assert.match(result.stdout, new RegExp(`Found Epi data at ${epiHome}\\.`));
  assert.ok(result.stdout.includes(`  mv -n '${epiHome}'/pi '${pacoHome}'/state\n`), result.stdout);
  assert.ok(result.stdout.includes(`  mv -n '${epiHome}'/epi.json '${pacoHome}'/paco.json\n`), result.stdout);
  assert.match(result.stdout, /web-auth\.json/);
  assert.match(result.stdout, new RegExp(`anything it skips stays in ${epiHome}\\. Before removing it, check that only releases, current and runtime are left`));
});

test("epi update never reuses Epi's private Bun, which goes away with ~/.epi", (t) => {
  const f = createFixture(t);
  const { epiHome, env } = epiUpdateEnv(f, "");
  const epiBun = join(epiHome, "runtime", "bun", "bin", "bun");
  mkdirSync(dirname(epiBun), { recursive: true });
  writeFakeBun(epiBun, "epi\\n");
  const systemBin = join(f.root, "system-bin");
  mkdirSync(systemBin);
  writeFakeBun(join(systemBin, "bun"), `paco ${pacoVersion}\\n`);
  const result = spawnSync("/bin/sh", [f.installerPath], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...env, EPI_BUN: epiBun, PATH: `${systemBin}${delimiter}${SYSTEM_ONLY_PATH}` },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\(runtime: ${systemBin}/bun\\)`));
});

test("the Epi reminder points at PACO_HOME, not a separate PACO_INSTALL_DIR, and is skipped once state exists", (t) => {
  const f = createFixture(t);
  const pacoHome = join(f.root, "data");
  const run = () => spawnSync("/bin/sh", [f.installerPath, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { PATH: SYSTEM_ONLY_PATH, HOME: f.home, PACO_HOME: pacoHome, PACO_INSTALL_DIR: f.installDir, PACO_DOWNLOAD_URL: f.bundle.url, PACO_BUN: f.fakeBun },
  });
  mkdirSync(join(f.home, ".epi", "pi"), { recursive: true });

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes(`'${pacoHome}'/state`), first.stdout);
  assert.doesNotMatch(first.stdout, new RegExp(f.installDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "'?/state"));

  mkdirSync(join(pacoHome, "state"), { recursive: true });
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /Found Epi data/);
});

test("epi update skips Epi's private Bun even when it is first on PATH", (t) => {
  const f = createFixture(t);
  const { epiHome, env } = epiUpdateEnv(f, "");
  const epiBun = join(epiHome, "runtime", "bun", "bin", "bun");
  mkdirSync(dirname(epiBun), { recursive: true });
  writeFakeBun(epiBun, "epi\\n");
  const homeBun = join(f.home, ".bun", "bin", "bun");
  mkdirSync(dirname(homeBun), { recursive: true });
  writeFakeBun(homeBun, `paco ${pacoVersion}\\n`);
  const result = spawnSync("/bin/sh", [f.installerPath], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...env, EPI_BUN: epiBun, PATH: `${dirname(epiBun)}${delimiter}${SYSTEM_ONLY_PATH}` },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\(runtime: ${homeBun}\\)`));
});

test("launcher prefers the Bun the installer chose over an existing older private Bun (F35)", (t) => {
  const f = createFixture(t);
  const privateBun = join(f.installDir, "runtime", "bun", "bin", "bun");
  mkdirSync(dirname(privateBun), { recursive: true });
  writeFileSync(privateBun, "#!/bin/sh\necho 'OLD-PRIVATE-BUN'\nexit 0\n");
  chmodSync(privateBun, 0o755);

  const systemBin = join(f.root, "system-bin");
  mkdirSync(systemBin);
  writeFakeBun(join(systemBin, "bun"), `paco ${pacoVersion}\\npi ${piVersion}\\n`);

  const result = spawnSync("/bin/sh", [f.installerPath, "--dir", f.binDir], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      PATH: `${systemBin}${delimiter}${SYSTEM_ONLY_PATH}`,
      HOME: f.home,
      PACO_INSTALL_DIR: f.installDir,
      PACO_DOWNLOAD_URL: f.bundle.url,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`\\(runtime: ${systemBin}/bun\\)`));

  const run = spawnSync(join(f.binDir, "paco"), ["--version"], {
    encoding: "utf8",
    env: { PATH: SYSTEM_ONLY_PATH, HOME: f.home },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`paco ${pacoVersion}`));
  assert.doesNotMatch(run.stdout, /OLD-PRIVATE-BUN/);
});

test("installer cleanup restores old_release_backup when target_release is missing after a failed swap (F35)", (t) => {
  const f = createFixture(t);
  const releasesDir = join(f.installDir, "releases");
  const targetRelease = join(releasesDir, pacoVersion);
  const backup = join(releasesDir, `.old-${pacoVersion}-12345`);
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "marker.txt"), "previous-working-release");

  // Extract the exact cleanup() function from install.sh and run it in the mid-swap failure state
  // (old moved aside to backup, target_release absent).
  const start = installTemplate.indexOf("cleanup() {");
  const end = installTemplate.indexOf("\ntrap cleanup", start);
  const cleanupFn = installTemplate.slice(start, end);
  const res = spawnSync(
    "/bin/sh",
    ["-c", `set -eu\ntmp_dir="${join(f.root, "tmp")}"\nstage_dir=""\ntarget_release="${targetRelease}"\nold_release_backup="${backup}"\n${cleanupFn}\ncleanup\n`],
    { encoding: "utf8", env: { PATH: SYSTEM_ONLY_PATH } },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(join(targetRelease, "marker.txt")), true, "old release must be restored");
  assert.equal(existsSync(backup), false);
});
