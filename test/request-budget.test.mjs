import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { DEFAULT_SYNC_WINDOW_MS } from "../dist/extensions/dispatch/bg-bash.js";
import { createPacoRuntimeExtensions } from "../dist/extensions/runtime.js";
import requestBudgetExtension, {
  buildTurnEndImageEdits,
  computeBudget,
  createRequestBudgetExtension,
  groupsConsecutiveToolResults,
  MIB,
  reduceCanonicalContext,
  resolveEffectiveInputLimits,
} from "../dist/extensions/request-budget/index.js";
import { createMagpieProvider } from "../dist/providers/magpie.js";
import { startMagpieServer } from "./fixtures/magpie-server.mjs";

const IMG_A = Buffer.alloc(6000, 0x41).toString("base64");
const IMG_B = Buffer.alloc(6000, 0x42).toString("base64");
const IMG_C = Buffer.alloc(6000, 0x43).toString("base64");

test("bg-bash DEFAULT_SYNC_WINDOW_MS is 5 minutes (300_000 ms) globally for root and subagents", () => {
  assert.equal(DEFAULT_SYNC_WINDOW_MS, 300_000);
});

test("resolveEffectiveInputLimits honors explicit Model.inputLimits, fills documented cloud fallbacks, and skips local models", () => {
  // Explicit model declaration wins field-by-field.
  const anthropic = resolveEffectiveInputLimits({
    provider: "anthropic",
    api: "anthropic-messages",
    id: "claude-opus-5-5",
    inputLimits: { maxRequestBytes: 32 * MIB, images: { maxPerRequest: 600 } },
  });
  assert.equal(anthropic?.maxRequestBytes, 32 * MIB);
  assert.equal(anthropic?.maxImagesPerRequest, 600);
  assert.equal(anthropic?.source, "model");

  // AWS Bedrock: pi-ai declares maxPerMessage=20 without maxRequestBytes -> merged with 25 MiB fallback.
  const bedrock = resolveEffectiveInputLimits({
    provider: "amazon-bedrock",
    api: "bedrock-converse-stream",
    id: "anthropic.claude-sonnet-5",
    inputLimits: { images: { maxPerMessage: 20 } },
  });
  assert.equal(bedrock?.maxRequestBytes, 25 * MIB);
  assert.equal(bedrock?.maxImagesPerMessage, 20);
  assert.equal(bedrock?.source, "merged");
  assert.equal(groupsConsecutiveToolResults({ provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "x" }), true);

  // Google Gemini & proxy Gemini via openai-completions -> 20 MiB.
  const proxyGemini = resolveEffectiveInputLimits({
    provider: "magpie",
    api: "openai-completions",
    id: "factory/gemini-4-argon",
  });
  assert.equal(proxyGemini?.maxRequestBytes, 20 * MIB);
  assert.equal(proxyGemini?.maxImagesPerRequest, 3600);
  assert.equal(proxyGemini?.source, "fallback");

  // xAI Grok -> 10 images/req cap.
  const grok = resolveEffectiveInputLimits({
    provider: "xai",
    api: "openai-responses",
    id: "grok-4.6",
  });
  assert.equal(grok?.maxImagesPerRequest, 10);
  assert.equal(grok?.maxRequestBytes, 32 * MIB);

  // openai-codex / proxy codex -> 32 MiB (not OpenAI Files API's 512 MiB).
  const codex = resolveEffectiveInputLimits({
    provider: "openai-codex",
    api: "openai-codex-responses",
    id: "gpt-6.2-astra",
  });
  assert.equal(codex?.maxRequestBytes, 32 * MIB);

  // User models.json override wins over fallback.
  const overridden = resolveEffectiveInputLimits({
    provider: "magpie",
    api: "anthropic-messages",
    id: "auto/claude-opus-5-5",
    inputLimits: { maxRequestBytes: 128 * MIB, images: { maxPerRequest: 50 } },
  });
  assert.equal(overridden?.maxRequestBytes, 128 * MIB);
  assert.equal(overridden?.maxImagesPerRequest, 50);

  // Local models with no declared inputLimits are not capped artificially.
  assert.equal(
    resolveEffectiveInputLimits({ provider: "ollama", api: "openai-completions", id: "qwen3-coder" }),
    undefined,
  );
});

test("computeBudget clamps safety margin proportionally so legal tiny maxRequestBytes never go negative", () => {
  const tiny = computeBudget({ maxRequestBytes: 1000, source: "model" });
  assert.ok(tiny.hardBytes !== undefined && tiny.hardBytes > 0 && tiny.hardBytes < 1000);
  assert.ok(tiny.softBytes !== undefined && tiny.softBytes > 0 && tiny.softBytes <= tiny.hardBytes);

  const singleByte = computeBudget({ maxRequestBytes: 1, source: "model" });
  assert.equal(singleByte.hardBytes, 1);
  assert.equal(singleByte.softBytes, 1);
});

test("buildTurnEndImageEdits skips failed/aborted turns, ignores preview-only IDs, and distinguishes real read paths from opaque attachments", () => {
  const baseEntries = [
    {
      sourceEntry: { id: "u1", type: "message" },
      messages: [{ role: "user", content: [{ type: "image", data: IMG_A, mimeType: "image/png" }, { type: "text", text: "pasted" }] }],
    },
    {
      sourceEntry: { id: "a1", type: "message" },
      messages: [{
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_read", name: "read", arguments: { path: "frames/shot_001.png" } },
          { type: "toolCall", id: "tc_mcp", name: "mcp_frame", arguments: { path: "/videos/input.mp4" } },
        ],
      }],
    },
    {
      sourceEntry: { id: "t1", type: "message" },
      messages: [{ role: "toolResult", toolCallId: "tc_read", content: [{ type: "image", data: IMG_B, mimeType: "image/png" }] }],
    },
    {
      sourceEntry: { id: "t2", type: "message" },
      messages: [{ role: "toolResult", toolCallId: "tc_mcp", content: [{ type: "image", data: IMG_C, mimeType: "image/png" }] }],
    },
    {
      sourceEntry: { id: "preview_only", type: "custom_message" },
      messages: [{ role: "custom", content: [{ type: "image", data: IMG_A, mimeType: "image/png" }] }],
    },
    {
      sourceEntry: { id: "a2", type: "message" },
      messages: [{ role: "assistant", content: [{ type: "toolCall", id: "tc_curr", name: "read", arguments: { path: "frames/shot_002.png" } }] }],
    },
    {
      sourceEntry: { id: "t_curr", type: "message" },
      messages: [{ role: "toolResult", toolCallId: "tc_curr", content: [{ type: "image", data: IMG_A, mimeType: "image/png" }] }],
    },
  ];
  const persistedIds = new Set(["u1", "a1", "t1", "t2", "a2", "t_curr"]);
  const budget = computeBudget({ maxRequestBytes: 12_000, source: "model" });

  // Failed/aborted turn MUST NOT strip images before retry.
  for (const outcome of ["error", "aborted"]) {
    const res = buildTurnEndImageEdits(
      {
        type: "turn_end",
        turnIndex: 1,
        outcome,
        message: baseEntries[5].messages[0],
        toolResults: baseEntries[6].messages,
        messageEntryId: "a2",
        toolResultEntryIds: ["t_curr"],
        entries: [],
        continue: true,
        context: { contextEntries: baseEntries, contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
      },
      persistedIds,
      budget,
    );
    assert.equal(res.drafts.length, 0, `outcome=${outcome} must not emit edits`);
  }

  // Completed turn replaces all seen persisted images, skips preview_only and t_curr,
  // and only emits `re-read` for genuine `read` tool provenance.
  const res = buildTurnEndImageEdits(
    {
      type: "turn_end",
      turnIndex: 1,
      outcome: "completed",
      message: baseEntries[5].messages[0],
      toolResults: baseEntries[6].messages,
      messageEntryId: "a2",
      toolResultEntryIds: ["t_curr"],
      entries: [],
      continue: true,
      context: { contextEntries: baseEntries, contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
    },
    persistedIds,
    budget,
  );
  assert.deepEqual(res.drafts.map((d) => d.targetId), ["u1", "t1", "t2"]);
  assert.equal(res.removedImages, 3);
  assert.equal(res.drafts[0].replacement.content[0].text, "[image omitted to stay within provider request budget]");
  assert.equal(res.drafts[0].replacement.content[1].text, "pasted");
  assert.equal(res.drafts[1].replacement.content[0].text, "[image omitted: frames/shot_001.png — re-read if needed]");
  assert.equal(res.drafts[2].replacement.content[0].text, "[image omitted to stay within provider request budget]");
});

test("reduceCanonicalContext enforces Bedrock parallel toolResult grouping (2x12=24 -> 20) and trims pure-text mega-bursts", () => {
  const makeImgs = (n) => Array.from({ length: n }, () => ({ type: "image", data: "AAAA", mimeType: "image/png" }));
  const bedrockMessages = [
    { role: "user", content: "inspect frames" },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.png" } },
        { type: "toolCall", id: "tc2", name: "read", arguments: { path: "b.png" } },
      ],
    },
    { role: "toolResult", toolCallId: "tc1", content: makeImgs(12) },
    { role: "toolResult", toolCallId: "tc2", content: makeImgs(12) },
  ];
  const bedrockBudget = computeBudget({ maxImagesPerMessage: 20, source: "model" });
  const grouped = reduceCanonicalContext(bedrockMessages, bedrockBudget, { groupToolResults: true });
  assert.equal(grouped.changed, true);
  assert.equal(grouped.stats.removedUnreadImages, 4);
  const remainingImages = grouped.messages
    .filter((m) => m.role === "toolResult")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "image").length;
  assert.equal(remainingImages, 20);

  // Pure-text mega-burst (including CJK UTF-8) exceeding hardBytes truncates toolResult cleanly
  // without splitting multi-byte UTF-8 characters and preserves toolCallId + head/tail.
  const huge = `HEAD_MARKER_${"中文日志内容".repeat(4_000)}_TAIL_MARKER`;
  const textMessages = [
    { role: "user", content: "run" },
    { role: "assistant", content: [{ type: "toolCall", id: "tc_big", name: "bash", arguments: { command: "dump" } }] },
    { role: "toolResult", toolCallId: "tc_big", toolName: "bash", isError: false, content: [{ type: "text", text: huge }] },
  ];
  const tightBudget = computeBudget({ maxRequestBytes: 10_000, source: "model" });
  const trimmed = reduceCanonicalContext(textMessages, tightBudget);
  assert.equal(trimmed.changed, true);
  assert.equal(trimmed.stats.truncatedToolResults, 1);
  assert.ok(trimmed.stats.bytesAfter <= tightBudget.hardBytes);
  const outText = trimmed.messages[2].content[0].text;
  assert.equal(trimmed.messages[2].toolCallId, "tc_big");
  assert.equal(outText.includes("\uFFFD"), false, "UTF-8 truncation must not emit replacement characters");
  assert.match(outText, /^HEAD_MARKER_/);
  assert.match(outText, /omitted to stay within provider request size limit/);
  assert.match(outText, /_TAIL_MARKER$/);
});

test("standalone native Pi extension works end-to-end: preserves earlier turn_end drafts, persists context_edit on disk reopen, and honors session_before_compact veto on agent_settled", async (t) => {
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-req-budget-e2e-"));
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const seenBodies = [];
  let turn = 0;
  server.state.inferenceHandler = (_req, res, body) => {
    seenBodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    turn += 1;
    if (turn === 1) {
      const events = [
        { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 20 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tc1", name: "read", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "frames/f1.png" }) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
        { type: "message_stop" },
      ];
      return res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    }
    if (turn === 2) {
      const events = [
        { type: "message_start", message: { id: "m2", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 120, output_tokens: 20 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tc2", name: "read", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "frames/f2.png" }) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
        { type: "message_stop" },
      ];
      return res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    }
    const events = [
      { type: "message_start", message: { id: "m3", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 150, output_tokens: 15 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ALL_GOOD" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } },
      { type: "message_stop" },
    ];
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  };

  const sessionPath = join(dir, "session.jsonl");
  const settingsManager = SettingsManager.inMemory({ images: { autoResize: false }, compaction: { keepRecentTokens: 50 } });
  const sessionManager = SessionManager.open(sessionPath, dir, dir);
  let beforeCompactSawVeto = 0;
  let resolveVeto;
  const vetoObserved = new Promise((resolve) => {
    resolveVeto = resolve;
  });

  // Verify default export exists as a standalone Pi extension function.
  assert.equal(typeof requestBudgetExtension, "function");

  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.registerProvider(createMagpieProvider(server.baseUrl));
        pi.registerTool({
          name: "read",
          label: "read",
          description: "Test read returning an image",
          parameters: Type.Object({ path: Type.String() }),
          async execute(_id, params) {
            const data = params.path.includes("f1") ? IMG_A : IMG_B;
            return { content: [{ type: "image", data, mimeType: "image/png" }, { type: "text", text: "L".repeat(7500) }], details: {} };
          },
        });
        // Earlier turn_end handler (like dispatch notify-ledger) whose draft MUST NOT be erased!
        pi.on("turn_end", (event) => ({
          entries: [...event.entries, { type: "custom", customType: "earlier-ext", data: { turn: event.turnIndex } }],
          continue: event.continue,
        }));
        // Extension compaction veto (like StoryForge memory guard) MUST be respected on agent_settled!
        pi.on("session_before_compact", () => {
          beforeCompactSawVeto += 1;
          resolveVeto();
          return { cancel: true };
        });
      },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 38_000, source: "model" }),
        softByteRatio: 0.6,
        minReclaimableRatio: 0.1,
      }),
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    resourceLoader: loader,
    sessionManager,
    settingsManager,
  });
  await session.modelRuntime.refresh({ allowNetwork: true });
  const claude = session.modelRuntime.getModel("magpie", "claude/claude-opus-test");
  await session.setModel(claude);

  await session.prompt("check two frames");
  await vetoObserved;

  assert.equal(seenBodies.length, 3, "all 3 turns completed without abort");
  const body2 = JSON.stringify(seenBodies[1]);
  const body3 = JSON.stringify(seenBodies[2]);
  assert.ok(body2.includes(IMG_A), "turn 2 received unread f1.png");
  assert.ok(!body3.includes(IMG_A), "turn 3 replaced seen f1.png");
  assert.ok(body3.includes("[image omitted: frames/f1.png — re-read if needed]"), "turn 3 has path placeholder for f1.png");
  assert.ok(body3.includes(IMG_B), "turn 3 kept unread f2.png");

  // Earlier extension's custom drafts were preserved on EVERY turn!
  const customEntries = sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === "earlier-ext");
  assert.equal(customEntries.length, 3, "earlier turn_end handler drafts must not be overwritten");

  // Disk reopen preserves persistent context_edit placeholder!
  const reopened = SessionManager.open(sessionPath, dir, dir);
  const reopenedStr = JSON.stringify(reopened.buildSessionProjection().messages);
  assert.ok(reopenedStr.includes("[image omitted: frames/f1.png — re-read if needed]"));

  // agent_settled compaction honored Pi's real lifecycle (`session_before_compact` veto was called and prevented commit).
  assert.ok(beforeCompactSawVeto >= 1, "agent_settled compaction went through session_before_compact");
  const compactions = sessionManager.getBranch().filter((e) => e.type === "compaction");
  assert.equal(compactions.length, 0, "vetoed compaction must not persist a compaction checkpoint");
});

test("agent_settled uses projected context so clearing seen images avoids spurious compaction", async (t) => {
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-req-budget-proj-"));
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  let turn = 0;
  server.state.inferenceHandler = (_req, res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    turn += 1;
    if (turn === 1) {
      const events = [
        { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 20 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tc1", name: "read", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "frames/f1.png" }) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
        { type: "message_stop" },
      ];
      return res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    }
    const events = [
      { type: "message_start", message: { id: "m2", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 120, output_tokens: 15 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "DONE" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } },
      { type: "message_stop" },
    ];
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  };

  const settingsManager = SettingsManager.inMemory({ images: { autoResize: false }, compaction: { keepRecentTokens: 50 } });
  const sessionManager = SessionManager.inMemory(dir);
  let compactTriggered = 0;

  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.registerProvider(createMagpieProvider(server.baseUrl));
        pi.registerTool({
          name: "read",
          label: "read",
          description: "Test read returning an image with tiny text",
          parameters: Type.Object({ path: Type.String() }),
          async execute() {
            return { content: [{ type: "image", data: IMG_A, mimeType: "image/png" }, { type: "text", text: "ok" }], details: {} };
          },
        });
        pi.on("session_before_compact", () => {
          compactTriggered += 1;
          return { cancel: true };
        });
      },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 22_000, source: "model" }),
        softByteRatio: 0.7,
        minReclaimableRatio: 0.1,
      }),
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    resourceLoader: loader,
    sessionManager,
    settingsManager,
  });
  await session.modelRuntime.refresh({ allowNetwork: true });
  const claude = session.modelRuntime.getModel("magpie", "claude/claude-opus-test");
  await session.setModel(claude);

  await session.prompt("check one frame");
  // Flush any immediate async callbacks scheduled during agent_settled.
  await new Promise((resolve) => setImmediate(resolve));

  // Turn 2's turn_end cleared IMG_A via context_edit, dropping projected bytes well below softBytes.
  const projected = JSON.stringify(sessionManager.buildSessionProjection().messages);
  assert.ok(!projected.includes(IMG_A), "seen image was cleared in projection");
  assert.equal(compactTriggered, 0, "agent_settled must not trigger compaction once image stripping resolves pressure");
});

test("paco:runtime mounts request-budget hooks for both root and subagent roles", () => {
  const dummyAssembly = {
    globalManifest: "/tmp/paco.json",
    projectManifest: undefined,
    rules: [],
    rulesText: "",
    skills: [],
    inlineExtensions: [],
    disabledExtensions: [],
    externalExtensions: [],
    mcpServers: {},
    warnings: [],
  };
  const dummyIdentity = {
    runtime: { name: "paco", version: "0.0.0" },
    paths: { pacoHome: "/tmp/paco" },
    resources: { rules: [], skills: [], extensions: [] },
  };
  for (const role of ["root", "subagent"]) {
    const { runtime } = createPacoRuntimeExtensions(dummyIdentity, dummyAssembly, () => dummyAssembly, { role });
    const events = new Set();
    runtime.factory({
      on(event) { events.add(event); },
      registerCommand() {},
    });
    assert.ok(events.has("turn_end"), `${role} mounts turn_end`);
    assert.ok(events.has("context"), `${role} mounts context`);
    assert.ok(events.has("agent_settled"), `${role} mounts agent_settled`);
  }
});
