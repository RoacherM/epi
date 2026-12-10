// Issue #18 / decision NM5: no SDK identity (its "running inside pi" preamble, its PI_* guideline,
// its docs section) may appear anywhere the system prompt shows up -- the provider request, the
// `--mode json` events, the saved session -- including when a Manifest extension wraps the prompt.
// Real `paco -p` runs against a faux model; temp HOME/PACO_HOME only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { getDocsPath } from "@earendil-works/pi-coding-agent";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const captureExtension = fileURLToPath(new URL("./fixtures/prompt-capture-extension.mjs", import.meta.url));
const mcpServer = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
const SDK_IDENTITY = /running inside pi|PI_\*|pi-coding-agent|Pi documentation|<docs>/;

function filesUnder(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

function run(t, env = {}, { mcp = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paco-prompt-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, "home");
  const pacoHome = join(home, ".paco");
  const project = join(root, "project");
  mkdirSync(pacoHome, { recursive: true });
  mkdirSync(project);
  writeFileSync(join(pacoHome, "paco.json"), JSON.stringify({ version: 1, extensions: [captureExtension] }));
  if (mcp) writeFileSync(join(pacoHome, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [mcpServer] } } }));
  const capture = join(root, "capture.txt");
  const result = spawnSync(process.execPath, [cliPath, "--no-project", "--model", "paco-faux/capture", "--mode", "json", "-p", "hi"], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: pacoHome, PACO_OFFLINE: "1", PACO_PROMPT_CAPTURE_OUT: capture, ...env },
    input: "",
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const sessions = filesUnder(join(pacoHome, "state", "sessions")).filter((path) => path.endsWith(".jsonl"));
  assert.equal(sessions.length, 1, sessions.join("\n"));
  const captured = JSON.parse(readFileSync(capture, "utf8"));
  return { provider: captured.system, tools: captured.tools, toolText: captured.toolText, events: result.stdout, session: readFileSync(sessions[0], "utf8") };
}

test("the provider, the json events and the saved session carry Paco's prompt, never the SDK's", (t) => {
  const { provider, events, session } = run(t);
  assert.match(provider, /^You are Paco, a terminal coding agent\.[^\n]*\n\n<tools>\n[\s\S]*<\/tools>\n\n<rules>\n/);
  assert.match(provider, /# Paco Runtime Contract/);
  assert.doesNotMatch(provider, SDK_IDENTITY);
  // The transcript holds the SDK's structured rendering of Paco's base prompt.
  assert.match(events, /You are Paco, a terminal coding agent\./);
  assert.doesNotMatch(events, SDK_IDENTITY);
  assert.match(session, /You are Paco, a terminal coding agent\./);
  assert.doesNotMatch(session, SDK_IDENTITY);
});

test("an extension that wraps event.systemPrompt wraps Paco's prompt, with its tools and rules kept", (t) => {
  const { provider, events, session } = run(t, { PACO_PROMPT_WRAP: "1" });
  assert.match(provider, /^You are Paco, a terminal coding agent\.[^\n]*\n\n<tools>\n[\s\S]*<\/tools>\n\n<rules>\n/);
  assert.match(provider, /WRAPPED_BY_EXTENSION\n\n# Paco Runtime Contract/);
  assert.equal(provider.match(/<tools>/g).length, 1);
  assert.doesNotMatch(provider, SDK_IDENTITY);
  assert.doesNotMatch(events, SDK_IDENTITY);
  assert.doesNotMatch(session, SDK_IDENTITY);
});

// The codemode tool only exists once an MCP server is configured; its description used to send the
// model to the SDK's docs under node_modules (src/extensions/codemode.ts).
test("with an MCP server, no tool description points the model at the SDK or its docs", (t) => {
  const { tools, toolText, events, session } = run(t, {}, { mcp: true });
  assert.ok(tools.includes("codemode"), tools.join(","));
  assert.match(toolText, /When a script does not work as described: [^"]*docs\/model\/codemode\.md\./);
  assert.equal(toolText.includes(getDocsPath()), false);
  assert.doesNotMatch(toolText, SDK_IDENTITY);
  assert.doesNotMatch(toolText, /\bpi\b|\bPi\b/);
  assert.equal(events.includes(getDocsPath()), false);
  assert.equal(session.includes(getDocsPath()), false);
});
