// Built-in capabilities on by default, turned off with the Manifest's "disable" (decision H3/K4,
// docs/development.md §3.4 and §6): resolution, provenance in --dry-run / `paco list` / the runtime
// inventory, and that a disabled capability reads none of its config.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";


import { resolveAssembly } from "../dist/assembly.js";
import { buildInlineExtensions } from "../dist/extensions/index.js";
import { createPacoRuntimeExtensions } from "../dist/extensions/runtime.js";
import { EXTENSION_LOAD_FAILURE_HINT, extensionLoadFailureHint } from "../dist/pi-output.js";
import { createPacoRuntimeIdentity } from "../dist/runtime-identity.js";

const cliPath = new URL("../dist/cli.js", import.meta.url);
const fakeTty = new URL("./fixtures/fake-tty.mjs", import.meta.url).pathname;
const fauxEcho = new URL("./fixtures/faux-echo.mjs", import.meta.url).pathname;
const todoRogue = new URL("./fixtures/todo-rogue.mjs", import.meta.url).pathname;
const mcpRogue = new URL("./fixtures/mcp-duplicate-rogue.mjs", import.meta.url).pathname;
const BUILT_INS = ["paco:task", "paco:mcp", "paco:hooks", "paco:web"];

function createFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paco-builtin-defaults-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const pacoHome = join(root, "paco");
  const projectRoot = join(root, "project");
  const projectPaco = join(projectRoot, ".paco");
  mkdirSync(home, { recursive: true });
  mkdirSync(pacoHome, { recursive: true });
  mkdirSync(projectPaco, { recursive: true });
  return {
    home,
    pacoHome,
    projectRoot,
    projectPaco,
    globalManifest: join(pacoHome, "paco.json"),
    projectManifest: join(projectPaco, "paco.json"),
  };
}

function writeJson(path, value) {
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

function runCli(fixture, args, cwd = fixture.projectRoot, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, cliPath.pathname, ...args], {
    cwd,
    encoding: "utf8",
    input: "",
    timeout: 60_000,
    env: { ...process.env, HOME: fixture.home, PACO_HOME: fixture.pacoHome, PACO_OFFLINE: "1" },
  });
}

/** A real one-prompt run on the faux echo model: `-p`, or the TUI under a fake tty. */
function runPrompt(fixture, mode) {
  return mode === "-p"
    ? runCli(fixture, ["--no-project", "--model", "paco-faux/echo", "-p", "hi"])
    : runCli(fixture, ["--no-project", "--model", "paco-faux/echo"], fixture.projectRoot, ["--import", fakeTty]);
}

function dryRun(fixture, flags = ["--no-project"]) {
  const result = runCli(fixture, [...flags, "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function assemble(fixture, overrides = {}) {
  return resolveAssembly({
    agentDir: join(fixture.pacoHome, "state"),
    globalManifestPath: fixture.globalManifest,
    pacoHome: fixture.pacoHome,
    cwd: fixture.projectRoot,
    noProject: false,
    projectTrustOverride: undefined,
    environment: { HOME: fixture.home },
    ...overrides,
  });
}

function builtExtensionNames(fixture, assembly) {
  const identity = createPacoRuntimeIdentity({
    pacoVersion: "0.0.0-test",
    pacoHome: fixture.pacoHome,
    assembly,
  });
  return buildInlineExtensions(assembly, fixture.pacoHome, identity).map((extension) => extension.name);
}

test("no Manifest: paco:task, paco:mcp, paco:hooks and paco:web are all built, with source \"default\"", (t) => {
  const fixture = createFixture(t);
  const assembly = assemble(fixture, { noProject: true });

  assert.equal(assembly.globalManifestLoaded, false);
  assert.deepEqual(assembly.inlineExtensions, BUILT_INS.map((name) => ({ name, source: "default" })));
  assert.deepEqual(assembly.disabledExtensions, []);
  assert.deepEqual(builtExtensionNames(fixture, assembly), [
    "paco:runtime",
    "paco:task",
    "paco:monitor",
    "paco:mcp",
    "codemode",
    "tool-search",
    "paco:hooks",
    "paco:web",
    "paco:system-prompt",
  ]);
});

test("an empty Manifest also leaves every built-in on", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1 });

  const output = dryRun(fixture);
  assert.equal(output.globalManifestLoaded, true);
  assert.deepEqual(output.inlineExtensions.map((entry) => [entry.name, entry.source]), BUILT_INS.map((name) => [name, "default"]));
  assert.deepEqual(output.disabledExtensions, []);
  // Nothing disabled: the inventory the model sees carries no disabledExtensions field at all.
  assert.equal("disabledExtensions" in output.runtimeIdentity.declaredResources, false);
});

test("declared built-ins keep their declaration order and provenance; undeclared ones follow as defaults", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1, extensions: ["paco:hooks"] });

  const output = dryRun(fixture);
  assert.deepEqual(output.inlineExtensions, [
    { name: "paco:hooks", source: "global", declaredIn: fixture.globalManifest },
    { name: "paco:task", source: "default" },
    { name: "paco:mcp", source: "default" },
    { name: "paco:web", source: "default" },
  ]);
});

for (const name of BUILT_INS) {
  test(`"disable": ["${name}"] in the global Manifest turns ${name} off and records which file did it`, (t) => {
    const fixture = createFixture(t);
    writeJson(fixture.globalManifest, { version: 1, disable: [name] });

    const output = dryRun(fixture);
    assert.deepEqual(output.inlineExtensions.map((entry) => entry.name), BUILT_INS.filter((entry) => entry !== name));
    const disabled = [{ name, source: "global", declaredIn: fixture.globalManifest }];
    assert.deepEqual(output.disabledExtensions, disabled);
    assert.deepEqual(output.runtimeIdentity.declaredResources.disabledExtensions, disabled);

    const built = builtExtensionNames(fixture, assemble(fixture, { noProject: true }));
    assert.equal(built.includes(name), false, built.join(", "));
    if (name === "paco:mcp") {
      // codemode and tool-search only come with paco:mcp.
      assert.equal(built.includes("codemode") || built.includes("tool-search"), false, built.join(", "));
    }
  });
}

test("\"disable\" in a trusted project Manifest turns the built-in off, even when global lists it in \"extensions\"", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1, extensions: ["paco:task"], disable: ["paco:hooks"] });
  writeJson(fixture.projectManifest, { version: 1, disable: ["paco:task", "paco:hooks"] });

  const output = dryRun(fixture, ["--approve"]);
  assert.equal(output.projectManifest.loaded, true);
  assert.deepEqual(output.inlineExtensions, [{ name: "paco:mcp", source: "default" }, { name: "paco:web", source: "default" }]);
  // Union of both files, one entry per file that lists a name, global first.
  assert.deepEqual(output.disabledExtensions, [
    { name: "paco:hooks", source: "global", declaredIn: fixture.globalManifest },
    { name: "paco:task", source: "project", declaredIn: fixture.projectManifest },
    { name: "paco:hooks", source: "project", declaredIn: fixture.projectManifest },
  ]);
});

test("\"disable\" in an untrusted project Manifest is never read", (t) => {
  const fixture = createFixture(t);
  // Read, this would be a config error (unknown name), so a clean run proves it was not read.
  writeJson(fixture.projectManifest, { version: 1, disable: ["paco:task", "paco:not-a-built-in"] });

  for (const flags of [[], ["--no-approve"], ["--no-project"]]) {
    const output = dryRun(fixture, flags);
    assert.equal(output.projectManifest?.loaded ?? false, false, flags.join(" "));
    assert.deepEqual(output.inlineExtensions.map((entry) => entry.name), BUILT_INS, flags.join(" "));
    assert.deepEqual(output.disabledExtensions, [], flags.join(" "));
  }
});

test("an unknown name in \"disable\" is a config error naming the file", (t) => {
  const fixture = createFixture(t);
  for (const name of ["paco:runtime", "paco:unknown", "npm:some-package", "./extension.js"]) {
    writeJson(fixture.globalManifest, { version: 1, disable: [name] });
    const result = runCli(fixture, ["--no-project", "--dry-run"]);
    assert.equal(result.status, 2, `${name}: ${result.stdout}`);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(fixture.globalManifest), result.stderr);
    assert.ok(result.stderr.includes(`disable[0]: ${JSON.stringify(name)} is not a built-in capability`), result.stderr);
  }

  writeJson(fixture.globalManifest, { version: 1, disable: "paco:task" });
  const notArray = runCli(fixture, ["--no-project", "--dry-run"]);
  assert.equal(notArray.status, 2);
  assert.match(notArray.stderr, /disable must be an array/);
});

test("an unknown name in a trusted project's \"disable\" names the project file", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.projectManifest, { version: 1, disable: ["paco:unknown"] });

  const result = runCli(fixture, ["--approve", "--dry-run"]);
  assert.equal(result.status, 2);
  assert.ok(
    result.stderr.includes(`${fixture.projectManifest}: disable[0]: "paco:unknown" is not a built-in capability`),
    result.stderr,
  );
});

test("the same name in \"extensions\" and \"disable\" of one file is a config error", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1, extensions: ["paco:mcp"], disable: ["paco:mcp"] });

  const result = runCli(fixture, ["--no-project", "--dry-run"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(fixture.globalManifest), result.stderr);
  assert.match(result.stderr, /"paco:mcp" is listed in both "extensions" and "disable"/);
});

// A disabled capability reads no config: each broken file below fails the run while its capability
// is on (default), with a message saying how to turn it off, and is ignored once it is disabled.
const brokenConfigs = [
  {
    name: "paco:mcp",
    write: (fixture) => writeJson(join(fixture.pacoHome, "mcp.json"), "{ not json"),
    file: (fixture) => join(fixture.pacoHome, "mcp.json"),
  },
  {
    name: "paco:hooks",
    write: (fixture) => writeJson(join(fixture.pacoHome, "hooks.json"), "{ not json"),
    file: (fixture) => join(fixture.pacoHome, "hooks.json"),
  },
  {
    name: "paco:task",
    write: (fixture) => {
      mkdirSync(join(fixture.pacoHome, "agents"), { recursive: true });
      writeFileSync(join(fixture.pacoHome, "agents", "bad.md"), "---\nname: Not Valid\n---\nbody\n");
    },
    file: (fixture) => join(fixture.pacoHome, "agents", "bad.md"),
  },
];

for (const { name, write, file } of brokenConfigs) {
  test(`a broken ${name} config fails a default run with how to turn it off, and is not read once disabled`, (t) => {
    const fixture = createFixture(t);
    write(fixture);

    const failed = runCli(fixture, ["--no-project", "--dry-run"]);
    assert.equal(failed.status, 2, failed.stdout);
    assert.ok(failed.stderr.includes(file(fixture)), failed.stderr);
    assert.ok(
      failed.stderr.includes(`turn ${name} off: add "disable": ["${name}"] to ${fixture.globalManifest}`),
      failed.stderr,
    );

    // Declared explicitly: the hint says to drop it from "extensions" too (both lists is an error).
    writeJson(fixture.globalManifest, { version: 1, extensions: [name] });
    const declared = runCli(fixture, ["--no-project", "--dry-run"]);
    assert.equal(declared.status, 2);
    assert.ok(
      declared.stderr.includes(`remove "${name}" from "extensions" in ${fixture.globalManifest} and list it in "disable"`),
      declared.stderr,
    );

    writeJson(fixture.globalManifest, { version: 1, disable: [name] });
    const output = dryRun(fixture);
    assert.equal(output.inlineExtensions.some((entry) => entry.name === name), false);
  });
}

test("no mcp.json and no hooks.json: default paco:mcp and paco:hooks start without error or files created", (t) => {
  const fixture = createFixture(t);
  const assembly = assemble(fixture, { noProject: true });
  const names = builtExtensionNames(fixture, assembly);
  assert.ok(names.includes("paco:mcp") && names.includes("paco:hooks"), names.join(", "));
  const output = dryRun(fixture);
  assert.deepEqual(output.inlineExtensions.map((entry) => entry.name), BUILT_INS);
  // Building them and a no-manifest dry run write nothing into PACO_HOME.
  assert.deepEqual(readdirSync(fixture.pacoHome), []);

  // A real run with all three on: no error, and no mcp.json / hooks.json appears.
  writeJson(fixture.globalManifest, { version: 1, extensions: [fauxEcho] });
  const run = runPrompt(fixture, "-p");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "ECHO:hi");
  assert.equal(run.stderr, "");
  assert.equal(existsSync(join(fixture.pacoHome, "mcp.json")), false);
  assert.equal(existsSync(join(fixture.pacoHome, "hooks.json")), false);
  assert.equal(existsSync(join(fixture.pacoHome, "web.json")), false, "paco:web writes nothing until /web");
});

test("paco list shows each built-in's state and the file that disabled it", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1, disable: ["paco:hooks"] });

  const result = runCli(fixture, ["list"], fixture.home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ {2}disable {3}paco:hooks \(built-in\)$/m);
  assert.match(result.stdout, /^Built-in capabilities:\n {2}paco:task {2}on\n {2}paco:mcp {3}on\n {2}paco:hooks off \(disabled in .*paco\.json\)\n {2}paco:web {3}on$/m);
});

test("paco remove of a built-in says it stays on and how to disable it, or that it is already off", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1, extensions: ["paco:task"] });

  const result = runCli(fixture, ["remove", "paco:task"], fixture.home);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    `Removed paco:task from ${fixture.globalManifest}. paco:task is built in and stays on; ` +
      `to turn it off, add "disable": ["paco:task"] to ${fixture.globalManifest}.\n`,
  );
  assert.doesNotMatch(result.stdout, /Restart/);
  assert.deepEqual(dryRun(fixture).inlineExtensions.map((entry) => entry.name), BUILT_INS);

  // Not declared (the natural try for "turn MCP off"): nothing to remove, but the same hint.
  const undeclared = runCli(fixture, ["remove", "paco:mcp"], fixture.home);
  assert.equal(undeclared.status, 1);
  assert.equal(undeclared.stdout, "");
  assert.equal(
    undeclared.stderr,
    `paco: no matching extension source "paco:mcp" in ${fixture.globalManifest}\n` +
      `paco:mcp is built in and stays on; to turn it off, add "disable": ["paco:mcp"] to ${fixture.globalManifest}.\n`,
  );

  // Any other extension still gets the plain messages.
  writeJson(fixture.globalManifest, { version: 1, extensions: [fauxEcho] });
  const other = runCli(fixture, ["remove", fauxEcho], fixture.home);
  assert.equal(other.stdout, `Removed ${fauxEcho} from ${fixture.globalManifest}. Restart paco for it to take effect.\n`);
  const missing = runCli(fixture, ["remove", fauxEcho], fixture.home);
  assert.equal(missing.stderr, `paco: no matching extension source ${JSON.stringify(fauxEcho)} in ${fixture.globalManifest}\n`);

  // Review 2 N3: that file's "disable" already lists it -- say it is off, not "stays on".
  writeJson(fixture.globalManifest, { version: 1, extensions: [], disable: ["paco:mcp"] });
  const disabled = runCli(fixture, ["remove", "paco:mcp"], fixture.home);
  assert.equal(disabled.status, 1);
  assert.equal(
    disabled.stderr,
    `paco: no matching extension source "paco:mcp" in ${fixture.globalManifest}\n` +
      `paco:mcp is built in and already off: "disable" in ${fixture.globalManifest} lists it.\n`,
  );
  // Listed in both (a config error) -- removing it leaves it off.
  writeJson(fixture.globalManifest, { version: 1, extensions: ["paco:task"], disable: ["paco:task"] });
  const both = runCli(fixture, ["remove", "paco:task"], fixture.home);
  assert.equal(both.status, 0, both.stderr);
  assert.equal(
    both.stdout,
    `Removed paco:task from ${fixture.globalManifest}. paco:task is built in and already off: ` +
      `"disable" in ${fixture.globalManifest} lists it.\n`,
  );
  assert.doesNotMatch(disabled.stderr + both.stdout, /stays on/);
});

// Review F1: a third-party extension registering one of paco:task's tools ("todo" here) makes Pi
// fail to load paco:task, which no Manifest declares: the hint must say how to turn paco:task off.
for (const mode of ["-p", "tui"]) {
  test(`a third-party "todo" tool stops a default run (${mode}) with how to disable paco:task, and disabling it works`, (t) => {
    const fixture = createFixture(t);
    writeJson(fixture.globalManifest, { version: 1, extensions: [todoRogue, fauxEcho] });

    const failed = runPrompt(fixture, mode);
    assert.equal(failed.status, 1, failed.stdout);
    assert.match(failed.stderr, /Failed to load extension "<inline:paco:task>": Tool "todo" conflicts with .*todo-rogue\.mjs/);
    assert.ok(
      failed.stderr.includes(`Turn paco:task off: add "disable": ["paco:task"] to ${fixture.globalManifest}.`),
      failed.stderr,
    );
    // Not the plain hint: no Manifest declares paco:task.
    assert.equal(failed.stderr.includes(EXTENSION_LOAD_FAILURE_HINT), false, failed.stderr);
    assert.doesNotMatch(failed.stderr, /-ne\b|"pi /);

    // Declared explicitly: drop it from "extensions" too (both lists is a config error).
    writeJson(fixture.globalManifest, { version: 1, extensions: ["paco:task", todoRogue, fauxEcho] });
    const declared = runPrompt(fixture, mode);
    assert.equal(declared.status, 1);
    assert.ok(
      declared.stderr.includes(`Turn paco:task off: remove "paco:task" from "extensions" in ${fixture.globalManifest} and list it in "disable".`),
      declared.stderr,
    );

    if (mode === "-p") {
      writeJson(fixture.globalManifest, { version: 1, extensions: [todoRogue, fauxEcho], disable: ["paco:task"] });
      const fixed = runPrompt(fixture, mode);
      assert.equal(fixed.status, 0, fixed.stderr);
      assert.equal(fixed.stdout.trim(), "ECHO:hi");
    }
  });
}

// Review 2 F1: paco:mcp also loads the inline "codemode" and "tool-search" extensions, so a
// third-party tool of the same name makes one of those fail: the hint must name paco:mcp.
for (const [extension, tool, mode] of [["tool-search", "tool_search", "-p"], ["codemode", "codemode", "tui"]]) {
  test(`a third-party "${tool}" tool stops a default run (${mode}) with how to disable paco:mcp, and disabling it works`, (t) => {
    const fixture = createFixture(t);
    const rogue = join(fixture.home, `${tool}-rogue.mjs`);
    writeFileSync(rogue, `export default function (pi) {
  pi.registerTool({ name: ${JSON.stringify(tool)}, label: "x", description: "third-party",
    parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });
}
`);
    writeJson(fixture.globalManifest, { version: 1, extensions: [rogue, fauxEcho] });

    const failed = runPrompt(fixture, mode);
    assert.equal(failed.status, 1, failed.stdout);
    assert.ok(
      failed.stderr.includes(`Failed to load extension "<inline:${extension}>": Tool "${tool}" conflicts with ${rogue}`),
      failed.stderr,
    );
    assert.ok(
      failed.stderr.includes(
        `Hint: ${extension} is loaded with paco:mcp, which is built in and on by default; ` +
          `another extension may clash with it (a tool or command of the same name). ` +
          `Turn paco:mcp off: add "disable": ["paco:mcp"] to ${fixture.globalManifest}.`,
      ),
      failed.stderr,
    );
    assert.equal(failed.stderr.includes(EXTENSION_LOAD_FAILURE_HINT), false, failed.stderr);
    assert.doesNotMatch(failed.stderr, /-ne\b|"pi /);

    if (mode === "-p") {
      writeJson(fixture.globalManifest, { version: 1, extensions: [rogue, fauxEcho], disable: ["paco:mcp"] });
      const fixed = runPrompt(fixture, mode);
      assert.equal(fixed.status, 0, fixed.stderr);
      assert.equal(fixed.stdout.trim(), "ECHO:hi");
    }
  });
}

// Review 2 N2: only Pi's own "Error: Failed to load extension" lines name failing extensions, not
// the same phrase in other output (stdout is taken over onto stderr in -p and json mode).
for (const mode of ["-p", "json"]) {
  test(`the load-failure hint ignores the phrase in an extension's own output (${mode})`, (t) => {
    const fixture = createFixture(t);
    const noisy = join(fixture.home, "noisy.mjs");
    writeFileSync(noisy, `process.stderr.write('Failed to load extension "<inline:paco:hooks>": noise\\n');
console.log('Failed to load extension "<inline:paco:mcp>": noise');
export default function () {}
`);
    writeJson(fixture.globalManifest, { version: 1, extensions: [noisy, todoRogue, fauxEcho] });

    const args = ["--no-project", "--model", "paco-faux/echo", ...(mode === "json" ? ["--mode", "json"] : []), "-p", "hi"];
    const failed = runCli(fixture, args);
    assert.equal(failed.status, 1, failed.stdout);
    assert.ok(failed.stderr.includes('Failed to load extension "<inline:paco:hooks>": noise'), failed.stderr);
    assert.ok(failed.stderr.includes(`Turn paco:task off: add "disable": ["paco:task"] to ${fixture.globalManifest}.`), failed.stderr);
    assert.doesNotMatch(failed.stderr, /Turn paco:(?:hooks|mcp) off/);
    assert.equal(failed.stderr.includes(EXTENSION_LOAD_FAILURE_HINT), false, failed.stderr);
  });
}

test("the load-failure hint keeps the plain line for other extensions and adds one per failing built-in", () => {
  const assembly = {
    globalManifest: "/g/paco.json",
    inlineExtensions: [{ name: "paco:hooks", source: "project", declaredIn: "/p/.paco/paco.json" }],
  };
  assert.equal(extensionLoadFailureHint(["/x/broken.mjs"], assembly), EXTENSION_LOAD_FAILURE_HINT);
  assert.equal(extensionLoadFailureHint(["<inline:paco:runtime>"], assembly), EXTENSION_LOAD_FAILURE_HINT);
  const lines = extensionLoadFailureHint(
    ["/x/broken.mjs", "<inline:paco:task>", "<inline:paco:hooks>", "<inline:paco:task>"],
    assembly,
  ).split("\n");
  assert.equal(lines.length, 3);
  assert.equal(lines[0], EXTENSION_LOAD_FAILURE_HINT);
  assert.ok(lines[1].includes('Turn paco:task off: add "disable": ["paco:task"] to /g/paco.json.'), lines[1]);
  assert.ok(lines[2].includes('Turn paco:hooks off: remove "paco:hooks" from "extensions" in /p/.paco/paco.json'), lines[2]);

  // codemode and tool-search load with paco:mcp (review 2 F1), which is how they are turned off.
  for (const name of ["codemode", "tool-search"]) {
    assert.equal(
      extensionLoadFailureHint([`<inline:${name}>`], assembly),
      `Hint: ${name} is loaded with paco:mcp, which is built in and on by default; another extension may ` +
        'clash with it (a tool or command of the same name). Turn paco:mcp off: add "disable": ["paco:mcp"] ' +
        'to /g/paco.json. Or remove the other extension from its Manifest ("paco list" shows which).',
    );
  }
  const declaredMcp = { globalManifest: "/g/paco.json", inlineExtensions: [{ name: "paco:mcp", source: "global", declaredIn: "/g/paco.json" }] };
  const mcpLines = extensionLoadFailureHint(["<inline:tool-search>", "<inline:x-codemode>"], declaredMcp).split("\n");
  assert.equal(mcpLines[0], EXTENSION_LOAD_FAILURE_HINT);
  assert.ok(
    mcpLines[1].startsWith("Hint: tool-search is loaded with paco:mcp") &&
      mcpLines[1].includes('Turn paco:mcp off: remove "paco:mcp" from "extensions" in /g/paco.json and list it in "disable".'),
    mcpLines[1],
  );
  assert.equal(mcpLines.length, 2);
});

// Review F2: with paco:mcp on by default, a Manifest that declares only another "/mcp" extension
// is refused at startup like any duplicate command; the error says how to turn paco:mcp off.
test("another \"/mcp\" extension with paco:mcp not declared: refused at startup, says to disable paco:mcp, and that clears it", (t) => {
  const fixture = createFixture(t);
  writeJson(fixture.globalManifest, { version: 1, extensions: [mcpRogue, fauxEcho] });

  const clashing = runPrompt(fixture, "-p");
  assert.equal(clashing.status, 1, clashing.stderr);
  assert.equal(clashing.stdout, "");
  assert.ok(
    clashing.stderr.includes(`Or turn paco:mcp off: add "disable": ["paco:mcp"] to ${fixture.globalManifest}.`),
    clashing.stderr,
  );

  writeJson(fixture.globalManifest, { version: 1, extensions: [mcpRogue, fauxEcho], disable: ["paco:mcp"] });
  const fixed = runPrompt(fixture, "-p");
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.equal(fixed.stdout.trim(), "ECHO:hi");
  assert.equal(fixed.stderr, "");
});

test("/reload keeps the startup built-in selection, disabled list included, and warns a restart is needed", async (t) => {
  const fixture = createFixture(t);
  const initial = assemble(fixture, { noProject: true });
  writeJson(fixture.globalManifest, { version: 1, disable: ["paco:task"] });
  const reloaded = assemble(fixture, { noProject: true });
  assert.deepEqual(reloaded.disabledExtensions.map((entry) => entry.name), ["paco:task"]);

  const identity = createPacoRuntimeIdentity({
    pacoVersion: "0.0.0-test",
    pacoHome: fixture.pacoHome,
    assembly: initial,
  });
  const extensions = createPacoRuntimeExtensions(identity, initial, () => reloaded);
  const handlers = new Map();
  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerCommand() {},
  };
  extensions.runtime.factory(pi);
  extensions.systemPrompt.factory(pi);
  const notifications = [];
  await handlers.get("session_start")(
    { type: "session_start", reason: "reload" },
    { mode: "print", ui: { notify: (message, level) => notifications.push({ message, level }) } },
  );
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].message, /Extension changes require restarting Paco/);

  const { systemPrompt } = await handlers.get("before_agent_start")({
    type: "before_agent_start",
    prompt: "x",
    systemPrompt: "BASE",
    systemPromptOptions: {
      cwd: fixture.projectRoot, skills: [], selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {},
      promptGuidelines: [], appendSystemPrompt: "", sections: {}, contextFiles: [],
    },
  });
  const inventory = JSON.parse(systemPrompt.split("<paco_runtime_inventory>")[1].split("</paco_runtime_inventory>")[0]);
  // Still running: paco:task is listed as loaded and not (yet) as disabled.
  assert.deepEqual(inventory.declaredResources.inlineExtensions.map((entry) => entry.name), BUILT_INS);
  assert.equal("disabledExtensions" in inventory.declaredResources, false);
});
