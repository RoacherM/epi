import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

const packageRoot = new URL("../", import.meta.url);
const cliPath = new URL("../dist/cli.js", import.meta.url);

function createProjectFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "paco-project-"));
  const projectRoot = join(root, "project");
  const nestedCwd = join(projectRoot, "nested");
  const projectPaco = join(projectRoot, ".paco");
  const pacoHome = join(root, "home");
  // Isolated HOME (distinct from pacoHome): a real ~/.agents/skills must not affect these runs
  // (auto-discovery reads it regardless of project trust).
  const realHome = join(root, "realhome");
  mkdirSync(nestedCwd, { recursive: true });
  mkdirSync(projectPaco, { recursive: true });
  mkdirSync(realHome, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { root, projectRoot, nestedCwd, projectPaco, pacoHome, realHome };
}

function runDry(fixture, flags = []) {
  return spawnSync(process.execPath, [cliPath.pathname, ...flags, "--dry-run"], {
    cwd: fixture.nestedCwd,
    encoding: "utf8",
    env: { ...process.env, HOME: fixture.realHome, PACO_HOME: fixture.pacoHome },
  });
}

test("unknown and denied projects are discovered without reading project manifest", (t) => {
  const fixture = createProjectFixture(t);
  writeFileSync(join(fixture.projectPaco, "paco.json"), "not valid json");

  const unknown = runDry(fixture);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(existsSync(fixture.pacoHome), false);
  assert.deepEqual(JSON.parse(unknown.stdout).projectManifest, {
    root: realpathSync(fixture.projectRoot),
    path: join(realpathSync(fixture.projectRoot), ".paco", "paco.json"),
    trusted: false,
    loaded: false,
  });

  const denied = runDry(fixture, ["--no-approve"]);
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).projectDiscovery, "ignored");
});

test("--approve loads project resources and preserves project provenance", (t) => {
  const fixture = createProjectFixture(t);
  const rulePath = join(fixture.projectPaco, "RULES.md");
  writeFileSync(rulePath, "Project-only rule.\n");
  writeFileSync(
    join(fixture.projectPaco, "paco.json"),
    JSON.stringify({ version: 1, rules: ["./RULES.md"] }),
  );

  const result = runDry(fixture, ["--approve"]);
  const output = JSON.parse(result.stdout);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(output.projectDiscovery, "loaded");
  assert.equal(output.projectManifest.trusted, true);
  assert.equal(output.projectManifest.loaded, true);
  assert.deepEqual(output.rules, [
    {
      kind: "rule",
      value: realpathSync(rulePath),
      source: "project",
      declaredIn: join(realpathSync(fixture.projectRoot), ".paco", "paco.json"),
    },
  ]);
});

test("--no-project does not parse even an invalid project manifest", (t) => {
  const fixture = createProjectFixture(t);
  writeFileSync(join(fixture.projectPaco, "paco.json"), "not valid json");

  const result = runDry(fixture, ["--no-project", "--approve"]);
  const output = JSON.parse(result.stdout);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(output.projectDiscovery, "disabled");
  assert.equal(output.projectManifest, null);
});

test("persisted Pi ProjectTrustStore decisions gate project resources", (t) => {
  const fixture = createProjectFixture(t);
  writeFileSync(
    join(fixture.projectPaco, "paco.json"),
    JSON.stringify({ version: 1 }),
  );
  const trustStore = new ProjectTrustStore(join(fixture.pacoHome, "state"));

  trustStore.set(fixture.projectRoot, true);
  const trusted = runDry(fixture);
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.equal(JSON.parse(trusted.stdout).projectDiscovery, "loaded");

  trustStore.set(fixture.projectRoot, false);
  const denied = runDry(fixture);
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).projectDiscovery, "ignored");
});

test("a decision saved for a subfolder (classic Pi /trust saves the cwd) applies from there", (t) => {
  const fixture = createProjectFixture(t);
  writeFileSync(join(fixture.projectPaco, "paco.json"), JSON.stringify({ version: 1 }));
  const trustStore = new ProjectTrustStore(join(fixture.pacoHome, "state"));

  trustStore.set(fixture.nestedCwd, true);
  const trusted = runDry(fixture);
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.equal(JSON.parse(trusted.stdout).projectDiscovery, "loaded");

  // The nearest decision wins, as in Pi's store: a subfolder "no" overrides a root "yes".
  trustStore.set(fixture.projectRoot, true);
  trustStore.set(fixture.nestedCwd, false);
  const denied = runDry(fixture);
  assert.equal(JSON.parse(denied.stdout).projectDiscovery, "ignored");
});

test("global and trusted project resources merge in order and deduplicate canonically", (t) => {
  const fixture = createProjectFixture(t);
  mkdirSync(fixture.pacoHome, { recursive: true });
  const globalRule = join(fixture.root, "global.md");
  const sharedRule = join(fixture.root, "shared.md");
  const projectRule = join(fixture.root, "project.md");
  writeFileSync(globalRule, "global\n");
  writeFileSync(sharedRule, "shared\n");
  writeFileSync(projectRule, "project\n");
  writeFileSync(
    join(fixture.pacoHome, "paco.json"),
    JSON.stringify({ version: 1, rules: [globalRule, sharedRule] }),
  );
  writeFileSync(
    join(fixture.projectPaco, "paco.json"),
    JSON.stringify({ version: 1, rules: [sharedRule, projectRule] }),
  );

  const result = runDry(fixture, ["--approve"]);
  const output = JSON.parse(result.stdout);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    output.rules.map((resource) => [resource.value, resource.source]),
    [
      [realpathSync(globalRule), "global"],
      [realpathSync(sharedRule), "global"],
      [realpathSync(projectRule), "project"],
    ],
  );
});

test("--dry-run never shows the trust prompt, even for an undecided project", (t) => {
  const fixture = createProjectFixture(t);
  writeFileSync(join(fixture.projectPaco, "paco.json"), JSON.stringify({ version: 1 }));

  const result = runDry(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Trust project folder\?/);
  assert.equal(JSON.parse(result.stdout).projectDiscovery, "ignored");
  // --dry-run never even opens the trust store for an unknown project.
  assert.equal(existsSync(join(fixture.pacoHome, "state", "trust.json")), false);
});

test("-p (non-interactive, non-TTY) never shows the trust prompt and ignores the project", (t) => {
  const fixture = createProjectFixture(t);
  writeFileSync(join(fixture.projectPaco, "paco.json"), JSON.stringify({ version: 1 }));
  mkdirSync(fixture.pacoHome, { recursive: true });
  const driver = new URL("./fixtures/faux-two-models.mjs", import.meta.url).pathname;
  writeFileSync(
    join(fixture.pacoHome, "paco.json"),
    JSON.stringify({ version: 1, extensions: [driver] }),
  );

  const result = spawnSync(process.execPath, [cliPath.pathname, "-p", "hi"], {
    cwd: fixture.nestedCwd,
    env: { PATH: process.env.PATH, HOME: fixture.pacoHome, PACO_HOME: fixture.pacoHome, PACO_OFFLINE: "1" },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.match(result.stdout, /PICKED=model-a/, `${result.stdout}${result.stderr}`);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Trust project folder\?/);
  assert.equal(existsSync(join(fixture.pacoHome, "state", "trust.json")), false);
});

test("conflicting project trust overrides fail before Pi", () => {
  const result = spawnSync(
    process.execPath,
    [cliPath.pathname, "--approve", "--no-approve", "--dry-run"],
    { cwd: packageRoot, encoding: "utf8" },
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /cannot be used together/);
});

test("symlinked HOME does not mistake the global Manifest for an untrusted project (F03)", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paco-symlink-home-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const realHome = join(root, "real", "home");
  const codeDir = join(realHome, "code");
  const homeLink = join(root, "homelink");
  mkdirSync(join(realHome, ".paco"), { recursive: true });
  mkdirSync(codeDir, { recursive: true });
  writeFileSync(join(realHome, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  symlinkSync(realHome, homeLink);

  const result = spawnSync(process.execPath, [cliPath.pathname, "--dry-run"], {
    cwd: join(homeLink, "code"),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: homeLink, PACO_OFFLINE: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.projectDiscovery, "none");
  assert.equal(output.projectManifest, null);
});

test("trusting project A does not automatically trust a nested project B, while trusting a plain parent folder still inherits (F22)", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paco-nested-trust-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const workspace = join(root, "workspace");
  const projectA = join(workspace, "A");
  const projectB = join(projectA, "vendor", "B");
  const pacoHome = join(root, "paco-home");
  const realHome = join(root, "real-home");
  mkdirSync(join(projectA, ".paco"), { recursive: true });
  mkdirSync(join(projectB, ".paco"), { recursive: true });
  mkdirSync(realHome, { recursive: true });
  writeFileSync(join(projectA, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  writeFileSync(join(projectB, ".paco", "paco.json"), JSON.stringify({ version: 1 }));

  const trustStore = new ProjectTrustStore(join(pacoHome, "state"));
  trustStore.set(projectA, true);

  const inB = spawnSync(process.execPath, [cliPath.pathname, "--dry-run"], {
    cwd: projectB,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: realHome, PACO_HOME: pacoHome, PACO_OFFLINE: "1" },
  });
  assert.equal(inB.status, 0, inB.stderr);
  assert.equal(JSON.parse(inB.stdout).projectDiscovery, "ignored", "trust on project A must not load nested project B");

  // Trusting a plain parent folder (no .paco/paco.json of its own) still trusts projects beneath it.
  const trustStore2 = new ProjectTrustStore(join(pacoHome, "state2"));
  trustStore2.set(workspace, true);
  const pacoHome2 = join(root, "paco-home-2");
  new ProjectTrustStore(join(pacoHome2, "state")).set(workspace, true);
  const inA = spawnSync(process.execPath, [cliPath.pathname, "--dry-run"], {
    cwd: projectA,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: realHome, PACO_HOME: pacoHome2, PACO_OFFLINE: "1" },
  });
  assert.equal(inA.status, 0, inA.stderr);
  assert.equal(JSON.parse(inA.stdout).projectDiscovery, "loaded", "plain parent folder trust must still apply");
});
