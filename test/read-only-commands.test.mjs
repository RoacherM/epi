// Commands that only print, or that stop on a usage error, must leave a fresh HOME untouched: no
// ~/.paco/state with empty auth.json/models-store.json, no Manifest nobody asked for.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function runInFreshHome(t, args) {
  const home = mkdtempSync(join(tmpdir(), "paco-read-only-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const run = spawnSync(process.execPath, [cli, ...args], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, PACO_OFFLINE: "1", TERM: "dumb" },
    encoding: "utf8",
    input: "",
  });
  return { run, written: readdirSync(home, { recursive: true }).sort() };
}

test("paco --help writes nothing to a fresh HOME", (t) => {
  const { run, written } = runInFreshHome(t, ["--help"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Usage|usage/);
  assert.deepEqual(written, []);
});

test("paco config without $VISUAL or $EDITOR fails without creating the Manifest", (t) => {
  const { run, written } = runInFreshHome(t, ["config"]);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Set \$VISUAL or \$EDITOR/);
  assert.deepEqual(written, []);
});
