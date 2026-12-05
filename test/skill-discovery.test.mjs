// Skill auto-discovery (docs/decisions.md S1): beyond the Manifest, Paco loads skills from exactly
// three fixed directories -- global ~/.agents/skills, Paco's own <PACO_HOME>/skills, and a trusted
// project's .paco/skills -- and never from a project's .agents/skills
// (test/ambient-isolation.test.mjs and test/tui-services.test.mjs already cover those as forbidden;
// removing the one now-legitimate ~/.agents/skills plant from that shared fixture is this change's
// only edit there). Every run here uses a temp HOME/PACO_HOME -- never the real user's home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { plantSkill } from "./fixtures/ambient-plant.mjs";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const harness = fileURLToPath(new URL("./fixtures/tui-harness.mjs", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "paco-skill-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const project = join(root, "project");
  const pacoHome = join(home, ".paco");
  mkdirSync(pacoHome, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { root, home, project, pacoHome };
}

function writeGlobalManifest(f, manifest = { version: 1 }) {
  writeFileSync(join(f.pacoHome, "paco.json"), JSON.stringify(manifest));
}

/** Runs the real TUI against a temp HOME/PACO_HOME and opens the `/skill:` completion dropdown --
 * one of the model-visible signals the task names (alongside the system prompt's skill list) for
 * proving a skill is actually loaded, not just present on disk. `args` is threaded to
 * `preparePacoRun` (e.g. `["--approve"]` to trust the fixture's project for this run). */
function skillDropdown(f, args) {
  const result = spawnSync(process.execPath, [harness], {
    cwd: f.project,
    env: {
      PATH: process.env.PATH,
      HOME: f.home,
      PACO_HOME: f.pacoHome,
      PACO_OFFLINE: "1",
      PACO_TUI_HARNESS: JSON.stringify({
        args,
        steps: [
          ["waitReady"],
          ["type", "/skill:"], ["wait", 300], ["mark", "dropdown"],
          ["detach"], // Ctrl+D would not quit: the editor holds "/skill:"
        ],
      }),
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).marks.dropdown;
}

function dryRun(f, args) {
  const result = spawnSync(process.execPath, [cliPath, ...args, "--dry-run"], {
    cwd: f.project,
    env: { PATH: process.env.PATH, HOME: f.home, PACO_HOME: f.pacoHome, PACO_OFFLINE: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("auto-discovers skills from ~/.agents/skills, Paco's own skills dir, and a trusted project's .paco/skills", (t) => {
  const f = fixture(t);
  plantSkill(join(f.home, ".agents", "skills"), "discovered-agents-skill");
  plantSkill(join(f.pacoHome, "skills"), "discovered-paco-skill");
  mkdirSync(join(f.project, ".paco"), { recursive: true });
  plantSkill(join(f.project, ".paco", "skills"), "discovered-project-skill");
  writeFileSync(join(f.project, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  writeGlobalManifest(f);

  const dropdown = skillDropdown(f, ["--approve"]);
  for (const name of ["discovered-agents-skill", "discovered-paco-skill", "discovered-project-skill"]) {
    assert.match(dropdown, new RegExp(name), `${name} not offered by /skill: completion`);
  }
});

test("a project's .paco/skills is ignored without a .paco/paco.json (not a Paco project at all)", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  // .paco/skills exists, but there is no .paco/paco.json anywhere above cwd -- findNearestProjectManifest
  // never finds this project, so no trust decision is ever made and its skills stay unread, "--approve"
  // notwithstanding.
  plantSkill(join(f.project, ".paco", "skills"), "no-manifest-project-skill");

  const dropdown = skillDropdown(f, ["--approve"]);
  assert.doesNotMatch(dropdown, /no-manifest-project-skill/);
});

test("a project's .paco/skills is ignored when the project is not trusted", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  mkdirSync(join(f.project, ".paco"), { recursive: true });
  writeFileSync(join(f.project, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  plantSkill(join(f.project, ".paco", "skills"), "untrusted-project-skill");

  // No --approve, no trust.json: docs/development.md §8.2 rule 1 -- undecided projects are not trusted.
  const dropdown = skillDropdown(f, []);
  assert.doesNotMatch(dropdown, /untrusted-project-skill/);
});

test("a declared skill root dedupes with the matching auto-discovered Paco skills root (declared wins)", (t) => {
  const f = fixture(t);
  plantSkill(join(f.pacoHome, "skills"), "declared-and-discovered-skill");
  writeGlobalManifest(f, { version: 1, skills: ["./skills"] });

  const output = dryRun(f, ["--no-project"]);
  assert.equal(output.skills.length, 1, JSON.stringify(output.skills));
  assert.equal(output.skills[0].discovered, undefined, "a declared root must not be tagged as discovered");
  assert.equal(output.skills[0].source, "global");
  assert.equal(output.skills[0].value, realpathSync(join(f.pacoHome, "skills")));
});

test("--dry-run reports provenance for each auto-discovered skill root", (t) => {
  const f = fixture(t);
  plantSkill(join(f.home, ".agents", "skills"), "agents-provenance-skill");
  plantSkill(join(f.pacoHome, "skills"), "paco-provenance-skill");
  writeGlobalManifest(f);

  const output = dryRun(f, ["--no-project"]);
  const byProvenance = Object.fromEntries(output.skills.map((skill) => [skill.discovered, skill.value]));
  assert.equal(byProvenance.agents, realpathSync(join(f.home, ".agents", "skills")));
  assert.equal(byProvenance.paco, realpathSync(join(f.pacoHome, "skills")));
});

test("paco list reports discovered skill roots with provenance", (t) => {
  const f = fixture(t);
  plantSkill(join(f.home, ".agents", "skills"), "list-agents-skill");
  writeGlobalManifest(f);

  const result = spawnSync(process.execPath, [cliPath, "list"], {
    cwd: f.project,
    env: { PATH: process.env.PATH, HOME: f.home, PACO_HOME: f.pacoHome, PACO_OFFLINE: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Discovered skill roots:/);
  const escapedPath = realpathSync(join(f.home, ".agents", "skills")).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(result.stdout, new RegExp(`${escapedPath} \\(discovered: agents\\)`));
});

test("paco list reports no discovered skill roots when none exist", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);

  const result = spawnSync(process.execPath, [cliPath, "list"], {
    cwd: f.project,
    env: { PATH: process.env.PATH, HOME: f.home, PACO_HOME: f.pacoHome, PACO_OFFLINE: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Discovered skill roots:\n {2}\(none\)/);
});

test("/reload picks up a skill created after startup", (t) => {
  const root = mkdtempSync(join(tmpdir(), "paco-skill-reload-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const pacoHome = join(home, ".paco");
  mkdirSync(pacoHome, { recursive: true });
  writeFileSync(join(pacoHome, "paco.json"), JSON.stringify({ version: 1 }));
  const skillsDir = join(pacoHome, "skills");

  const result = spawnSync(process.execPath, [harness], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PACO_HOME: pacoHome,
      PACO_OFFLINE: "1",
      PACO_TUI_HARNESS: JSON.stringify({
        steps: [
          ["waitReady"],
          ["type", "/skill:"], ["wait", 300], ["mark", "dropdownBefore"],
          ["type", "\x7f\x7f\x7f\x7f\x7f\x7f\x7f"],
          ["plantSkill", { skillsDir, name: "reload-discovered-skill" }],
          ["type", "/reload"], ["key", "enter"], ["waitFor", "Reloaded keybindings, extensions, skills, prompts, themes, and context files."], ["mark", "reloaded"],
          ["type", "/skill:"], ["waitFor", "reload-discovered-skill"], ["mark", "dropdownAfter"],
          ["detach"],
        ],
      }),
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const { marks } = JSON.parse(result.stdout);
  assert.doesNotMatch(marks.dropdownBefore, /reload-discovered-skill/);
  assert.match(marks.reloaded.slice(marks.dropdownBefore.length), /Reloaded keybindings, extensions, skills, prompts, themes, and context files\./);
  assert.match(marks.dropdownAfter.slice(marks.reloaded.length), /reload-discovered-skill/);
});

// Paco never auto-discovers skills inside its own state directory, even through a symlink one of
// the three fixed discovery roots happens to be or contain. <PACO_HOME>/state holds auth, sessions,
// the model catalog and settings, not skills; `sessions` below just stands for any folder inside it.
test("a trusted project's .paco/skills symlinked to a folder inside the state dir is rejected, not silently skipped", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  mkdirSync(join(f.project, ".paco"), { recursive: true });
  writeFileSync(join(f.project, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  const stateFolder = join(f.pacoHome, "state", "sessions");
  mkdirSync(stateFolder, { recursive: true });
  symlinkSync(stateFolder, join(f.project, ".paco", "skills"));

  const stderr = rejectedDryRun(f, ["--approve"]);
  assert.match(stderr, /inside Paco's state directory/);
  assert.match(stderr, /\.paco[\\/]skills/);
});

test("Paco's own <PACO_HOME>/skills symlinked to a folder inside the state dir is rejected", (t) => {
  const f = fixture(t);
  const stateFolder = join(f.pacoHome, "state", "sessions");
  mkdirSync(stateFolder, { recursive: true });
  symlinkSync(stateFolder, join(f.pacoHome, "skills"));
  writeGlobalManifest(f);

  const stderr = rejectedDryRun(f, ["--no-project"]);
  assert.match(stderr, /inside Paco's state directory/);
});

// Paco keeps no compatibility with other harnesses' directories: a fixed root that happens to point
// into a folder named `.pi` is an ordinary skill root, not a special case.
test("~/.agents/skills symlinked into a .pi folder loads like any other skill root", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  const elsewhere = join(f.home, ".pi", "agent", "skills");
  plantSkill(elsewhere, "skill-behind-a-dot-pi-folder");
  mkdirSync(join(f.home, ".agents"), { recursive: true });
  symlinkSync(elsewhere, join(f.home, ".agents", "skills"));

  const output = dryRun(f, ["--no-project"]);
  assert.deepEqual(output.skills.map((skill) => [skill.discovered, skill.value]), [["agents", realpathSync(elsewhere)]]);
});

// A root that CONTAINS the state dir is as bad as one inside it: the skill loader recurses into
// subdirectories, so `.paco/skills -> <pacoHome>` would reach anything inside <pacoHome>/state.
function rejectedDryRun(f, args) {
  const result = spawnSync(process.execPath, [cliPath, ...args, "--dry-run"], {
    cwd: f.project,
    env: { PATH: process.env.PATH, HOME: f.home, PACO_HOME: f.pacoHome, PACO_OFFLINE: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 2, `expected a config-error exit, got:\n${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, "");
  return result.stderr;
}

test("a trusted project's .paco/skills symlinked to <PACO_HOME> (an ancestor of the state dir) is rejected", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  mkdirSync(join(f.project, ".paco"), { recursive: true });
  writeFileSync(join(f.project, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  plantSkill(join(f.pacoHome, "state", "sessions"), "stray-skill-in-state");
  symlinkSync(f.pacoHome, join(f.project, ".paco", "skills"));

  const stderr = rejectedDryRun(f, ["--approve"]);
  assert.match(stderr, /\.paco[\\/]skills: resolves to /);
  assert.match(stderr, /which contains Paco's state directory at .*[\\/]\.paco[\\/]state/);
});

test("~/.agents/skills symlinked to HOME (an ancestor of <PACO_HOME>/state) is rejected", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  // No <PACO_HOME>/state on disk: the check is path-based, not existence-based.
  mkdirSync(join(f.home, ".agents"), { recursive: true });
  symlinkSync(f.home, join(f.home, ".agents", "skills"));

  const stderr = rejectedDryRun(f, ["--no-project"]);
  assert.match(stderr, /\.agents[\\/]skills: resolves to /);
  assert.match(stderr, /which contains Paco's state directory at .*[\\/]\.paco[\\/]state\b/);
});

test("Paco's own <PACO_HOME>/skills symlinked to HOME is rejected", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  mkdirSync(join(f.pacoHome, "state"), { recursive: true });
  symlinkSync(f.home, join(f.pacoHome, "skills"));

  const stderr = rejectedDryRun(f, ["--no-project"]);
  assert.match(stderr, /which contains Paco's state directory at /);
});

// On a case-insensitive filesystem (macOS default) `~/.PACO/STATE` IS `~/.paco/state`; the guard
// must compare on-disk names, not the case a symlink happened to spell. Skipped where the temp
// filesystem is case-sensitive (Linux CI), since there the variants are different directories.
function caseInsensitiveFs(dir) {
  writeFileSync(join(dir, "case-probe"), "");
  return existsSync(join(dir, "CASE-PROBE"));
}

for (const [name, target] of [
  ["project .paco/skills -> ~/.Paco/STATE/sessions", (f) => join(f.home, ".Paco", "STATE", "sessions")],
  ["project .paco/skills -> ~/.Paco", (f) => join(f.home, ".Paco")],
]) {
  test(`a case-variant symlink into the state dir is rejected on a case-insensitive filesystem: ${name}`, (t) => {
    const f = fixture(t);
    if (!caseInsensitiveFs(f.root)) {
      t.skip("temp filesystem is case-sensitive");
      return;
    }
    writeGlobalManifest(f);
    plantSkill(join(f.pacoHome, "state", "sessions"), "stray-skill-in-state");
    mkdirSync(join(f.project, ".paco"), { recursive: true });
    writeFileSync(join(f.project, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
    symlinkSync(target(f), join(f.project, ".paco", "skills"));

    const stderr = rejectedDryRun(f, ["--approve"]);
    assert.match(stderr, /Paco's state directory/);
  });
}

test("~/.agents/skills symlinked to the filesystem root is rejected", (t) => {
  const f = fixture(t);
  writeGlobalManifest(f);
  mkdirSync(join(f.home, ".agents"), { recursive: true });
  symlinkSync("/", join(f.home, ".agents", "skills"));

  const stderr = rejectedDryRun(f, ["--no-project"]);
  assert.match(stderr, /resolves to \/, which contains Paco's state directory/);
});
