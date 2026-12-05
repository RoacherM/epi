// scripts/dev/ub-gate.mjs with a stand-in `ub` (UB_BIN): a runner that cannot produce its report
// must stop the gate as "did not run" (exit 2), never pass and never crash on its own parsing.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const gate = fileURLToPath(new URL("../scripts/dev/ub-gate.mjs", import.meta.url));

function fixture(t, ubScript) {
  const root = mkdtempSync(join(tmpdir(), "paco-ub-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const ub = join(root, "ub");
  writeFileSync(ub, `#!/bin/sh\n${ubScript}\n`);
  chmodSync(ub, 0o755);
  for (const dir of ["head/src", "base/src"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "head/src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "base/src/a.ts"), "export const a = 1;\n");
  const run = () => spawnSync(process.execPath, [gate, "--base-dir", join(root, "base"), "src/a.ts"], {
    cwd: join(root, "head"),
    env: { ...process.env, UB_BIN: ub },
    encoding: "utf8",
  });
  return run;
}

test("ub-gate stops as 'did not run' when ub exits without a JSON report", (t) => {
  const run = fixture(t, 'echo "Traceback (most recent call last): DownloadError: timeout" >&2\nexit 1')();
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /did not run/);
  assert.match(run.stderr, /DownloadError: timeout/);
  assert.doesNotMatch(run.stderr, /SyntaxError/);
});

test("ub-gate shows the reason ub gives on stdout when it exits as an error", (t) => {
  const run = fixture(t, `echo '{"ok": false, "error": "not a git repository"}'\nexit 2`)();
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /not a git repository/);
  assert.doesNotMatch(run.stderr, /Install the ub-mode skill/);
});

test("ub-gate passes when ub reports the same findings as the base", (t) => {
  const run = fixture(t, `echo '{"errors": 0, "findings": []}'\nexit 0`)();
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr + run.stdout, /no new findings/);
});
