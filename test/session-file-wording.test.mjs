// Issue #18: session-file errors and exports name Paco, not the SDK (its APP_NAME is "pi"):
// `--session` / `--export` with a file that is not a session, and `--export`'s default file name.
// Temp HOME/PACO_HOME and cwd only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { pathToFileURL } from "node:url";

import { defaultExportPath, rewritePiDiagnostics, rewritePiText } from "../dist/pi-output.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const echoExtension = fileURLToPath(new URL("./fixtures/faux-echo.mjs", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "paco-session-wording-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(join(home, ".paco"), { recursive: true });
  writeFileSync(join(home, ".paco", "paco.json"), JSON.stringify({ version: 1, extensions: [echoExtension] }));
  mkdirSync(cwd);
  writeFileSync(join(cwd, "bad.jsonl"), "not json\n");
  writeFileSync(join(cwd, "s.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: new Date(0).toISOString(), cwd })}\n`);
  const paco = (...args) => spawnSync(process.execPath, [cliPath, "--no-project", ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: join(home, ".paco"), PACO_OFFLINE: "1" },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  return { cwd, paco };
}

test("diagnostics name Paco in the SDK's not-a-session error; stdout text is left alone", () => {
  const sdk = "Session file is not a valid pi session: /x/bad.jsonl";
  assert.equal(rewritePiDiagnostics(sdk), "Session file is not a valid Paco session: /x/bad.jsonl");
  assert.equal(rewritePiDiagnostics(JSON.stringify({ error: sdk })), JSON.stringify({ error: "Session file is not a valid Paco session: /x/bad.jsonl" }));
  assert.equal(rewritePiText(sdk), sdk);
});

test("the default export name follows the file the SDK opens, file:// URLs included", () => {
  assert.equal(defaultExportPath("/s/2026-01-01_abc.jsonl"), "paco-session-2026-01-01_abc.html");
  assert.equal(defaultExportPath(pathToFileURL("/s/a b.jsonl").href), "paco-session-a b.html");
  assert.equal(defaultExportPath("/s/a%20b.jsonl"), "paco-session-a%20b.html");
});

test("a prompt quoting the SDK's session error reaches the model, and comes back, unchanged", (t) => {
  const { paco } = fixture(t);
  const said = "Session file is not a valid pi session: example";
  for (const mode of [[], ["--mode", "json"]]) {
    const result = paco("--model", "paco-faux/echo", ...mode, "-p", said);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`ECHO:${said}`), result.stdout);
    assert.doesNotMatch(result.stdout, /valid Paco session/);
  }
});

test("--session and --export with a file that is not a session say so in Paco's words", (t) => {
  const { paco } = fixture(t);
  for (const args of [["--session", "bad.jsonl", "-p", "hi"], ["--export", "bad.jsonl"]]) {
    const result = paco(...args);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, /not a valid Paco session/, `${args.join(" ")}\n${result.stderr}`);
    assert.doesNotMatch(result.stderr, /\bpi session\b/, args.join(" "));
  }
});

test("--export without an output path writes paco-session-<name>.html; an explicit path is kept", (t) => {
  const { cwd, paco } = fixture(t);
  const result = paco("--export", "s.jsonl");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Exported to: paco-session-s\.html/);
  assert.equal(existsSync(join(cwd, "paco-session-s.html")), true);
  assert.equal(existsSync(join(cwd, "pi-session-s.html")), false);

  const explicit = paco("--export", "s.jsonl", "out.html");
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(existsSync(join(cwd, "out.html")), true);

  const empty = paco("--export", "s.jsonl", "");
  assert.equal(empty.status, 2, empty.stderr);
  assert.match(empty.stderr, /--export needs a non-empty output path/);
  assert.equal(existsSync(join(cwd, "pi-session-s.html")), false);
});
