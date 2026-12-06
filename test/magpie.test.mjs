import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createModels, InMemoryModelsStore, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import {
  createMagpieProvider,
  createWriteTracker,
  discoverMagpieModels,
  fixGatewayPayload,
  pacoUserAgent,
  parseMagpieModels,
  renameToolIdsAfterSteer,
  resolveMagpieModel,
} from "../dist/providers/magpie.js";
import { pacoWorkerBootstrapUrl } from "../dist/extensions/dispatch-paco-host.js";
import { magpieCatalog, startMagpieServer } from "./fixtures/magpie-server.mjs";

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    // There is no piped input in these tests; use /dev/null rather than a macOS socketpair. A
    // caller that does need a stdin (the task worker, whose stdin is its orphan net and fd 3 is its
    // JSONL event channel) passes `stdio` explicitly.
    const child = spawn(command, args, { ...options, stdio: options.stdio ?? ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let fd3 = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdio[3]?.on("data", (chunk) => { fd3 += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const combinedOut = fd3 ? `${fd3}${stdout}` : stdout;
      if (code === 0) resolve({ stdout: combinedOut, stderr });
      else reject(new Error(`Command failed (${code ?? signal}): ${args.join(" ")}\n${combinedOut}\n${stderr}`));
    });
  });
}
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const worker = fileURLToPath(new URL("../dist/extensions/dispatch/pi-worker.js", import.meta.url));
const signal = () => new AbortController().signal;

/** A minimal task capsule for the worker: the isolated subagent defaults (no rules, skills, MCP,
 * hooks or Manifest extensions), so these tests exercise the provider path only. */
function taskCapsule(fixture, overrides = {}) {
  const { systemPrompt = "", model, tools = [], ...scopeOverrides } = overrides;
  return {
    version: 1,
    role: "task-worker",
    jobId: "job_magpie01",
    task: "hi",
    cwd: fixture.home,
    stateDir: join(fixture.pacoHome, "runtime", "dispatch"),
    agentDir: join(fixture.pacoHome, "state"),
    sdkEntryUrl: import.meta.resolve("@earendil-works/pi-coding-agent"),
    bootstrapModule: pacoWorkerBootstrapUrl(),
    bootstrapOptions: {
      pacoHome: fixture.pacoHome,
      rules: false,
      skills: false,
      mcp: false,
      hooks: false,
      extensions: false,
      projectTrusted: false,
      ...scopeOverrides,
    },
    extensionPaths: [],
    systemPrompt,
    tools,
    ...(model === undefined ? {} : { model }),
    sessionPath: join(fixture.home, `task-${Math.random().toString(36).slice(2)}.jsonl`),
    deadlineAt: Date.now() + 60_000,
    sharedDaemonNames: [],
  };
}

function setup(t, baseUrl) {
  const home = mkdtempSync(join(tmpdir(), "paco-magpie-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const pacoHome = join(home, ".paco");
  mkdirSync(join(pacoHome, "state"), { recursive: true });
  return {
    home, pacoHome,
    env: { PATH: process.env.PATH, HOME: home, PACO_HOME: pacoHome, PACO_SKIP_VERSION_CHECK: "1", PACO_TEST_MAGPIE_URL: baseUrl },
    otherProvider(url) {
      writeFileSync(join(pacoHome, "state", "models.json"), JSON.stringify({ providers: { other: { baseUrl: url + "/v1", api: "openai-completions", apiKey: "other", models: [{ id: "echo" }] } } }));
    },
  };
}

/** A loopback URL nothing listens on, like a machine without Magpie. */
async function closedUrl() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

const catalogRequests = (server) => server.state.requests.filter((request) => request.url.startsWith("/v1/models"));
const printArgs = ["--thinking", "off", "--no-tools", "--no-session", "-p", "hi"];

async function serverFor(t) {
  const server = await startMagpieServer();
  t.after(() => server.close());
  return server;
}

async function cliRun(fixture, args, extraEnv = {}) {
  return run(process.execPath, [cli, "--no-project", ...args], {
    cwd: fixture.home, env: { ...fixture.env, ...extraEnv }, timeout: 25000,
  });
}

function modelsWith(provider, store = new InMemoryModelsStore(), credentials = new InMemoryCredentialStore()) {
  const models = createModels({ modelsStore: store, credentials });
  models.setProvider(provider);
  return models;
}

/** A provider with this catalog loaded from the saved list, the way Pi's startup refresh loads it. */
async function loadedProvider(server, data) {
  const store = new InMemoryModelsStore();
  await store.write("magpie", { models: parseMagpieModels({ data }, server.baseUrl), checkedAt: Date.now(), etag: JSON.stringify([server.baseUrl]) });
  const provider = createMagpieProvider(server.baseUrl);
  const models = modelsWith(provider, store);
  await models.refresh({ allowNetwork: false });
  return { provider, models };
}

const transcript = {
  messages: [
    { role: "system", content: "Be concise.", timestamp: 0 },
    { role: "user", content: "hi", timestamp: 1 },
  ],
};


test("catalog maps metadata, native endpoints and four gateway protocols", () => {
  const baseUrl = "http://localhost:1234";
  const models = parseMagpieModels({ data: magpieCatalog }, baseUrl);
  assert.deepEqual(models.map((model) => model.api), ["anthropic-messages", "openai-responses", "google-generative-ai", "openai-completions"]);
  assert.deepEqual(models.map((model) => model.baseUrl), [baseUrl, baseUrl + "/v1", baseUrl + "/v1beta", baseUrl + "/v1"]);
  const claude = models[0];
  assert.equal(claude.id, "claude/claude-opus-test");
  assert.equal(claude.contextWindow, 1000000);
  assert.equal(claude.maxTokens, 16384);
  assert.deepEqual(claude.input, ["text", "image"]);
  assert.equal(claude.thinkingLevelMap.minimal, "low");
  assert.equal(claude.thinkingLevelMap.medium, null);
  assert.equal(claude.thinkingLevelMap.max, "max");
  assert.equal(claude.compat.forceAdaptiveThinking, true);
  assert.equal(claude.compat.sendSessionAffinityHeaders, true);
  const qwen = parseMagpieModels(
    {
      data: [{
        id: "openrouter/qwen-coder",
        magpie_compat: { thinking_format: "qwen", requires_reasoning_content: true },
      }],
    },
    baseUrl,
  )[0];
  assert.equal(qwen.compat.thinkingFormat, "qwen");
  assert.equal(qwen.compat.requiresReasoningContentOnAssistantMessages, true);
  assert.equal(qwen.compat.sendSessionAffinityHeaders, true);
  const unknownFmt = parseMagpieModels(
    {
      data: [{
        id: "openrouter/future",
        magpie_compat: { thinking_format: "unknown-v9" },
      }],
    },
    baseUrl,
  )[0];
  assert.equal(unknownFmt.compat.thinkingFormat, undefined);
  assert.equal(unknownFmt.compat.sendSessionAffinityHeaders, true);
  assert.deepEqual(claude.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  const native = parseMagpieModels({ data: [{ id: "claude/native", native_endpoints: ["/v1/responses"] }] }, baseUrl);
  assert.equal(native[0].api, "openai-responses");
  const inheritedNames = parseMagpieModels({ data: [{ id: "toString", native_endpoints: ["__proto__"] }] }, baseUrl);
  assert.equal(inheritedNames[0].api, "openai-completions");
  assert.throws(() => parseMagpieModels({ data: [{ id: "x" }, { id: "x" }] }, baseUrl), /duplicate/);
  assert.throws(() => parseMagpieModels({ data: [{ id: "x", context_window: -1 }] }, baseUrl), /invalid/);
  assert.throws(() => parseMagpieModels({ models: [] }, baseUrl), /invalid/);
  assert.deepEqual(parseMagpieModels({ data: [{ id: "image", type: "image" }] }, baseUrl), []);
});

// D90: the catalog's per-token price strings become Pi's per-million cost, and a model gets a
// prompt-cache lifetime only when the provider is known to cache with a five-minute tier.
test("catalog pricing becomes per-million cost, and only cache-capable models get a lifetime", () => {
  const baseUrl = "http://localhost:1234";
  const byId = new Map(parseMagpieModels({ data: magpieCatalog }, baseUrl).map((model) => [model.id, model]));
  // Anthropic Messages (claude id): full pricing, five-minute cache.
  assert.deepEqual(byId.get("claude/claude-opus-test").cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.deepEqual(byId.get("claude/claude-opus-test").promptCache, { short: 300 });
  // Not Anthropic, but the catalog prices cache writes: same five-minute cache.
  assert.deepEqual(byId.get("other/chat").cost, { input: 0.5, output: 0, cacheRead: 0, cacheWrite: 2 });
  assert.deepEqual(byId.get("other/chat").promptCache, { short: 300 });
  // Cache-read pricing alone says nothing about the cache we could keep warm.
  assert.deepEqual(byId.get("codex/gpt-test").cost, { input: 2, output: 10, cacheRead: 0.4, cacheWrite: 0 });
  assert.equal(byId.get("codex/gpt-test").promptCache, undefined);
  // No pricing at all: unknown price, not free, and no lifetime (17 live models look like this).
  assert.deepEqual(byId.get("antigravity/gemini-3-flash").cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(byId.get("antigravity/gemini-3-flash").promptCache, undefined);
  // A claude id is Anthropic Messages even when the catalog has no pricing.
  const bare = parseMagpieModels({ data: [{ id: "claude/legacy" }] }, baseUrl)[0];
  assert.deepEqual(bare.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(bare.promptCache, { short: 300 });
  // Float noise is rounded away (0.0000002 * 1e6 is 0.19999999999999998 in binary floating point).
  const noisy = parseMagpieModels({ data: [{ id: "x", pricing: { prompt: "0.0000002" } }] }, baseUrl)[0];
  assert.equal(noisy.cost.input, 0.2);
  // `long` is never set: Magpie does not advertise a one-hour cache tier.
  for (const model of byId.values()) assert.equal(model.promptCache?.long, undefined);
});

test("invalid catalog pricing rejects the whole catalog", () => {
  const baseUrl = "http://localhost:1234";
  for (const pricing of [
    { prompt: "free" },
    { completion: "-0.1" },
    { input_cache_write: "" },
    { input_cache_read: "1e" },
    { prompt: 0.004 },
  ]) {
    assert.throws(() => parseMagpieModels({ data: [{ id: "x", pricing }] }, baseUrl), /invalid/, JSON.stringify(pricing));
  }
});

// D90: a saved catalog written before this change has zero cost and no lifetime. The store keeps a
// list until the gateway's fresh list differs from it, so the new fields must make it differ.
test("a saved catalog from before pricing is refreshed, not kept forever", async (t) => {
  const server = await serverFor(t);
  const store = new InMemoryModelsStore();
  const legacy = parseMagpieModels({ data: magpieCatalog.map(({ pricing, ...model }) => model) }, server.baseUrl)
    .map(({ promptCache, ...model }) => model);
  assert.deepEqual(legacy[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(legacy[0].promptCache, undefined);
  await store.write("magpie", { models: legacy, checkedAt: 1, etag: JSON.stringify([server.baseUrl]) });
  const models = modelsWith(createMagpieProvider(server.baseUrl), store);
  await models.refresh({ allowNetwork: true });
  const saved = (await store.read("magpie")).models.find((model) => model.id === "claude/claude-opus-test");
  assert.deepEqual(saved.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.deepEqual(saved.promptCache, { short: 300 });
  assert.deepEqual(models.getModels("magpie").find((model) => model.id === "claude/claude-opus-test").cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
});

// The lifetime exists for Pi's CacheWarmer: getPromptCacheTtlMs is what decides whether a model is
// eligible at all, so assert against Pi's own function, not just the field's shape.
test("Pi's cache warmer reads the parsed five-minute lifetime (300000 ms)", async () => {
  const { getPromptCacheTtlMs } = await import("@earendil-works/pi-ai");
  const baseUrl = "http://localhost:1234";
  const byId = new Map(parseMagpieModels({ data: magpieCatalog }, baseUrl).map((model) => [model.id, model]));
  assert.equal(getPromptCacheTtlMs(byId.get("claude/claude-opus-test"), {}), 300000);
  assert.equal(getPromptCacheTtlMs(byId.get("other/chat"), {}), 300000);
  assert.equal(getPromptCacheTtlMs(byId.get("antigravity/gemini-3-flash"), {}), undefined);
  assert.equal(getPromptCacheTtlMs(byId.get("claude/claude-opus-test"), { cacheRetention: "none" }), undefined);
});

test("discovery authenticates, honors pagination, HTTP errors, timeout and cancellation", async (t) => {
  const server = await serverFor(t);
  const discover = (abort = signal(), key) => discoverMagpieModels(server.baseUrl, abort, key, 150);
  const discovered = await discover(signal(), "test-key");
  assert.equal(discovered.length, 4);
  assert.equal(server.state.requests[0].headers["x-api-key"], "test-key");
  assert.equal(server.state.requests[0].headers.authorization, "Bearer test-key");
  await discover();
  assert.equal(server.state.requests[1].headers["x-api-key"], "magpie");
  server.state.catalogBody = JSON.stringify({ data: [{ id: "x" }], has_more: true, last_id: "x" });
  await assert.rejects(discover(), /pagination/);
  assert.ok(server.state.requests.some((request) => request.url === "/v1/models?after_id=x"));
  server.state.catalogStatus = 401;
  server.state.catalogBody = 'secret-token-response';
  await assert.rejects(discover(), (error) => error.message.includes("401") && !error.message.includes("secret"));
  server.state.catalogStatus = 200;
  await assert.rejects(discover(), /invalid catalog JSON/);
  server.state.hang = true;
  await assert.rejects(discover(), { name: "TimeoutError" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(discover(controller.signal), { name: "AbortError" });
});

test("native refresh adds/removes models, persists and restores offline; errors retain the catalog", async (t) => {
  const server = await serverFor(t);
  const store = new InMemoryModelsStore();
  const models = modelsWith(createMagpieProvider(server.baseUrl), store);
  const first = await models.refresh({ allowNetwork: true });
  assert.equal(first.errors.size, 0);
  assert.equal(models.getModels("magpie").length, 4);
  server.state.catalog = [{ id: "other/new" }];
  await models.refresh({ allowNetwork: true });
  assert.deepEqual(models.getModels("magpie").map((model) => model.id), ["other/new"]);
  server.state.catalogStatus = 500;
  const failed = await models.refresh({ allowNetwork: true });
  assert.match(failed.errors.get("magpie").message, /HTTP 500/);
  assert.equal(models.getModels("magpie")[0].id, "other/new");
  const restored = modelsWith(createMagpieProvider(server.baseUrl), store);
  const count = server.state.requests.length;
  await restored.refresh({ allowNetwork: false });
  assert.equal(server.state.requests.length, count);
  assert.equal(restored.getModels("magpie")[0].id, "other/new");
  const changed = modelsWith(createMagpieProvider(server.baseUrl + "/new"), store);
  await changed.refresh({ allowNetwork: false });
  assert.deepEqual(changed.getModels("magpie"), []);
});

test("cache-only refreshes never write; network refreshes write only a changed catalog", async (t) => {
  const server = await serverFor(t);
  const store = new InMemoryModelsStore();
  const writes = [];
  const write = store.write.bind(store);
  store.write = (...args) => { writes.push(args[0]); return write(...args); };
  const refresh = (allowNetwork) => modelsWith(createMagpieProvider(server.baseUrl), store).refresh({ allowNetwork });
  await refresh(false);
  assert.deepEqual(writes, []);
  await refresh(true);
  await refresh(true);
  await refresh(false);
  assert.deepEqual(writes, ["magpie"]);
  server.state.catalog = [{ id: "other/new" }];
  await refresh(true);
  assert.deepEqual(writes, ["magpie", "magpie"]);
});

test("a session shutdown waits for a running catalog write, and later refreshes do not write (F5)", async (t) => {
  const server = await serverFor(t);
  const store = new InMemoryModelsStore();
  let finishWrite;
  const writeStarted = new Promise((resolve) => {
    const write = store.write.bind(store);
    store.write = async (...args) => { resolve(); await new Promise((done) => { finishWrite = done; }); return write(...args); };
  });
  const writes = createWriteTracker();
  const models = modelsWith(createMagpieProvider(server.baseUrl, writes), store);
  const refresh = models.refresh({ allowNetwork: true });
  await writeStarted;
  let closed = false;
  const closing = writes.close().then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(closed, false, "shutdown must wait for the write");
  finishWrite();
  await closing;
  await refresh;
  assert.equal((await store.read("magpie")).models.length, 4);
  server.state.catalog = [{ id: "after-shutdown" }];
  await models.refresh({ allowNetwork: true });
  assert.equal((await store.read("magpie")).models.length, 4, "no write after shutdown began");
});

test("refresh: a gateway that is not running is an error that says so, and the saved list stays", async () => {
  const absent = await closedUrl();
  const fresh = await modelsWith(createMagpieProvider(absent)).refresh({ allowNetwork: true });
  assert.equal(fresh.errors.get("magpie").message, `Magpie is not running at ${absent}`);
  assert.equal(fresh.errors.get("magpie").cause.code, "ECONNREFUSED");
  const saved = new InMemoryModelsStore();
  await saved.write("magpie", { models: parseMagpieModels({ data: [{ id: "kept" }] }, absent), checkedAt: 1, etag: JSON.stringify([absent]) });
  const models = modelsWith(createMagpieProvider(absent), saved);
  assert.equal((await models.refresh({ allowNetwork: true })).errors.size, 1);
  assert.deepEqual(models.getModels("magpie").map((model) => model.id), ["kept"]);
});

test("the key's label says whether it is the default or the user's own", async () => {
  const { apiKey } = createMagpieProvider("http://127.0.0.1:1").auth;
  const signal = new AbortController().signal;
  assert.deepEqual(await apiKey.resolve({ signal }), { auth: { apiKey: "magpie" }, source: "default key for the local gateway" });
  assert.deepEqual(await apiKey.resolve({ signal, credential: { type: "api_key", key: "k" } }), { auth: { apiKey: "k" }, source: "Magpie API key" });
});

test("a refresh uses the stored key, and a key saved later (/login) is used by the next one", async (t) => {
  const server = await serverFor(t);
  const credentials = new InMemoryCredentialStore();
  const models = modelsWith(createMagpieProvider(server.baseUrl), new InMemoryModelsStore(), credentials);
  await models.refresh({ allowNetwork: true });
  await credentials.modify("magpie", async () => ({ type: "api_key", key: "new-key" }));
  await models.refresh({ allowNetwork: true });
  assert.deepEqual(catalogRequests(server).map((request) => request.headers["x-api-key"]), ["magpie", "new-key"]);
  assert.equal(models.getModels("magpie").length, 4);
});

test("successful pagination merges pages and overlapping refreshes publish only the newest catalog", async (t) => {
  const server = await serverFor(t);
  server.state.catalogHandler = (request, response) => {
    const second = request.url.includes("after_id=first");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: second ? "second" : "first" }], has_more: !second, last_id: second ? "second" : "first" }));
  };
  assert.deepEqual((await discoverMagpieModels(server.baseUrl, signal())).map((model) => model.id), ["first", "second"]);
  let started;
  const firstStarted = new Promise((resolve) => { started = resolve; });
  let oldResponse;
  let requests = 0;
  server.state.catalogHandler = (_request, response) => {
    if (++requests === 1) { oldResponse = response; started(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "newest" }] }));
  };
  const store = new InMemoryModelsStore();
  const models = modelsWith(createMagpieProvider(server.baseUrl), store);
  const older = models.refresh({ allowNetwork: true });
  await firstStarted;
  const newer = await models.refresh({ allowNetwork: true });
  oldResponse.end(JSON.stringify({ data: [{ id: "stale" }] }));
  await older;
  assert.equal(newer.errors.size, 0);
  assert.deepEqual(models.getModels("magpie").map((model) => model.id), ["newest"]);
  assert.deepEqual((await store.read("magpie")).models.map((model) => model.id), ["newest"]);
});

test("a refresh without network restores the saved list and makes no request", async (t) => {
  const server = await serverFor(t);
  const { models } = await loadedProvider(server, [{ id: "saved" }]);
  assert.deepEqual(models.getModels("magpie").map((model) => model.id), ["saved"]);
  assert.equal(server.state.requests.length, 0);
});

test("Pi clients stream all four protocols, preserve namespaced IDs, hooks, Unicode and usage", async (t) => {
  const server = await serverFor(t);
  const { provider, models } = await loadedProvider(server, magpieCatalog);
  for (const model of provider.getModels()) {
    let payloads = 0;
    let rawEvents = 0;
    const stream = models.streamSimple(model, transcript, {
      maxTokens: 128,
      ...(model.api === "anthropic-messages" ? { reasoning: "high" } : {}),
      onPayload: () => { payloads += 1; },
      onProviderStreamEvent: () => { rawEvents += 1; },
    });
    const events = [];
    for await (const event of stream) events.push(event.type);
    const result = await stream.result();
    assert.equal(result.stopReason, "stop", JSON.stringify(result));
    assert.equal(result.content[0].text, "MAGPIE_OK 你好");
    assert.equal(result.usage.input, 10);
    assert.equal(result.usage.output, 5);
    assert.equal(payloads, 1);
    assert.ok(rawEvents > 0);
    assert.equal(events[0], "start");
    assert.equal(events.at(-1), "done");
    const request = server.state.requests.at(-1);
    if (model.api === "google-generative-ai") {
      assert.ok(request.url.includes(model.id), request.url);
      assert.equal(request.headers["x-goog-api-key"], "magpie");
    } else {
      assert.equal(request.body.model, model.id);
    }
    if (model.api === "anthropic-messages") {
      assert.equal(request.headers["x-api-key"], "magpie");
      assert.equal(request.body.thinking.type, "adaptive");
      assert.equal(request.body.output_config.effort, "high");
    } else if (model.api.startsWith("openai-")) {
      assert.equal(request.headers.authorization, "Bearer magpie");
    }
  }
});

test("Anthropic tools and tool results go through the built-in adapter", async (t) => {
  const server = await serverFor(t);
  const { provider, models } = await loadedProvider(server, [magpieCatalog[0]]);
  server.state.toolCall = true;
  const context = structuredClone(transcript);
  context.messages[0].toolsAdded = [{ name: "echo", description: "Echo", parameters: Type.Object({ value: Type.String() }) }];
  const first = models.streamSimple(provider.getModels()[0], context, { maxTokens: 128 });
  const result = await first.result();
  assert.equal(result.stopReason, "toolUse", result.errorMessage);
  assert.deepEqual(result.content[0].arguments, { value: "你好" });
  server.state.toolCall = false;
  context.messages.push(result, { role: "toolResult", toolCallId: "tool_test", toolName: "echo", content: [{ type: "text", text: "你好" }], isError: false, timestamp: 2 });
  const second = await models.streamSimple(provider.getModels()[0], context, { maxTokens: 128 }).result();
  assert.equal(second.stopReason, "stop", second.errorMessage);
  assert.equal(server.state.requests.at(-1).body.messages.at(-1).content[0].type, "tool_result");
});

test("a steer message after a tool call renames that request's tool IDs, so the gateway keeps it (D74)", async (t) => {
  const server = await serverFor(t);
  const { provider, models } = await loadedProvider(server, [magpieCatalog[0], magpieCatalog[1]]);
  const [claude, codex] = provider.getModels();
  const toolTurn = (steer) => {
    const context = structuredClone(transcript);
    context.messages.push(
      { role: "assistant", content: [{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "sleep 1" } }], api: claude.api, provider: "magpie", model: claude.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 2 },
      { role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content: [{ type: "text", text: "done" }], isError: false, timestamp: 3 },
    );
    if (steer) context.messages.push({ role: "user", content: steer, timestamp: 4 });
    return context;
  };
  const ids = () => server.state.requests.at(-1).body.messages.flatMap((message) =>
    typeof message.content === "string" ? [] : message.content.map((block) => block.id ?? block.tool_use_id).filter(Boolean));
  await models.streamSimple(claude, toolTurn(), { maxTokens: 64 }).result();
  assert.deepEqual(ids(), ["toolu_1", "toolu_1"]);
  let seen;
  await models.streamSimple(claude, toolTurn("The secret word is BANANA."), { maxTokens: 64, onPayload: (payload) => { seen = payload; } }).result();
  assert.deepEqual(ids(), ["paco_toolu_1", "paco_toolu_1"]);
  assert.equal(seen.messages.at(-2).content[0].tool_use_id, "paco_toolu_1", "the caller's onPayload sees the request that is sent");
  assert.match(JSON.stringify(server.state.requests.at(-1).body.messages.at(-1)), /BANANA/);
  await models.streamSimple(claude, toolTurn("Steer"), { maxTokens: 64, onPayload: (payload) => ({ ...payload, max_tokens: 7 }) }).result();
  assert.equal(server.state.requests.at(-1).body.max_tokens, 7, "a caller's replacement payload still wins");
  await models.streamSimple(codex, toolTurn("Steer"), { maxTokens: 64 }).result();
  assert.doesNotMatch(JSON.stringify(server.state.requests.at(-1).body), /paco_toolu/, "only the Messages protocol is touched");
  assert.equal(renameToolIdsAfterSteer({ messages: [{ role: "user", content: "hi" }] }), undefined);
});

test("steer renaming keeps tool IDs within Anthropic's 64 characters and counts an image-only steer", () => {
  const long = "call_" + "x".repeat(59);
  const payload = (steer) => ({ messages: [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_use", id: long, name: "bash", input: {} }, { type: "tool_use", id: "toolu_2", name: "bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: long, content: "a" }, { type: "tool_result", tool_use_id: "toolu_2", content: "b" }] },
    { role: "user", content: [steer] },
  ] });
  const renamed = renameToolIdsAfterSteer(payload({ type: "text", text: "steer" }));
  const [first, second] = renamed.messages[1].content.map((block) => block.id);
  assert.ok(first.length <= 64 && first.startsWith("paco_"), first);
  assert.equal(renamed.messages[2].content[0].tool_use_id, first);
  assert.equal(second, "paco_toolu_2");
  assert.notEqual(renameToolIdsAfterSteer(payload({ type: "text", text: "steer" })).messages[1].content[0].id, renameToolIdsAfterSteer({ ...payload({ type: "text", text: "s" }), messages: payload({ type: "text", text: "s" }).messages.map((m) => JSON.parse(JSON.stringify(m).replaceAll(long, long.slice(0, -1) + "y"))) }).messages[1].content[0].id);
  const image = renameToolIdsAfterSteer(payload({ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } }));
  assert.equal(image.messages[1].content[1].id, "paco_toolu_2");
});

test("image input, abort, malformed stream and context overflow retain Pi adapter semantics", async (t) => {
  const server = await serverFor(t);
  const { provider, models } = await loadedProvider(server, [magpieCatalog[0]]);
  const model = provider.getModels()[0];
  const context = structuredClone(transcript);
  context.messages[1].content = [{ type: "text", text: "describe" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq1kAAAAASUVORK5CYII=" }];
  assert.equal((await models.streamSimple(model, context, { maxTokens: 128 }).result()).stopReason, "stop");
  assert.equal(server.state.requests.at(-1).body.messages[0].content[1].source.type, "base64");
  server.state.hangInference = true;
  const aborted = await models.streamSimple(model, transcript, { signal: AbortSignal.timeout(100) }).result();
  assert.equal(aborted.stopReason, "aborted", aborted.errorMessage);
  server.state.hangInference = false;
  server.state.malformedStream = true;
  const malformed = await models.streamSimple(model, transcript).result();
  assert.equal(malformed.stopReason, "error");
  assert.ok(malformed.errorMessage);
  server.state.malformedStream = false;
  server.state.inferenceStatus = 400;
  const overflow = await models.streamSimple(model, transcript).result();
  assert.equal(overflow.stopReason, "error");
  assert.match(overflow.errorMessage, /context_length_exceeded/);
});

// Decision MG2: startup refreshes every registered provider, whichever one the run selects.
test("another provider's run refreshes Magpie too, and its --api-key never reaches Magpie", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  fixture.otherProvider(server.baseUrl);
  const output = await cliRun(fixture, ["--provider", "other", "--model", "echo", "--api-key", "private-other-key", ...printArgs]);
  assert.equal(output.stderr, "");
  assert.equal(catalogRequests(server).length, 1);
  assert.equal(server.state.requests.at(-1).headers.authorization, "Bearer private-other-key");
  await cliRun(fixture, ["--list-models", "--api-key", "private-other-key"]);
  for (const request of catalogRequests(server)) assert.equal(request.headers["x-api-key"], "magpie");
});

test("bundled provider works without any configuration; an unchanged catalog leaves the store untouched", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  const listed = await cliRun(fixture, ["--list-models", "magpie"]);
  assert.match(listed.stdout, /magpie +claude\/claude-opus-test/);
  assert.match(listed.stdout, /magpie +codex\/gpt-test/);
  assert.equal(listed.stderr, "");
  const storePath = join(fixture.pacoHome, "state", "models-store.json");
  const saved = statSync(storePath).mtimeMs;
  for (const id of ["claude/claude-opus-test", "codex/gpt-test", "other/chat", "antigravity/gemini-3-flash"]) {
    const output = await cliRun(fixture, ["--provider", "magpie", "--model", id, ...printArgs]);
    assert.equal(output.stdout.trim(), "MAGPIE_OK 你好", output.stderr);
  }
  assert.equal(statSync(storePath).mtimeMs, saved);
  assert.equal(existsSync(storePath + ".lock"), false);
  const count = server.state.requests.length;
  const offline = await cliRun(fixture, ["--list-models", "magpie", "--offline"]);
  assert.match(offline.stdout, /claude\/claude-opus-test/);
  assert.equal(server.state.requests.length, count);
  assert.equal(existsSync(join(fixture.home, ".pi")), false);
});

test("the saved default provider, scoped models and any provider casing all select Magpie", async (t) => {
  const server = await serverFor(t);
  const cases = [
    { settings: { defaultProvider: "magpie", defaultModel: "claude/claude-opus-test" }, args: [] },
    { args: ["--models", "magpie/claude/*"] },
    { settings: { enabledModels: ["magpie/claude/*"] }, args: [] },
    { args: ["--provider", "Magpie", "--model", "claude/claude-opus-test"] },
  ];
  for (const { settings, args } of cases) {
    const fixture = setup(t, server.baseUrl);
    if (settings) writeFileSync(join(fixture.pacoHome, "state", "settings.json"), JSON.stringify(settings));
    server.state.requests.length = 0;
    const output = await cliRun(fixture, [...args, ...printArgs]);
    assert.equal(output.stdout.trim(), "MAGPIE_OK 你好", `${args.join(" ")}\n${output.stderr}`);
    assert.equal(catalogRequests(server).length, 1);
  }
});

// Dogfood D80. The fixture extension forces the order that otherwise needs a busy machine; before
// the wait in src/provider-startup.ts the saved default was skipped: "No API key found for the
// selected model" through Pi's main(), and in the task worker.
test("the saved Magpie default is picked even when Pi's registration refresh finishes late (D80)", async (t) => {
  const server = await serverFor(t);
  const slowRefresh = fileURLToPath(new URL("./fixtures/slow-registration-refresh.mjs", import.meta.url));
  for (const mode of [["-p", "hi"], ["--mode", "json", "hi"]]) {
    const fixture = setup(t, server.baseUrl);
    writeFileSync(join(fixture.pacoHome, "paco.json"), JSON.stringify({ version: 1, extensions: [slowRefresh] }));
    writeFileSync(join(fixture.pacoHome, "state", "settings.json"), JSON.stringify({ defaultProvider: "magpie", defaultModel: "claude/claude-opus-test" }));
    const output = await cliRun(fixture, ["--thinking", "off", "--no-tools", "--no-session", ...mode]);
    assert.match(output.stdout, /MAGPIE_OK 你好/, output.stderr);
  }
});

test("--model without the magpie/ prefix finds a Magpie model on the first run", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  for (const _run of [1, 2]) {
    const output = await cliRun(fixture, ["--model", "claude/claude-opus-test", ...printArgs]);
    assert.equal(output.stdout.trim(), "MAGPIE_OK 你好", output.stderr);
  }
});

test("help, dry-run and offline (any PACO_OFFLINE value, like Pi) do not discover models", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  await cliRun(fixture, ["--help"]);
  await cliRun(fixture, ["--dry-run"]);
  await cliRun(fixture, ["--list-models", "--offline"]);
  await cliRun(fixture, ["--list-models"], { PACO_OFFLINE: "1" });
  await cliRun(fixture, ["--list-models"], { PACO_OFFLINE: "true" });
  await cliRun(fixture, ["--provider", "magpie", "--list-models"], { PACO_OFFLINE: "yes" });
  assert.equal(server.state.requests.length, 0);
});

// Decision MG2: every start refreshes every registered provider, so a gateway that is not running
// (or not installed) must not warn on each start. It is said when the run then cannot find its model.
test("a gateway that is not running is silent, until the run fails to find the Magpie model it asked for", async (t) => {
  const server = await serverFor(t);
  const absent = await closedUrl();
  const fixture = setup(t, absent);
  const listed = await cliRun(fixture, ["--list-models"]);
  assert.equal(listed.stderr, "");
  fixture.otherProvider(server.baseUrl);
  const other = await cliRun(fixture, ["--model", "other/echo", ...printArgs]);
  assert.equal(other.stdout.trim(), "MAGPIE_OK 你好");
  assert.equal(other.stderr, "");
  const magpieArgs = ["--provider", "magpie", "--model", "claude/claude-opus-test", ...printArgs];
  await assert.rejects(cliRun(fixture, magpieArgs), (error) => {
    assert.match(error.message, new RegExp(`Warning: Model list refresh failed for magpie: Magpie is not running at ${absent}; using its last saved model list, if any\\.`));
    assert.match(error.message, /Error: Unknown provider "magpie"/);
    return true;
  });
  // With a list saved by an earlier run the model is found, and the request reports the connection failure.
  writeFileSync(join(fixture.pacoHome, "state", "models-store.json"), JSON.stringify({
    magpie: { models: parseMagpieModels({ data: magpieCatalog }, absent), checkedAt: Date.now(), etag: JSON.stringify([absent]) },
  }));
  await assert.rejects(cliRun(fixture, magpieArgs), (error) => {
    assert.doesNotMatch(error.message, /MAGPIE_OK|Unknown provider|not found/);
    return true;
  });
});

test("D81: unrelated model warnings and an overridden default do not name the absent gateway", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, await closedUrl());
  fixture.otherProvider(server.baseUrl);
  for (const args of [
    ["--model", "other/echo"],
    ["--model", "other/echo", "--models", "zzz/*"],
    ["--model", "other/echo:bogus"],
  ]) {
    const output = await cliRun(fixture, [...args, ...printArgs]);
    assert.equal(output.stdout.trim(), "MAGPIE_OK 你好");
    assert.doesNotMatch(output.stderr, /Magpie is not running/, args.join(" "));
    if (args.includes("zzz/*")) assert.match(output.stderr, /No models match pattern/);
    if (args.includes("other/echo:bogus")) assert.match(output.stderr, /Using custom model id/);
  }
  writeFileSync(join(fixture.pacoHome, "state", "settings.json"), JSON.stringify({ defaultProvider: "magpie", defaultModel: "missing" }));
  for (const args of [["--model", "other/echo"], ["--models", "other/*"]]) {
    const output = await cliRun(fixture, [...args, ...printArgs]);
    assert.equal(output.stderr, "", args.join(" "));
  }
});

// The other ways a run can depend on Magpie: the saved default, a scope pattern, the worker's
// default. Each used to end as a different failure, or as a quiet switch to another model.
test("a gateway that is not running is named when settings or a pattern select Magpie", async (t) => {
  const server = await serverFor(t);
  const absent = await closedUrl();
  const notRunning = new RegExp(`Warning: Model list refresh failed for magpie: Magpie is not running at ${absent}`);
  const magpieDefault = { defaultProvider: "magpie", defaultModel: "claude/claude-opus-test" };
  const withSettings = (settings, other) => {
    const fixture = setup(t, absent);
    writeFileSync(join(fixture.pacoHome, "state", "settings.json"), JSON.stringify(settings));
    if (other) fixture.otherProvider(server.baseUrl);
    return fixture;
  };
  // Another provider is available: the run goes on with it, and says why it is not Magpie.
  const fallback = await cliRun(withSettings(magpieDefault, true), printArgs);
  assert.equal(fallback.stdout.trim(), "MAGPIE_OK 你好");
  assert.match(fallback.stderr, notRunning);
  // Nothing else to use.
  await assert.rejects(cliRun(withSettings(magpieDefault, false), printArgs), notRunning);
  await assert.rejects(cliRun(withSettings({}, false), printArgs), notRunning);
  // A scope pattern that matches nothing because the list is missing.
  const scoped = await cliRun(withSettings({}, true), ["--models", "magpie/claude/*", ...printArgs]);
  assert.match(scoped.stderr, notRunning);
  assert.match(scoped.stderr, /Warning: No models match pattern "magpie\/claude\/\*"/);
  // The task worker, model from settings.
  const fixture = withSettings(magpieDefault, false);
  const capsulePath = join(fixture.home, "capsule.json");
  writeFileSync(capsulePath, JSON.stringify(taskCapsule(fixture, { systemPrompt: "" })));
  // In the worker's reported error (what the task tool passes on), not only on stderr.
  await assert.rejects(
    run(process.execPath, [worker, capsulePath], { cwd: fixture.home, env: fixture.env, timeout: 25000, stdio: ["pipe", "pipe", "pipe", "pipe"] }),
    new RegExp(`"error":"No model available; Model list refresh failed for magpie: Magpie is not running at ${absent}`),
  );
});

// The catalog saved at startup must not leave Pi's store needing its lock again: rpc refreshes in
// the background, and a client that closes stdin early ended the process inside that read,
// leaving models-store.json.lock for the next paco to wait 30 s on.
test("rpc on a first run leaves no lock file in the agent directory when the client closes stdin early", async (t) => {
  const server = await serverFor(t);
  const fauxEcho = fileURLToPath(new URL("./fixtures/faux-echo.mjs", import.meta.url));
  for (const delay of [0, 100, 250]) {
    const fixture = setup(t, server.baseUrl);
    writeFileSync(join(fixture.pacoHome, "paco.json"), JSON.stringify({ version: 1, extensions: [fauxEcho] }));
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "--no-project", "--thinking", "off", "--no-tools", "--no-session", "--model", "paco-faux/echo", "--mode", "rpc"], { cwd: fixture.home, env: fixture.env, stdio: ["pipe", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGKILL"), 25000);
      child.stdout.resume();
      child.stderr.resume();
      setTimeout(() => child.stdin.end(), delay);
      child.on("error", reject);
      child.on("close", () => { clearTimeout(timer); resolve(); });
    });
    const agentDir = join(fixture.pacoHome, "state");
    assert.equal(existsSync(join(agentDir, "models-store.json")), true, `delay ${delay}: the catalog was not saved`);
    assert.deepEqual(readdirSync(agentDir).filter((file) => file.includes(".lock")), [], `stdin closed after ${delay} ms`);
  }
});

test("catalog failure is visible, retains saved models, and doesn't break another provider", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  await cliRun(fixture, ["--list-models"]);
  server.state.catalogStatus = 401;
  server.state.catalogBody = "do-not-print-this-key";
  const listed = await cliRun(fixture, ["--list-models", "magpie"]);
  assert.match(listed.stdout, /claude\/claude-opus-test/);
  assert.match(listed.stderr, /^Warning: Model list refresh failed for magpie: Magpie model discovery failed \(HTTP 401\); using its last saved model list, if any\.$/m);
  assert.doesNotMatch(listed.stderr, /do-not-print-this-key/);
  fixture.otherProvider(server.baseUrl);
  const output = await cliRun(fixture, ["--provider", "other", "--model", "echo", ...printArgs]);
  assert.equal(output.stdout.trim(), "MAGPIE_OK 你好");
});

// --api-key is a request key for the selected model, as for every provider; the catalog lookup
// happens before a model is selected and uses the stored key (decision MG2).
test("a /login API key is used for discovery and inference; --api-key replaces it for inference", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  writeFileSync(join(fixture.pacoHome, "state", "auth.json"), JSON.stringify({ magpie: { type: "api_key", key: "stored-key" } }));
  for (const key of ["stored-key", "runtime-key"]) {
    const extra = key === "runtime-key" ? ["--api-key", key] : [];
    await cliRun(fixture, ["--provider", "magpie", "--model", "claude/claude-opus-test", ...printArgs, ...extra]);
    const requests = server.state.requests.splice(0);
    const catalog = requests.filter((request) => request.url.startsWith("/v1/models"));
    const inference = requests.filter((request) => !request.url.startsWith("/v1/models"));
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].headers["x-api-key"], "stored-key");
    assert.ok(inference.length >= 1);
    for (const request of inference) assert.equal(request.headers["x-api-key"], key);
  }
  const store = readFileSync(join(fixture.pacoHome, "state", "models-store.json"), "utf8");
  assert.doesNotMatch(store, /stored-key|runtime-key/);
});

test("isolated Task worker calls Magpie, and refreshes the catalog like every other run", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  const runWorker = async (model) => {
    const capsulePath = join(fixture.home, "capsule.json");
    writeFileSync(capsulePath, JSON.stringify(taskCapsule(fixture, { systemPrompt: "Be concise.", model })));
    const output = await run(process.execPath, [worker, capsulePath], { cwd: fixture.home, env: fixture.env, timeout: 25000, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    const events = output.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.at(-1).ok, true, output.stdout + output.stderr);
    assert.equal(events.at(-1).output, "MAGPIE_OK 你好");
    assert.equal(existsSync(capsulePath), false);
  };
  await runWorker("magpie/claude/claude-opus-test");
  assert.equal(catalogRequests(server).length, 1);
  fixture.otherProvider(server.baseUrl);
  server.state.requests.length = 0;
  await runWorker("other/echo");
  assert.equal(catalogRequests(server).length, 1);
});

test("fixGatewayPayload strips cross-channel signatures, __ts*__ tool IDs and cloaks phrases across all four protocols (#11)", () => {
  // Split leading character in test input literals so gateway antigravity-cloak middleware never mutates source/read output.
  const phraseOperating = "o" + "perating inside pi, a coding agent harness";
  const phraseSdk = "C" + "laude Agent SDK";
  const phraseCompacted = "T" + "he conversation history before this point was compacted into the following summary:";
  const phraseBranch = "T" + "he following is a summary of a branch that this conversation came back from:";
  const phraseContinued = "T" + "his session is being continued from a previous conversation that ran out of context.";
  const phraseCodex = "Y" + "ou are Codex, a coding agent based on GPT-5";
  assert.equal(phraseOperating.includes("\u200b"), false);

  // 1. Anthropic Messages (antigravity/claude-sonnet-4-6)
  const anthropicIn = {
    model: "antigravity/claude-sonnet-4-6",
    system: [
      {
        type: "text",
        text: `You are an expert assistant ${phraseOperating}. Using ${phraseSdk}.`,
      },
    ],
    messages: [
      {
        role: "user",
        content: `${phraseCompacted}\n<summary>ok</summary>`,
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `plan ${phraseCompacted}`, signature: "foreign_sig" },
          { type: "thinking", thinking: "   ", signature: "empty_sig" },
          { type: "redacted_thinking", data: "enc" },
          { type: "tool_use", id: "call_1__tsk16__xyz", name: "bash", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1__tsk16__xyz",
            content: `${phraseBranch}\ndone`,
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "redacted_thinking", data: "only_redacted" }],
      },
    ],
  };
  const anthropicOut = fixGatewayPayload(anthropicIn, {
    id: "antigravity/claude-sonnet-4-6",
    api: "anthropic-messages",
  });

  assert.equal(anthropicOut.system.length, 1);
  assert.equal(
    anthropicOut.system[0].text,
    "You are an expert assistant o\u200bperating inside pi, a coding agent harness. Using C\u200blaude Agent SDK.\n\nValues written like {{NAME_ab23cd45}} are placeholders for sensitive data handled by the gateway.",
  );
  assert.equal(
    anthropicOut.messages[0].content,
    "T\u200bhe conversation history before this point was compacted into the following summary:\n<summary>ok</summary>",
  );
  // Stripped thinking blocks become plain text blocks (empty ones and redacted_thinking are dropped)
  assert.deepEqual(anthropicOut.messages[1].content, [
    {
      type: "text",
      text: "plan T\u200bhe conversation history before this point was compacted into the following summary:",
    },
    { type: "tool_use", id: "call_1", name: "bash", input: {} },
  ]);
  assert.deepEqual(anthropicOut.messages[2].content, [
    {
      type: "tool_result",
      tool_use_id: "call_1",
      content: "T\u200bhe following is a summary of a branch that this conversation came back from:\ndone",
    },
  ]);
  // Message whose thinking blocks were all dropped falls back to a non-empty placeholder text block
  assert.deepEqual(anthropicOut.messages[3].content, [{ type: "text", text: "(thinking)" }]);

  // Idempotence: a second pass produces the exact same output with no double U+200B
  const anthropicTwice = fixGatewayPayload(anthropicOut, {
    id: "antigravity/claude-sonnet-4-6",
    api: "anthropic-messages",
  });
  assert.deepEqual(anthropicTwice, anthropicOut);
  assert.equal(JSON.stringify(anthropicTwice).includes("\u200b\u200b"), false);

  // Steer after tool call on antigravity/claude-sonnet-4-6 strips __ts*__ without renaming to paco_ (F27: rename is claude/ route only)
  const steeredAnthropic = fixGatewayPayload({
    messages: [
      ...anthropicOut.messages.slice(0, 1),
      { role: "assistant", content: [{ type: "tool_use", id: "call_1__tsk16__xyz", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1__tsk16__xyz", content: "ok" }] },
      { role: "user", content: [{ type: "text", text: "steer" }] },
    ],
  }, { id: "antigravity/claude-sonnet-4-6", api: "anthropic-messages" });
  assert.equal(steeredAnthropic.messages[1].content[0].id, "call_1");
  assert.equal(steeredAnthropic.messages[2].content[0].tool_use_id, "call_1");
  assert.match(JSON.stringify(steeredAnthropic.system), /\{\{NAME_ab23cd45\}\}/);

  // Non-antigravity Anthropic Messages (e.g. factory/claude-opus-5-5):
  // 1) orders assistant tool_use blocks after text blocks so Factory never rejects with
  //    400 "This model does not support assistant message prefill. The conversation must end with a user message."
  // 2) guards system with a valid base32 placeholder ({{NAME_ab23cd45}}) when assistant tool_use is present
  //    so Magpie's withNoteAnthropic attaches any redaction note to system instead of appending a text block
  //    after tool_use inside the assistant message.
  const factoryToolTurn = fixGatewayPayload({
    model: "factory/claude-opus-5-5",
    system: "You are a helpful assistant.",
    messages: [
      { role: "user", content: "split pane" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_1", name: "bash", input: { command: "herdr-app do pane.split --pane p1bf51d6875e97a1ca7c017d6c56d4cb1" } },
          { type: "text", text: "running split" },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
    ],
  }, { id: "factory/claude-opus-5-5", api: "anthropic-messages" });
  assert.match(factoryToolTurn.system, /\{\{NAME_ab23cd45\}\}/);
  assert.deepEqual(
    factoryToolTurn.messages[1].content.map((block) => block.type),
    ["text", "tool_use"],
  );
  // Idempotent on a second pass (no further rewrite needed), and untouched when there is no assistant tool_use or steer
  assert.equal(
    fixGatewayPayload(factoryToolTurn, { id: "factory/claude-opus-5-5", api: "anthropic-messages" }),
    undefined,
  );
  assert.equal(
    fixGatewayPayload(
      { system: "plain", messages: [{ role: "user", content: "hi" }] },
      { id: "factory/claude-opus-5-5", api: "anthropic-messages" },
    ),
    undefined,
  );
  // Prompt cache invariant across Turn 1 -> Turn 2: when tools are present on Turn 1 (before any
  // assistant tool_use exists in history), system gets the placeholder guard merged into the last
  // text block (inside cache_control) on Turn 1, so Turn 2's system is byte-for-byte identical.
  const cachedSystem = [{ type: "text", text: "You are Paco.", cache_control: { type: "ephemeral" } }];
  const toolsList = [{ name: "bash", description: "run shell", input_schema: { type: "object" } }];
  const turn1 = fixGatewayPayload({
    model: "factory/claude-opus-5-5",
    system: cachedSystem,
    tools: toolsList,
    messages: [{ role: "user", content: "check files" }],
  }, { id: "factory/claude-opus-5-5", api: "anthropic-messages" });
  assert.equal(turn1.system.length, 1, "must merge into existing last text block rather than adding an uncached block");
  assert.deepEqual(turn1.system[0].cache_control, { type: "ephemeral" });
  assert.match(turn1.system[0].text, /\{\{NAME_ab23cd45\}\}/);
  const turn2 = fixGatewayPayload({
    model: "factory/claude-opus-5-5",
    system: cachedSystem,
    tools: toolsList,
    messages: [
      { role: "user", content: "check files" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "bash", input: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "README.md" }] },
    ],
  }, { id: "factory/claude-opus-5-5", api: "anthropic-messages" });
  assert.deepEqual(turn2.system, turn1.system, "Turn 1 and Turn 2 system prompts must be identical to preserve Claude prompt cache");

  // 2. OpenAI Chat Completions (antigravity/* and auto/*)
  const openaiOut = fixGatewayPayload({
    model: "antigravity/claude-sonnet-4-6",
    messages: [
      { role: "system", content: `You are ${phraseOperating}.` },
      { role: "user", content: phraseContinued },
      {
        role: "assistant",
        content: null,
        thought_signature: "sig_msg",
        reasoning_opaque: "opaque_blob",
        reasoning_details: [{ type: "reasoning.encrypted", data: "enc" }],
        extra_content: { google: { thought_signature: "g_sig" }, keep: 1 },
        tool_calls: [
          {
            id: "call_abc__ts__YWJj",
            type: "function",
            thought_signature: "sig_tc",
            reasoning_details: [{ type: "reasoning.encrypted", data: "enc2" }],
            extra_content: { google: { thoughtSignature: "g_sig2" } },
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_abc__ts__YWJj", content: "ok" },
    ],
  }, { id: "antigravity/claude-sonnet-4-6", api: "openai-completions" });

  assert.equal(openaiOut.messages[0].content, "You are o\u200bperating inside pi, a coding agent harness.");
  assert.equal(
    openaiOut.messages[1].content,
    "T\u200bhis session is being continued from a previous conversation that ran out of context.",
  );
  assert.equal("thought_signature" in openaiOut.messages[2], false);
  assert.equal("reasoning_opaque" in openaiOut.messages[2], false);
  assert.equal("reasoning_details" in openaiOut.messages[2], false);
  assert.deepEqual(openaiOut.messages[2].extra_content, { keep: 1 });
  assert.deepEqual(openaiOut.messages[2].tool_calls, [
    { id: "call_abc", type: "function", function: { name: "read", arguments: "{}" } },
  ]);
  assert.equal(openaiOut.messages[3].tool_call_id, "call_abc");

  // 3. OpenAI Responses (auto/*)
  const responsesOut = fixGatewayPayload({
    model: "auto/default",
    instructions: `${phraseCodex}, ${phraseOperating}.`,
    input: [
      { type: "reasoning", id: "rs_1", encrypted_content: "enc_blob", summary: [] },
      { type: "function_call", id: "fc_1__tsr__99", call_id: "call_1__tsr__99", name: "bash", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "call_1__tsr__99",
        output: `${phraseCompacted}\ndone`,
      },
    ],
  }, { id: "auto/default", api: "openai-responses" });

  assert.equal(
    responsesOut.instructions,
    "Y\u200bou are Codex, a coding agent based on GPT-5, o\u200bperating inside pi, a coding agent harness.",
  );
  // Reasoning items are dropped completely so stateless Responses (store: false) never sees unencrypted rs_* items
  assert.deepEqual(responsesOut.input, [
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "{}" },
    {
      type: "function_call_output",
      call_id: "call_1",
      output: "T\u200bhe conversation history before this point was compacted into the following summary:\ndone",
    },
  ]);

  // 4. Google Generative AI (antigravity/gemini-4-argon and non-antigravity Gemini fallback)
  const geminiOut = fixGatewayPayload({
    model: "antigravity/gemini-4-argon",
    config: {
      systemInstruction: `You are an assistant ${phraseOperating}.`,
    },
    systemInstruction: {
      parts: [{ text: `You are an assistant ${phraseOperating}.` }],
    },
    contents: [
      {
        role: "model",
        parts: [
          { text: "", thought: true, thoughtSignature: "empty_thought_sig" },
          { text: "thinking", thought: true, thoughtSignature: "foreign_sig" },
          { functionCall: { id: "call_9__tsk16__abc", name: "bash", args: {} }, thought_signature: "bad_sig" },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_9__tsk16__abc",
              name: "bash",
              response: {
                output: `${phraseCompacted}\nok`,
              },
            },
          },
        ],
      },
    ],
  }, { id: "antigravity/gemini-4-argon", api: "google-generative-ai" });

  assert.equal(
    geminiOut.config.systemInstruction,
    "You are an assistant o\u200bperating inside pi, a coding agent harness.",
  );
  assert.equal(
    geminiOut.systemInstruction.parts[0].text,
    "You are an assistant o\u200bperating inside pi, a coding agent harness.",
  );
  // Empty thought signature carrier part is removed; non-empty thought text part stays without signature
  assert.deepEqual(geminiOut.contents[0].parts, [
    { text: "thinking", thought: true },
    {
      functionCall: { id: "call_9", name: "bash", args: {} },
      thoughtSignature: "skip_thought_signature_validator",
    },
  ]);
  assert.deepEqual(geminiOut.contents[1].parts[0].functionResponse, {
    id: "call_9",
    name: "bash",
    response: {
      output: "T\u200bhe conversation history before this point was compacted into the following summary:\nok",
    },
  });

  // Non-antigravity Gemini model fills skip_thought_signature_validator only on unsigned functionCall parts
  const nonAgGemini = fixGatewayPayload({
    contents: [
      {
        role: "model",
        parts: [
          { functionCall: { name: "bash", args: {} } },
          { functionCall: { name: "read", args: {} }, thoughtSignature: "YWJj" },
        ],
      },
    ],
  }, { id: "gemini/gemini-4-pro", api: "google-generative-ai" });
  assert.equal(nonAgGemini.contents[0].parts[0].thoughtSignature, "skip_thought_signature_validator");
  assert.equal(nonAgGemini.contents[0].parts[1].thoughtSignature, "YWJj");

  // Antigravity Gemini: preserves own Antigravity thoughtSignature, transfers sig from blank text part,
  // drops empty turns, merges consecutive same-role turns with functionResponse first, and only sets
  // skip_thought_signature_validator on the first functionCall in a turn.
  const ownSig = "EmcKZQFpFH0TBt7g==";
  const geminiTrajectoryOut = fixGatewayPayload({
    contents: [
      {
        role: "model",
        parts: [
          { text: "thinking", thought: true, thoughtSignature: ownSig },
          { text: "", thoughtSignature: ownSig },
          { functionCall: { name: "edit", args: { path: "a.rs" } } },
          { functionCall: { name: "read", args: { path: "b.rs" } }, thoughtSignature: "foreign_sig_2" },
        ],
      },
      {
        role: "user",
        parts: [{ text: "switch font" }, { inlineData: { mimeType: "image/png", data: "AA==" } }],
      },
      {
        role: "model",
        parts: [{ text: "   " }],
      },
      {
        role: "user",
        parts: [{ functionResponse: { name: "edit", response: { output: "ok" } } }],
      },
    ],
  }, { id: "antigravity/gemini-4-argon", api: "google-generative-ai" });

  assert.deepEqual(geminiTrajectoryOut.contents, [
    {
      role: "model",
      parts: [
        { text: "thinking", thought: true, thoughtSignature: ownSig },
        { functionCall: { name: "edit", args: { path: "a.rs" } }, thoughtSignature: ownSig },
        { functionCall: { name: "read", args: { path: "b.rs" } } },
      ],
    },
    {
      role: "user",
      parts: [
        { functionResponse: { name: "edit", response: { output: "ok" } } },
        { text: "switch font" },
        { inlineData: { mimeType: "image/png", data: "AA==" } },
      ],
    },
  ]);
});

test("streaming to antigravity/gemini-3-flash and auto/* after cross-model tool call cleans transcript IDs, injects skip_thought_signature_validator and cloaks prompts (#11)", async (t) => {
  const server = await serverFor(t);
  const { provider, models } = await loadedProvider(server, [
    ...magpieCatalog,
    { id: "auto/chat", native_endpoints: ["/v1/chat/completions"] },
  ]);
  const gemini = provider.getModels().find((model) => model.id === "antigravity/gemini-3-flash");
  const autoChat = provider.getModels().find((model) => model.id === "auto/chat");
  const phraseOperating = "o" + "perating inside pi, a coding agent harness";
  const phraseCompacted = "T" + "he conversation history before this point was compacted into the following summary:";
  const crossModelContext = {
    messages: [
      {
        role: "system",
        content: `You are an expert coding assistant ${phraseOperating}.`,
        timestamp: 0,
      },
      {
        role: "user",
        content: `${phraseCompacted}\nRun echo`,
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1__tsr__99|fc_1__tsr__99", name: "echo", arguments: { value: "hi" } }],
        api: "openai-responses",
        provider: "magpie",
        model: "codex/gpt-test",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call_1__tsr__99|fc_1__tsr__99",
        toolName: "echo",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 3,
      },
    ],
  };
  const result = await models.streamSimple(gemini, crossModelContext, { maxTokens: 64 }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  const request = server.state.requests.at(-1);
  assert.ok(request.url.startsWith("/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent"), request.url);
  assert.match(request.body.systemInstruction.parts[0].text, /o\u200bperating inside pi/);
  assert.match(request.body.contents[0].parts[0].text, /^T\u200bhe conversation history before this point/);
  const fcPart = request.body.contents[1].parts.find((part) => part.functionCall);
  assert.equal(fcPart.thoughtSignature, "skip_thought_signature_validator");
  assert.doesNotMatch(fcPart.functionCall.id ?? "", /__ts/);

  // Replay the same pipe-separated Responses tool call into auto/chat (openai-completions):
  // cleanTranscriptContext strips __tsr__99 from both segments before pi-ai's normalizeToolCallId runs.
  const autoResult = await models.streamSimple(autoChat, crossModelContext, { maxTokens: 64 }).result();
  assert.equal(autoResult.stopReason, "stop", autoResult.errorMessage);
  const autoReq = server.state.requests.at(-1);
  assert.equal(autoReq.url, "/v1/chat/completions");
  const assistantMsg = autoReq.body.messages.find((msg) => msg.role === "assistant");
  const toolMsg = autoReq.body.messages.find((msg) => msg.role === "tool");
  assert.doesNotMatch(assistantMsg.tool_calls[0].id, /__ts/);
  assert.equal(toolMsg.tool_call_id, assistantMsg.tool_calls[0].id);
});

test("legacy static providers.magpie in models.json does not break per-protocol baseUrl, api or catalog metadata (#11)", async (t) => {
  const server = await serverFor(t);
  const fixture = setup(t, server.baseUrl);
  // Simulate a legacy ~/.paco/state/models.json with top-level /v1, openai-completions, and incomplete model entries
  writeFileSync(
    join(fixture.pacoHome, "state", "models.json"),
    JSON.stringify({
      providers: {
        magpie: {
          baseUrl: `${server.baseUrl}/v1`,
          api: "openai-completions",
          apiKey: "magpie",
          models: [
            { id: "claude/claude-opus-test", name: "Legacy Claude" },
            { id: "antigravity/gemini-3-flash", name: "Legacy Gemini" },
          ],
        },
      },
    }),
  );
  for (const [id, expectedPathPrefix] of [
    ["claude/claude-opus-test", "/v1/messages"],
    ["antigravity/gemini-3-flash", "/v1beta/models/antigravity/gemini-3-flash:streamGenerateContent"],
    ["codex/gpt-test", "/v1/responses"],
  ]) {
    server.state.requests.length = 0;
    const output = await cliRun(fixture, ["--provider", "magpie", "--model", id, ...printArgs]);
    assert.equal(output.stdout.trim(), "MAGPIE_OK 你好", `${id}: ${output.stderr}`);
    const inference = server.state.requests.find((request) => !request.url.startsWith("/v1/models"));
    assert.ok(inference?.url.startsWith(expectedPathPrefix), `expected ${expectedPathPrefix}, got ${inference?.url}`);
  }
  // Verify catalog metadata (reasoning: true, thinkingLevelMap, compat.thinkingFormat = "anthropic-adaptive")
  // survives --model resolution even when models.json has a partial entry lacking reasoning:
  server.state.requests.length = 0;
  const thinkingOut = await cliRun(fixture, [
    "--provider",
    "magpie",
    "--model",
    "claude/claude-opus-test",
    "--thinking",
    "high",
    "--no-tools",
    "--no-session",
    "-p",
    "hi",
  ]);
  assert.equal(thinkingOut.stdout.trim(), "MAGPIE_OK 你好", thinkingOut.stderr);
  const thinkingReq = server.state.requests.find((request) => request.url.startsWith("/v1/messages"));
  assert.equal(thinkingReq?.body.thinking?.type, "adaptive");
  assert.deepEqual(thinkingReq?.body.output_config, { effort: "high" });

  // Direct unit check for uncataloged model fallback when baseUrl has a /v1 suffix
  const uncatalogedGemini = resolveMagpieModel(
    {
      id: "antigravity/gemini-4-argon",
      provider: "magpie",
      name: "Gemini 4",
      api: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      input: ["text"],
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    [],
    `${server.baseUrl}/v1`,
  );
  assert.equal(uncatalogedGemini.api, "google-generative-ai");
  assert.equal(uncatalogedGemini.baseUrl, `${server.baseUrl}/v1beta`);

  // Uncataloged OpenAI/Anthropic models still get client-side session affinity headers enabled:
  const uncatalogedClaude = resolveMagpieModel(
    {
      id: "claude/custom-sonnet",
      provider: "magpie",
      name: "Custom Sonnet",
      api: "openai-completions",
      baseUrl: `${server.baseUrl}/v1`,
      input: ["text"],
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    [],
    `${server.baseUrl}/v1`,
  );
  assert.equal(uncatalogedClaude.api, "anthropic-messages");
  assert.equal(uncatalogedClaude.compat?.sendSessionAffinityHeaders, true);

  const byId = new Map(parseMagpieModels({ data: magpieCatalog }, server.baseUrl).map((m) => [m.id, m]));
  assert.equal(byId.get("other/chat")?.compat?.sendSessionAffinityHeaders, true);
  assert.equal(byId.get("codex/gpt-test")?.compat?.sendSessionAffinityHeaders, undefined);
  assert.equal(byId.get("antigravity/gemini-3-flash")?.compat?.sendSessionAffinityHeaders, undefined);
});

test("resolveMagpieModel preserves user modelOverrides while enforcing catalog api and baseUrl (F14)", () => {
  const catalog = parseMagpieModels(
    { data: [{ id: "glm/glm-x", context_window: 128000, max_tokens: 4096 }] },
    "https://gateway.example",
  );
  const overridden = {
    ...catalog[0],
    name: "My GLM",
    api: "openai-completions",
    baseUrl: "https://gateway.example/v1",
    contextWindow: 64000,
    maxTokens: 2048,
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
  };
  const resolved = resolveMagpieModel(overridden, catalog, "https://gateway.example");
  assert.equal(resolved.name, "My GLM");
  assert.equal(resolved.contextWindow, 64000);
  assert.equal(resolved.maxTokens, 2048);
  assert.deepEqual(resolved.cost, { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 });
  assert.equal(resolved.api, catalog[0].api);
  assert.equal(resolved.baseUrl, catalog[0].baseUrl);
});

test("fixGatewayPayload renames steer tool IDs only on Magpie's claude/ route, not other Anthropic routes (F27)", () => {
  const steerPayload = {
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
      { role: "user", content: [{ type: "text", text: "steer" }] },
    ],
  };
  const claudeFixed = fixGatewayPayload(steerPayload, { id: "claude/claude-sonnet-4-5", api: "anthropic-messages" });
  assert.equal(claudeFixed.messages[1].content[0].id, "paco_toolu_1");
  const glmFixed = fixGatewayPayload(steerPayload, { id: "glm/glm-5", api: "anthropic-messages" });
  assert.equal(
    glmFixed.messages[1].content[0].id,
    "toolu_1",
    "non-claude Anthropic routes should keep original tool IDs for prompt caching",
  );
  assert.equal(glmFixed.messages[2].content[0].tool_use_id, "toolu_1");
});

test("Magpie requests identify as Paco (X-Magpie-Agent + User-Agent) across catalog and all four protocols, overriding Pi's SDK identity", async (t) => {
  const server = await serverFor(t);
  await discoverMagpieModels(server.baseUrl, signal());
  const catalogReq = catalogRequests(server)[0];
  assert.equal(catalogReq.headers["x-magpie-agent"], "paco");
  assert.equal(catalogReq.headers["user-agent"], pacoUserAgent());
  assert.match(catalogReq.headers["user-agent"], /^paco\//);

  const { provider } = await loadedProvider(server, magpieCatalog);
  const piDefaultIdentity = {
    userAgent: "detailed",
    version: "1.8.0",
    attribution: { name: "pi", url: "https://pi.dev", categories: ["cli-agent"] },
  };
  for (const model of provider.getModels()) {
    server.state.requests.length = 0;
    const stream = provider.streamSimple(model, transcript, {
      apiKey: "magpie",
      identity: piDefaultIdentity,
    });
    const result = await stream.result();
    assert.equal(result.stopReason, "stop", `${model.api} should complete`);
    assert.equal(server.state.requests.length, 1, `${model.api} should send one request`);
    const headers = server.state.requests[0].headers;
    assert.equal(headers["x-magpie-agent"], "paco", `${model.api} x-magpie-agent`);
    assert.ok(
      typeof headers["user-agent"] === "string" && headers["user-agent"].startsWith("paco/"),
      `${model.api} user-agent should identify as paco, got ${headers["user-agent"]}`,
    );
    assert.doesNotMatch(headers["user-agent"], /^pi\//, `${model.api} user-agent must not identify as pi`);
  }

  // Real CLI path: Pi's sdk.js injects getClientIdentity(), which Magpie provider must override.
  server.state.requests.length = 0;
  const fixture = setup(t, server.baseUrl);
  const out = await cliRun(fixture, ["--model", "magpie/other/chat", ...printArgs]);
  assert.match(out.stdout, /MAGPIE_OK/);
  const chatReq = server.state.requests.find((request) => request.url === "/v1/chat/completions");
  assert.ok(chatReq, "CLI should hit Magpie /v1/chat/completions");
  assert.equal(chatReq.headers["x-magpie-agent"], "paco");
  assert.match(chatReq.headers["user-agent"], /^paco\//);
});


