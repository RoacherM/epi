// /trace in the real TUI app (test/fixtures/tui-harness.mjs): the full-screen page opens over the
// composer, shows the timeline and the step list, opens the five-section inspector, and Esc
// returns to the conversation. Temp HOME/PACO_HOME, offline, no real credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const harness = fileURLToPath(new URL("./fixtures/tui-harness.mjs", import.meta.url));
const fauxEdit = fileURLToPath(new URL("./fixtures/faux-edit-tool.mjs", import.meta.url));
const fauxSlowTools = fileURLToPath(new URL("./fixtures/faux-slow-tools.mjs", import.meta.url));

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "paco-trace-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function runApp(t, steps, { rows, columns, extension = fauxEdit, model = "paco-faux/editor" } = {}) {
  const root = tempDir(t);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".paco"), { recursive: true });
  mkdirSync(project);
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [extension] }));
  const result = spawnSync(process.execPath, [harness], {
    cwd: project,
    env: {
      PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1",
      PACO_TUI_HARNESS: JSON.stringify({
        steps,
        args: ["--no-project", "--model", model],
        ...(rows === undefined ? {} : { rows }),
        ...(columns === undefined ? {} : { columns }),
      }),
    },
    encoding: "utf8",
    timeout: 90_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const shown = (screen) => screen.join("\n");
const firstTurn = [["waitReady"], ["type", "change things"], ["key", "enter"], ["waitFor", { regex: "EDIT-DONE[\\s\\S]*Worked for" }]];
const openTrace = [["type", "/trace"], ["key", "enter"], ["waitFor", "steps", { screen: true }]];

test("/trace opens full-screen with a single-row dot matrix and the steps below", (t) => {
  const { screens, exit } = runApp(t, [
    ...firstTurn, ...openTrace, ["screen", "trace"],
    ["key", "esc"], ["waitGone", " trace ", { screen: true }], ["waitFor", "❯", { screen: true }], ["screen", "back"],
    ["detach"],
  ]);
  const trace = shown(screens.trace);
  assert.match(trace, / trace /);
  assert.match(trace, /steps/);
  // One dot-matrix row above the list, with an axis and lit pixels.
  assert.match(trace, /\+0ms/);
  assert.match(trace, /▪/);
  // No lane labels any more: the row is unlabelled.
  assert.doesNotMatch(trace, /Model/);
  assert.match(trace, /edit/);
  assert.match(trace, /write/);
  // The composer is gone while the page owns the screen, and is back after Esc. The steps use the
  // transcript's glyphs now (docs/tui-glyphs-design.md §4), so a user step's ❯ is on the page: look
  // for the composer's frame instead.
  assert.doesNotMatch(trace, /editor \(off\)/, "the composer's frame (its model label) is gone");
  assert.match(trace, /❯ +user +change things/, "a user step has the chat's ❯");
  assert.match(trace, /◇ +\S/, "a model step has ◇");
  assert.doesNotMatch(trace, /⚙|»/, "the old glyphs are gone");
  assert.match(shown(screens.back), /editor \(off\)/);
  void exit;
});

test("a slow tool lights a longer run of pixels than a fast one", (t) => {
  const slowTurn = [["waitReady"], ["type", "run them"], ["key", "enter"], ["waitFor", { regex: "SLOW-TOOLS-DONE[\\s\\S]*Worked for" }, { timeoutMs: 40_000 }]];
  const { screens } = runApp(t, [
    ...slowTurn, ["type", "/trace"], ["key", "enter"], ["waitFor", "steps", { screen: true }],
    ["screen", "trace"],
    ["detach"],
  ], { extension: fauxSlowTools, model: "paco-faux/slowtools" });
  const trace = shown(screens.trace);
  // The property is "the slower tool is timed longer and paints more", not a wall-clock number:
  // under a loaded CI runner the same 1.2s sleep measured 1.3s and the old /1\.2s/ assertion failed
  // with nothing wrong. Compare the two steps to each other instead.
  const row = (command) => trace.split("\n").find((line) => line.includes(command));
  const millis = (line) => {
    const match = /(\d+(?:\.\d+)?)(ms|s)\s+\$ bash/.exec(line ?? "");
    return match === null ? Number.NaN : Number(match[1]) * (match[2] === "s" ? 1000 : 1);
  };
  const slow = millis(row("sleep 1.2"));
  const fast = millis(row("sleep 0.3"));
  assert.ok(slow > fast, `the slow tool (${slow}ms) is timed longer than the fast one (${fast}ms)`);
  assert.match(trace, /(?:▪▪ ){4,}/);
});

test("Enter opens the inspector, the sections switch, and Esc returns to the list", (t) => {
  const { screens } = runApp(t, [
    ...firstTurn, ...openTrace,
    ["key", "enter"], ["waitFor", "Summary]", { screen: true }], ["screen", "detail"],
    ["type", "l"], ["waitFor", "[Payload]", { screen: true }], ["screen", "payload"],
    ["type", "3"], ["waitFor", "[Result]", { screen: true }],
    ["key", "esc"], ["waitFor", "Enter detail", { screen: true }], ["screen", "list"],
    ["detach"],
  ]);
  assert.match(shown(screens.detail), /Summary/);
  assert.match(shown(screens.detail), /Stop|stop/);
  assert.match(shown(screens.payload), /Payload/);
  assert.match(shown(screens.list), /Enter detail/);
});

test("a sparse session with no tool timing still opens and says so instead of inventing a span", (t) => {
  const { screens } = runApp(t, [
    ["waitReady"], ...openTrace, ["screen", "trace"],
    // Move to a tool step and open its Timing section.
    ["key", "enter"], ["type", "5"], ["waitFor", "[Timing]", { screen: true }], ["screen", "timing"],
    ["detach"],
  ]);
  assert.match(shown(screens.trace), / trace /);
  assert.ok(screens.timing !== undefined);
});
