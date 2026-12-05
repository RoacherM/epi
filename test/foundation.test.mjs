import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";


import { PACO_PACKAGE_VERSION as PACO_VERSION } from "./fixtures/paco-package-version.mjs";
import { parsePacoArgs } from "../dist/args.js";
import { PacoArgumentError } from "../dist/errors.js";
import {
  BASE_PI_RESOURCE_ARGS,
  buildPiArgs,
  preparePacoRun,
} from "../dist/host.js";
import { resolvePacoPaths } from "../dist/paths.js";

const projectRoot = new URL("../", import.meta.url);
const cliPath = new URL("../dist/cli.js", import.meta.url);

// In-process preparePacoRun calls resolve skill roots from HOME; give them one that is not the user's.
const isolatedHome = mkdtempSync(join(tmpdir(), "paco-foundation-isolated-"));
test.after(() => rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

test("Paco consumes only its own flags and preserves Pi arguments", () => {
  const parsed = parsePacoArgs([
    "--dry-run",
    "--no-project",
    "--approve",
    "--model",
    "provider/model",
    "--print",
    "hello",
  ]);

  assert.deepEqual(parsed, {
    dryRun: true,
    noProject: true,
    version: false,
    projectTrustOverride: true,
    passthrough: [
      "--model",
      "provider/model",
      "--print",
      "hello",
    ],
  });
});

test("Paco rejects every direct Pi resource flag", () => {
  const resourceArguments = [
    "--extension",
    "-e",
    "--no-extensions",
    "-ne",
    "--skill",
    "--no-skills",
    "-ns",
    "--prompt-template",
    "--no-prompt-templates",
    "-np",
    "--theme",
    "--no-themes",
    "--no-context-files",
    "-nc",
    "--system-prompt",
    "--append-system-prompt",
    "--extension=fixture.js",
    "--skill=fixture",
  ];

  for (const argument of resourceArguments) {
    assert.throws(
      () => parsePacoArgs([argument]),
      (error) =>
        error instanceof PacoArgumentError &&
        error.message.includes("managed by the Paco manifest"),
      argument,
    );
  }
});

test("Paco derives its own state directory, never a pi/ one", () => {
  const paths = resolvePacoPaths({ PACO_HOME: "/tmp/paco-foundation" });
  assert.deepEqual(paths, {
    pacoHome: "/tmp/paco-foundation",
    agentDir: "/tmp/paco-foundation/state",
    globalManifest: "/tmp/paco-foundation/paco.json",
  });
  assert.throws(
    () => resolvePacoPaths({ PACO_HOME: "relative/home" }),
    /PACO_HOME must be an absolute path/,
  );
});

test("Pi arguments always disable ambient resources", () => {
  assert.deepEqual(
    buildPiArgs(
      { rulesText: "", skills: [], externalExtensions: [] },
      ["--print", "hello"],
    ),
    [...BASE_PI_RESOURCE_ARGS, "--print", "hello"],
  );
});

test("prepared run keeps Paco flags out of Pi argv", () => {
  const prepared = preparePacoRun(
    ["--dry-run", "--no-project", "--print", "hello"],
    { PACO_HOME: "/tmp/paco-foundation", HOME: isolatedHome },
  );

  assert.equal(prepared.args.dryRun, true);
  assert.equal(prepared.args.noProject, true);
  assert.deepEqual(prepared.piArgs, [
    ...BASE_PI_RESOURCE_ARGS,
    "--print",
    "hello",
  ]);
});

test("version reports only the Paco version", () => {
  const result = spawnSync(process.execPath, [cliPath.pathname, "--version"], {
    cwd: projectRoot,
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `paco ${PACO_VERSION}\n`);
  assert.equal(result.stderr, "");
});

test("help prints only Paco's own help, covers every table flag, without loading config", () => {
  const result = spawnSync(process.execPath, [cliPath.pathname, "--help"], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...process.env, PACO_HOME: "invalid-relative-home" },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage:/m);
  assert.match(result.stdout, /--dry-run/);
  assert.match(result.stdout, /--no-project/);
  assert.match(result.stdout, /--model <pattern>/);
  assert.match(result.stdout, /paco auth print-api-key/);
  assert.match(result.stdout, /paco install <source>/);
  // Paco's own help never names Pi's CLI as a command, and never appends Pi's own --help output.
  assert.doesNotMatch(result.stdout, /^\s*pi\s/m);
  assert.doesNotMatch(result.stdout, /Pi options:/);
  assert.equal(result.stderr, "");
});

test("paco --help documents every flag in the PACO_FLAG_TABLE", async (t) => {
  const { PACO_FLAG_TABLE } = await import("../dist/args.js");
  // Isolated HOME/PACO_HOME: --help now loads extensions to build its "Extension options" section
  // (collectExtensionHelpFlags, host.ts), so it must not touch the developer's real ~/.paco.
  const home = mkdtempSync(join(tmpdir(), "paco-foundation-help-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const result = spawnSync(process.execPath, [cliPath.pathname, "--help"], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco") },
  });
  assert.equal(result.status, 0, result.stderr);
  for (const entry of PACO_FLAG_TABLE) {
    for (const flag of entry.flags) {
      assert.ok(result.stdout.includes(flag), `--help is missing ${flag}`);
    }
  }
});

// Bug 9: Pi's own parseArgs (cli/args.js) stops interpreting flags at a bare `--`, treating
// everything after it as positional message/@file text -- `paco -- --help` sends the literal string
// "--help" as a message. Paco's own `--help` check used a raw `passthrough.includes("--help")`,
// which doesn't care where "--help" appears, so it printed help anyway instead of aligning with Pi.
test("passthroughHasFlag only matches a flag before a `--` separator, not after it", async () => {
  const { passthroughHasFlag } = await import("../dist/args.js");
  assert.equal(passthroughHasFlag(["--help"], "--help"), true);
  assert.equal(passthroughHasFlag(["--", "--help"], "--help"), false);
  assert.equal(passthroughHasFlag(["-p", "--", "--help"], "--help"), false);
  assert.equal(passthroughHasFlag(["--help", "--", "hi"], "--help"), true);
  assert.equal(passthroughHasFlag(["hello"], "--help"), false);
});

test("paco -- --help sends \"--help\" as a message instead of printing help", (t) => {
  const home = mkdtempSync(join(tmpdir(), "paco-foundation-dashdash-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const fauxEcho = new URL("./fixtures/faux-echo.mjs", import.meta.url).pathname;
  mkdirSync(join(home, ".paco"), { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [fauxEcho] }));
  const result = spawnSync(process.execPath, [cliPath.pathname, "--no-project", "-p", "--", "--help"], {
    cwd: projectRoot,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1" },
    input: "",
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /paco - AI coding assistant/);
  assert.match(result.stdout, /ECHO:--help/);
});

test("a long unknown flag with no extension to claim it fails by name, not forwarded silently", (t) => {
  // Isolated PACO_HOME/HOME: the flag is now held back for extensions (args.ts) instead of being
  // rejected on sight, so this run goes all the way through piMain's own runtime creation
  // (agent-session-services.js's applyExtensionFlagValues) -- a real ~/.paco manifest must not
  // change the outcome.
  const home = mkdtempSync(join(tmpdir(), "paco-foundation-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const result = spawnSync(process.execPath, [cliPath.pathname, "--totally-unknown-flag"], {
    cwd: projectRoot,
    encoding: "utf8",
    input: "",
    timeout: 15_000,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco") },
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  // No loaded extension registered "--totally-unknown-flag", so Pi's own applyExtensionFlagValues
  // (agent-session-services.js, run from piMain for this non-interactive path) names it; Pi's own
  // main.js prints that diagnostic itself and exits before cli.ts's `paco: ` wrapper ever runs.
  assert.match(result.stderr, /Unknown option: --totally-unknown-flag/);
});

test("a short unknown flag still fails immediately, before any extension loads", () => {
  const result = spawnSync(process.execPath, [cliPath.pathname, "-zz"], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^paco: Unknown option: -zz/);
});

test("--use-theme and --tui-mode are rejected with Paco's reason, not forwarded to Pi", () => {
  for (const args of [["--use-theme", "dark"], ["--tui-mode", "fullscreen"]]) {
    const result = spawnSync(process.execPath, [cliPath.pathname, ...args], {
      cwd: projectRoot,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /not supported by Paco/);
  }
});

test("the benchmark entry's flags all parse and forward byte-for-byte (docs/development.md §20)", () => {
  const prepared = preparePacoRun(
    ["--mode", "json", "--no-session", "--no-approve", "-p", "hello"],
    { PACO_HOME: "/tmp/paco-foundation", HOME: isolatedHome },
  );
  assert.deepEqual(prepared.piArgs, [
    ...BASE_PI_RESOURCE_ARGS,
    "--mode",
    "json",
    "--no-session",
    "-p",
    "hello",
  ]);
});

test("dry-run is JSON-only and does not create PACO_HOME", (t) => {
  const pacoHome = join(tmpdir(), `paco-dry-${randomUUID()}`);
  // Isolated HOME: skills[] below asserts no auto-discovered skill roots (docs/decisions.md S1),
  // which the real ~/.agents/skills would otherwise leak in as.
  const home = mkdtempSync(join(tmpdir(), "paco-dry-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const result = spawnSync(
    process.execPath,
    [cliPath.pathname, "--dry-run", "--no-project"],
    {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...process.env, HOME: home, PACO_HOME: pacoHome },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(existsSync(pacoHome), false);
  const defaultBuiltIns = ["paco:task", "paco:mcp", "paco:hooks", "paco:web"].map((name) => ({ name, source: "default" }));
  assert.deepEqual(JSON.parse(result.stdout), {
    pacoVersion: PACO_VERSION,
    pacoHome,
    agentDir: join(pacoHome, "state"),
    globalManifest: join(pacoHome, "paco.json"),
    globalManifestLoaded: false,
    projectDiscovery: "disabled",
    projectManifest: null,
    runtimeIdentity: {
      runtime: {
        name: "Paco",
        version: PACO_VERSION,
      },
      paths: {
        pacoHome,
        stateDir: join(pacoHome, "state"),
      },
      manifests: {
        global: {
          path: join(pacoHome, "paco.json"),
          loaded: false,
        },
        project: {
          discovery: "disabled",
          path: null,
          trusted: null,
          loaded: false,
        },
      },
      resourcePolicy: {
        discovery: "manifest-and-fixed-skill-roots",
        relativePaths: "declaring-manifest-directory",
        fixedSkillRoots: ["~/.agents/skills", "<pacoHome>/skills", "<trusted project>/.paco/skills"],
      },
      declaredResources: {
        rules: [],
        skillRoots: [],
        // No Manifest: the three built-ins are on by default (decision H3/K4), with no declaredIn.
        inlineExtensions: defaultBuiltIns,
        externalExtensions: [],
      },
    },
    resourceArgs: [...BASE_PI_RESOURCE_ARGS],
    rules: [],
    skills: [],
    inlineExtensions: defaultBuiltIns,
    disabledExtensions: [],
    externalExtensions: [],
  });
});

test("argument errors use the preflight exit code", () => {
  const result = spawnSync(
    process.execPath,
    [cliPath.pathname, "--extension=fixture.js"],
    { cwd: projectRoot, encoding: "utf8" },
  );

  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^paco: --extension is managed/);
});
