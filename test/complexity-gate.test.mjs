// scripts/dev/complexity-gate.mjs with a stand-in eslint (ESLINT_BIN): baseline-relative gating
// must pass when violation counts stay flat or shrink, fail when a file gains a violation, and
// exit 2 when eslint fails to produce JSON.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const gate = fileURLToPath(new URL("../scripts/dev/complexity-gate.mjs", import.meta.url));

function fixture(t, eslintScript) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paco-complexity-gate-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bin = join(root, "fake-eslint");
  writeFileSync(bin, `#!/bin/sh\n${eslintScript}\n`);
  chmodSync(bin, 0o755);
  for (const dir of ["head/src", "base/src"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "head/src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "base/src/a.ts"), "export const a = 1;\n");
  return () => spawnSync(process.execPath, [gate, "--base-dir", join(root, "base"), "src/a.ts"], {
    cwd: join(root, "head"),
    env: { ...process.env, ESLINT_BIN: bin },
    encoding: "utf8",
  });
}

test("complexity-gate exits 2 when eslint fails without JSON", (t) => {
  const run = fixture(t, 'echo "boom" >&2\nexit 2')();
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /did not run/);
});

test("complexity-gate passes when an existing file keeps the same violation count", (t) => {
  const run = fixture(
    t,
    'printf \'[{"filePath":"%s/src/a.ts","messages":[{"ruleId":"complexity","severity":2,"line":1,"column":1,"message":"too complex"}]}]\\n\' "$PWD"\nexit 1',
  )();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /no new violations/);
});

test("complexity-gate fails with exit 1 when a touched file adds a new violation", (t) => {
  const run = fixture(
    t,
    'case "$PWD" in\n' +
    '  */base) printf \'[{"filePath":"%s/src/a.ts","messages":[{"ruleId":"complexity","severity":2,"line":1,"column":1,"message":"old"}]}]\\n\' "$PWD"; exit 1;;\n' +
    '  *) printf \'[{"filePath":"%s/src/a.ts","messages":[{"ruleId":"complexity","severity":2,"line":1,"column":1,"message":"old"},{"ruleId":"complexity","severity":2,"line":10,"column":1,"message":"new"}]}]\\n\' "$PWD"; exit 1;;\n' +
    'esac',
  )();
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /1 new complexity \(1 -> 2\)/);
  assert.match(run.stderr, /src\/a\.ts:10:1 new/);
});
