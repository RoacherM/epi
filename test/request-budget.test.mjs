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
  imageFingerprint,
  measureConversation,
  MIB,
  reduceCanonicalContext,
  resolveEffectiveInputLimits,
} from "../dist/extensions/request-budget/index.js";
import { createMagpieProvider } from "../dist/providers/magpie.js";
import { startMagpieServer } from "./fixtures/magpie-server.mjs";

const IMG_A = Buffer.alloc(6000, 0x41).toString("base64");
const IMG_B = Buffer.alloc(6000, 0x42).toString("base64");
const IMG_C = Buffer.alloc(6000, 0x43).toString("base64");

function sseText(model, id, text) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 15 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } },
    { type: "message_stop" },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function sseToolRead(model, id, toolCallId, path) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 20 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolCallId, name: "read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path }) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

test("bg-bash DEFAULT_SYNC_WINDOW_MS is 5 minutes (300_000 ms) globally for root and subagents", () => {
  assert.equal(DEFAULT_SYNC_WINDOW_MS, 300_000);
});

test("resolveEffectiveInputLimits honors explicit Model.inputLimits, fixes Claude 4.6=600, scopes transport grouping by API, and skips unknown local providers", () => {
  const anthropic = resolveEffectiveInputLimits({
    provider: "anthropic",
    api: "anthropic-messages",
    id: "claude-opus-5-5",
    inputLimits: { maxRequestBytes: 32 * MIB, images: { maxPerRequest: 600 } },
  });
  assert.equal(anthropic?.maxRequestBytes, 32 * MIB);
  assert.equal(anthropic?.maxImagesPerRequest, 600);
  assert.equal(anthropic?.source, "model");

  // Claude 4.6 gets 600 images (both hyphen and OpenRouter dot notation) while Claude 4.5 gets 100.
  const claude46 = resolveEffectiveInputLimits({
    provider: "magpie",
    api: "anthropic-messages",
    id: "claude/claude-opus-4-6",
  });
  assert.equal(claude46?.maxImagesPerRequest, 600);
  const openRouterClaude46 = resolveEffectiveInputLimits({
    provider: "openrouter",
    api: "openai-completions",
    id: "anthropic/claude-opus-4.6",
  });
  assert.equal(openRouterClaude46?.maxImagesPerRequest, 600);
  const claude45 = resolveEffectiveInputLimits({
    provider: "magpie",
    api: "anthropic-messages",
    id: "claude/claude-sonnet-4-5",
  });
  assert.equal(claude45?.maxImagesPerRequest, 100);

  // Virtual models (`api: "pi-virtual"`) never get guessed by alias name without explicit inputLimits.
  assert.equal(
    resolveEffectiveInputLimits({ provider: "routing", api: "pi-virtual", id: "claude-opus-4-6" }),
    undefined,
  );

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

  // Transport-based grouping: Bedrock, Anthropic, Gemini 3+ group; Gemini 2.x and OpenAI Completions do NOT.
  assert.equal(groupsConsecutiveToolResults({ provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "x" }), true);
  assert.equal(groupsConsecutiveToolResults({ provider: "google", api: "google-generative-ai", id: "gemini-3-flash-preview" }), true);
  assert.equal(groupsConsecutiveToolResults({ provider: "google-vertex", api: "google-vertex", id: "gemini-3-pro" }), true);
  assert.equal(groupsConsecutiveToolResults({ provider: "google", api: "google-generative-ai", id: "gemini-2.5-flash" }), false);
  assert.equal(groupsConsecutiveToolResults({ provider: "google-vertex", api: "google-vertex", id: "gemini-2.0-flash" }), false);
  assert.equal(groupsConsecutiveToolResults({ provider: "openrouter", api: "openai-completions", id: "anthropic/claude-opus-4-6" }), false);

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
  const grok = resolveEffectiveInputLimits({ provider: "xai", api: "openai-responses", id: "grok-4.6" });
  assert.equal(grok?.maxImagesPerRequest, 10);
  assert.equal(grok?.maxRequestBytes, 32 * MIB);

  // openai-codex -> 32 MiB.
  const codex = resolveEffectiveInputLimits({ provider: "openai-codex", api: "openai-codex-responses", id: "gpt-6.2-astra" });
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

  // Local and custom unknown providers (even with gpt- names) are NOT capped artificially.
  assert.equal(
    resolveEffectiveInputLimits({ provider: "ollama", api: "openai-completions", id: "qwen3-coder" }),
    undefined,
  );
  assert.equal(
    resolveEffectiveInputLimits({ provider: "corp-ollama", api: "openai-completions", id: "gpt-oss-20b" }),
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

test("measureConversation accounts for system sections, compactionSummary, branchSummary, bashExecution, and avoids double-counting projected system messages", () => {
  const big = "A".repeat(100_000);
  const measured = measureConversation([
    { role: "system", content: "", sections: { custom: "S".repeat(5_000) } },
    { role: "compactionSummary", summary: big, tokensBefore: 1000, timestamp: 1 },
    { role: "branchSummary", summary: "B".repeat(20_000), fromId: "x", timestamp: 2 },
    { role: "bashExecution", command: "echo hi", output: big, exitCode: 0, cancelled: false, truncated: false, timestamp: 3 },
    { role: "bashExecution", command: "secret", output: big, exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 4 },
  ], { systemPromptBytes: 5_000, toolSchemaBytes: 1_000 });
  // Includes 5k system sections (counted ONCE, not twice, and never 96B) + 100k compaction + 20k branch + 100k bash.
  assert.ok(measured.totalBytes > 225_000 && measured.totalBytes < 260_000, `unexpected totalBytes=${measured.totalBytes}`);

  const largeSections = measureConversation([
    { role: "system", content: "", sections: { custom: "X".repeat(200_000) } },
  ]);
  assert.ok(largeSections.totalBytes > 200_000, `system sections must be measured, got ${largeSections.totalBytes}`);
});

test("buildTurnEndImageEdits skips failed/aborted turns, missing messageEntryId, undelivered images, preview-only IDs, and distinguishes real read paths", () => {
  const baseEntries = [
    {
      sourceEntry: { id: "u1", type: "message" },
      messages: [{ role: "user", content: [{ type: "image", data: IMG_A, mimeType: "image/png" }, { type: "image", data: IMG_C, mimeType: "image/png" }, { type: "text", text: "pasted" }] }],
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

  // Failed/aborted turn or missing messageEntryId MUST NOT emit edits.
  for (const [outcome, messageEntryId] of [["error", "a2"], ["aborted", "a2"], ["completed", "nonexistent"]]) {
    const res = buildTurnEndImageEdits(
      {
        type: "turn_end",
        turnIndex: 1,
        outcome,
        message: baseEntries[5].messages[0],
        toolResults: baseEntries[6].messages,
        messageEntryId,
        toolResultEntryIds: ["t_curr"],
        entries: [],
        continue: true,
        context: { contextEntries: baseEntries, contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
      },
      persistedIds,
      budget,
    );
    assert.equal(res.drafts.length, 0, `outcome=${outcome}, id=${messageEntryId} must not emit edits`);
  }

  // Completed turn ONLY replaces positively confirmed delivered images (IMG_A and IMG_B),
  // preserving undelivered IMG_C across turns, skipping preview_only and t_curr, and only emitting
  // `re-read` for genuine single-image `read`.
  const delivered = new Set([
    imageFingerprint({ type: "image", data: IMG_A, mimeType: "image/png" }),
    imageFingerprint({ type: "image", data: IMG_B, mimeType: "image/png" }),
  ]);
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
    { deliveredFingerprints: delivered },
  );
  assert.deepEqual(res.drafts.map((d) => d.targetId), ["u1", "t1"]);
  assert.equal(res.removedImages, 2);
  assert.equal(res.drafts[0].replacement.content[0].text, "[image omitted to stay within provider request budget]");
  assert.equal(res.drafts[0].replacement.content[1].type, "image", "undelivered image must not be persistently erased");
  assert.equal(res.drafts[0].replacement.content[2].text, "pasted");
  assert.equal(res.drafts[1].replacement.content[0].text, "[image omitted: frames/shot_001.png — re-read if needed]");
});

test("reduceCanonicalContext keeps legal image count (1 of 2), trims logs before unread images, honors exact marker-inclusive bytes, groups Gemini/Bedrock parallel toolResults, and skips error assistants", () => {
  const makeImgs = (n) => Array.from({ length: n }, (_, i) => ({
    type: "image",
    data: Buffer.alloc(64, 0x41 + (i % 26)).toString("base64"),
    mimeType: "image/png",
  }));

  // 1. maxPerRequest=1 with 2 images in ONE user message drops ONLY 1 image and keeps 1 (NOT 0!).
  const twoImgs = [{ role: "user", content: [...makeImgs(2), { type: "text", text: "count" }] }];
  const oneCap = computeBudget({ maxImagesPerRequest: 1, source: "model" });
  const keepOne = reduceCanonicalContext(twoImgs, oneCap);
  assert.equal(keepOne.changed, true);
  assert.equal(keepOne.stillOverHardLimit, false);
  assert.equal(keepOne.stats.removedUnreadImages, 1);
  assert.equal(keepOne.messages[0].content.filter((b) => b.type === "image").length, 1);
  assert.equal(keepOne.undeliveredFingerprints.size, 1);

  // 2. Single message with 21 images under maxPerRequest=20 drops ONLY 1 image (keeps 20).
  const twentyOne = [{ role: "user", content: makeImgs(21) }];
  const twentyCap = computeBudget({ maxImagesPerRequest: 20, source: "model" });
  const keepTwenty = reduceCanonicalContext(twentyOne, twentyCap);
  assert.equal(keepTwenty.stats.removedUnreadImages, 1);
  assert.equal(keepTwenty.messages[0].content.filter((b) => b.type === "image").length, 20);

  // 3. Mixed message (1 new image + huge log): truncates log FIRST and preserves the new image!
  const mixed = [
    { role: "user", content: "inspect" },
    { role: "assistant", content: [{ type: "toolCall", id: "tc_mix", name: "bash", arguments: { command: "dump" } }] },
    {
      role: "toolResult",
      toolCallId: "tc_mix",
      content: [
        { type: "image", data: Buffer.alloc(500, 0x50).toString("base64"), mimeType: "image/png" },
        { type: "text", text: `START_${"L".repeat(8_000)}_END` },
      ],
    },
  ];
  const mixedBudget = computeBudget({ maxRequestBytes: 4_500, source: "model" });
  const mixedRes = reduceCanonicalContext(mixed, mixedBudget);
  assert.equal(mixedRes.changed, true);
  assert.equal(mixedRes.stillOverHardLimit, false);
  assert.equal(mixedRes.stats.truncatedToolResults, 1);
  assert.equal(mixedRes.stats.removedUnreadImages, 0, "new image must be preserved when trimming logs suffices");
  assert.equal(mixedRes.messages[2].content[0].type, "image");

  // 4. Exact marker-inclusive truncation: 2000B text exceeding hardBytes by 200B and by 123B BOTH fit <= hardBytes!
  const twoK = [
    { role: "user", content: "run" },
    { role: "assistant", content: [{ type: "toolCall", id: "tc_2k", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "tc_2k", content: [{ type: "text", text: "x".repeat(2_000) }] },
  ];
  const baseBytes = measureConversation(twoK).totalBytes;
  for (const overshoot of [200, 123]) {
    const hardBytes = baseBytes - overshoot;
    const res = reduceCanonicalContext(twoK, { maxRequestBytes: hardBytes + 100, hardBytes, softBytes: hardBytes });
    assert.equal(res.changed, true, `overshoot=${overshoot} must trim`);
    assert.equal(res.stillOverHardLimit, false, `overshoot=${overshoot} must satisfy hardBytes`);
    assert.ok(res.stats.bytesAfter <= hardBytes, `overshoot=${overshoot}: ${res.stats.bytesAfter} > ${hardBytes}`);
  }

  // 5. Gemini & Bedrock parallel toolResult grouping (2x12=24 -> 20) even across excludeFromContext bashExecution.
  const parallel = [
    { role: "user", content: "inspect frames" },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.png" } },
        { type: "toolCall", id: "tc2", name: "read", arguments: { path: "b.png" } },
      ],
    },
    { role: "toolResult", toolCallId: "tc1", content: makeImgs(12) },
    { role: "bashExecution", command: "ls", output: "ok", exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 1 },
    { role: "toolResult", toolCallId: "tc2", content: makeImgs(12) },
  ];
  const perMsgBudget = computeBudget({ maxImagesPerMessage: 20, source: "model" });
  const grouped = reduceCanonicalContext(parallel, perMsgBudget, { groupToolResults: true });
  assert.equal(grouped.changed, true);
  assert.equal(grouped.stats.removedUnreadImages, 4);
  const remainingImages = grouped.messages
    .filter((m) => m.role === "toolResult")
    .flatMap((m) => m.content)
    .filter((b) => b.type === "image").length;
  assert.equal(remainingImages, 20);

  // 6. CJK UTF-8 clean truncation (no U+FFFD replacement chars).
  const cjk = [
    { role: "user", content: "run" },
    { role: "assistant", content: [{ type: "toolCall", id: "tc_cjk", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "tc_cjk", content: [{ type: "text", text: `HEAD_${"中文日志内容".repeat(4_000)}_TAIL` }] },
  ];
  const cjkTrimmed = reduceCanonicalContext(cjk, computeBudget({ maxRequestBytes: 10_000, source: "model" }));
  assert.equal(cjkTrimmed.messages[2].content[0].text.includes("\uFFFD"), false);
  assert.match(cjkTrimmed.messages[2].content[0].text, /^HEAD_/);
  assert.match(cjkTrimmed.messages[2].content[0].text, /_TAIL$/);

  // 7. Error/aborted assistant in history MUST NOT mark preceding user attachment as "seen".
  const afterError = [
    { role: "user", content: [{ type: "image", data: IMG_A, mimeType: "image/png" }] },
    { role: "assistant", stopReason: "error", content: [] },
  ];
  const errRes = reduceCanonicalContext(afterError, computeBudget({ maxRequestBytes: 4_000, source: "model" }));
  assert.equal(errRes.stats.removedSeenImages, 0, "failed assistant must not cause prior attachment to be classified as seen");
  assert.equal(errRes.stats.removedUnreadImages, 1);

  // 8. Pure user mega-prompt with no removable items flags stillOverHardLimit=true.
  const pureUser = [{ role: "user", content: "z".repeat(32_000) }];
  const overRes = reduceCanonicalContext(pureUser, computeBudget({ maxRequestBytes: 12_000, source: "model" }));
  assert.equal(overRes.changed, false);
  assert.equal(overRes.stillOverHardLimit, true);
});

test("standalone native Pi extension works end-to-end: preserves turn_end drafts, persists context_edit, serializes slow compaction before prompt() returns, and allows an immediate next prompt()", async (t) => {
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-req-budget-e2e-"));
  let releaseSlowHook = () => {};
  t.after(async () => {
    releaseSlowHook();
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const seenBodies = [];
  let turn = 0;
  server.state.inferenceHandler = (_req, res, body) => {
    seenBodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    turn += 1;
    if (turn === 1) return res.end(sseToolRead(body.model, "m1", "tc1", "frames/f1.png"));
    if (turn === 2) return res.end(sseToolRead(body.model, "m2", "tc2", "frames/f2.png"));
    if (turn === 3) return res.end(sseText(body.model, "m3", "ALL_GOOD"));
    if (turn === 4) return res.end(sseText(body.model, "m4", "SECOND_PROMPT_OK"));
    return res.end(sseText(body.model, "m5", "THIRD_PROMPT_OK"));
  };

  const sessionPath = join(dir, "session.jsonl");
  const settingsManager = SettingsManager.inMemory({ images: { autoResize: false }, compaction: { keepRecentTokens: 50 } });
  const sessionManager = SessionManager.open(sessionPath, dir, dir);

  let beforeCompactCount = 0;
  let markHookEntered;
  const hookEntered = new Promise((resolve) => { markHookEntered = resolve; });
  const slowHookGate = new Promise((resolve) => { releaseSlowHook = resolve; });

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
        pi.on("turn_end", (event) => ({
          entries: [...event.entries, { type: "custom", customType: "earlier-ext", data: { turn: event.turnIndex } }],
          continue: event.continue,
        }));
        // Controllable slow veto hook: proves prompt() waits for compaction lifecycle before returning!
        pi.on("session_before_compact", async () => {
          beforeCompactCount += 1;
          markHookEntered();
          await slowHookGate;
          return { cancel: true };
        });
      },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 38_000, source: "model" }),
        softByteRatio: 0.55,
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
  await session.setModel(session.modelRuntime.getModel("magpie", "claude/claude-opus-test"));

  // First user prompt (with tool calls): NO prior user turn to compact yet -> 0 compaction_start.
  await session.prompt("check two frames");
  assert.equal(beforeCompactCount, 0, "single user interaction with tool calls must not trigger settle compaction");

  // Second user prompt: prior turn now has reclaimable history -> triggers serialized slow compaction!
  let secondPromptResolved = false;
  const secondPrompt = session.prompt("follow-up with prior history").then(() => { secondPromptResolved = true; });
  await Promise.race([
    hookEntered,
    secondPrompt.then(() => { throw new Error("secondPrompt resolved before session_before_compact fired"); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for slow compaction hook")), 5_000).unref()),
  ]);
  assert.equal(secondPromptResolved, false, "prompt() MUST NOT return while agent_settled compaction is still running");
  assert.equal(session.isCompacting, true);
  releaseSlowHook();
  await secondPrompt;
  assert.equal(session.isCompacting, false, "compaction must be fully cleared when prompt() returns");

  // Immediate third prompt() MUST succeed without 'Cannot submit a prompt while compaction is in progress'.
  await session.prompt("third prompt immediately after settle");
  assert.equal(seenBodies.length, 5);

  const body2 = JSON.stringify(seenBodies[1]);
  const body3 = JSON.stringify(seenBodies[2]);
  assert.ok(body2.includes(IMG_A), "turn 2 received unread f1.png");
  assert.ok(!body3.includes(IMG_A), "turn 3 replaced seen f1.png");
  assert.ok(body3.includes("[image omitted: frames/f1.png — re-read if needed]"), "turn 3 has path placeholder for f1.png");
  assert.ok(body3.includes(IMG_B), "turn 3 kept unread f2.png");

  const customEntries = sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === "earlier-ext");
  assert.equal(customEntries.length, 5, "earlier turn_end drafts preserved across all turns");

  const reopened = SessionManager.open(sessionPath, dir, dir);
  assert.ok(JSON.stringify(reopened.buildSessionProjection().messages).includes("[image omitted: frames/f1.png — re-read if needed]"));

  assert.equal(beforeCompactCount, 2, "compaction triggered cleanly on settle after prior turns exist and respected veto");
  assert.equal(sessionManager.getBranch().filter((e) => e.type === "compaction").length, 0);
  session.dispose();
});

test("undelivered image A survives across two consecutive turns and disk reopens under maxPerRequest=1, and headless overflow emits observable warning", async (t) => {
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-req-budget-undeliv-"));
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const seenBodies = [];
  server.state.inferenceHandler = (_req, res, body) => {
    seenBodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseText(body.model, `m_${seenBodies.length}`, "OK"));
  };

  const sessionPath = join(dir, "session.jsonl");
  const settingsManager = SettingsManager.inMemory({ images: { autoResize: false }, compaction: { enabled: false } });
  const sessionManager = SessionManager.open(sessionPath, dir, dir);
  const warnings = [];

  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => { pi.registerProvider(createMagpieProvider(server.baseUrl)); },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 18_000, maxImagesPerRequest: 1, source: "model" }),
        onNotice: (msg, level) => { if (level === "warning") warnings.push(msg); },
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
  await session.setModel(session.modelRuntime.getModel("magpie", "claude/claude-opus-test"));

  // Turn 1: submit A and B under maxPerRequest=1 -> HTTP sends ONLY B; reopen preserves undelivered A!
  await session.prompt("turn 1", {
    images: [
      { type: "image", data: IMG_A, mimeType: "image/png" },
      { type: "image", data: IMG_B, mimeType: "image/png" },
    ],
  });
  const body1 = JSON.stringify(seenBodies[0]);
  assert.ok(!body1.includes(IMG_A), "turn 1 omitted A to stay within maxPerRequest=1");
  assert.ok(body1.includes(IMG_B), "turn 1 delivered B");
  const reopen1 = JSON.stringify(SessionManager.open(sessionPath, dir, dir).buildSessionProjection().messages);
  assert.ok(reopen1.includes(IMG_A), "reopen after turn 1 preserves undelivered A");
  assert.ok(!reopen1.includes(IMG_B), "reopen after turn 1 cleared delivered B");

  // Turn 2: submit C -> HTTP sends ONLY C; reopen MUST STILL preserve undelivered A!
  await session.prompt("turn 2", {
    images: [{ type: "image", data: IMG_C, mimeType: "image/png" }],
  });
  const body2 = JSON.stringify(seenBodies[1]);
  assert.ok(!body2.includes(IMG_A), "turn 2 did not send A");
  assert.ok(body2.includes(IMG_C), "turn 2 delivered C");
  const reopen2 = JSON.stringify(SessionManager.open(sessionPath, dir, dir).buildSessionProjection().messages);
  assert.ok(reopen2.includes(IMG_A), "reopen after turn 2 MUST STILL preserve never-delivered A");
  assert.ok(!reopen2.includes(IMG_C), "reopen after turn 2 cleared delivered C");

  // Turn 3: un-reducible 30KB pure user prompt still emits observable warning in headless mode!
  const beforeWarnings = warnings.length;
  await session.prompt("Q".repeat(30_000));
  assert.ok(warnings.length > beforeWarnings, "headless overflow must emit warning notice");
  assert.match(warnings[warnings.length - 1], /exceeds provider budget/);
  session.dispose();
});

test("imageFingerprint uses full SHA-256 (same-size/same-header images never collide) and downstream context filter prevents false turn_end erasure", async (t) => {
  // Two identical-length base64 payloads with identical 64-byte head and tail, differing only in middle.
  const head = "A".repeat(80);
  const tail = "Z".repeat(80);
  const imgRed = `${head}${"R".repeat(200)}${tail}`;
  const imgGreen = `${head}${"G".repeat(200)}${tail}`;
  assert.notEqual(
    imageFingerprint({ type: "image", data: imgRed, mimeType: "image/png" }),
    imageFingerprint({ type: "image", data: imgGreen, mimeType: "image/png" }),
    "SHA-256 fingerprint must distinguish identical-length images with matching head/tail",
  );

  // Downstream context handler strips an image after request-budget runs -> turn_end must NOT erase it.
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-req-budget-downstream-"));
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  server.state.inferenceHandler = (_req, res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseText(body.model, "m_ds", "OK"));
  };
  const sessionPath = join(dir, "session.jsonl");
  const settingsManager = SettingsManager.inMemory({ images: { autoResize: false }, compaction: { enabled: false } });
  const sessionManager = SessionManager.open(sessionPath, dir, dir);
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => { pi.registerProvider(createMagpieProvider(server.baseUrl)); },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 4_000, maxImagesPerRequest: 10, source: "model" }),
      }),
      // Registered AFTER request-budget: strips all images before context_with_system.
      (pi) => {
        pi.on("context", (event) => ({
          messages: event.messages.map((m) => (
            Array.isArray(m.content)
              ? { ...m, content: m.content.filter((b) => b.type !== "image") }
              : m
          )),
        }));
      },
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
  await session.setModel(session.modelRuntime.getModel("magpie", "claude/claude-opus-test"));

  await session.prompt("filtered downstream", {
    images: [{ type: "image", data: IMG_A, mimeType: "image/png" }],
  });
  const edits = sessionManager.getBranch().filter((e) => e.type === "context_edit");
  assert.equal(edits.length, 0, "downstream-filtered image must not be persistently erased by turn_end");
  const reopened = JSON.stringify(SessionManager.open(sessionPath, dir, dir).buildSessionProjection().messages);
  assert.ok(reopened.includes(IMG_A), "original image remains intact in reopened projection");
  session.dispose();
});

test("agent_settled respects compaction.enabled=false, skips single-turn zero-reclaimable spikes, and avoids spurious compaction after image cleanup", async (t) => {
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-req-budget-settle-"));
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  server.state.inferenceHandler = (_req, res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseText(body.model, "m_ok", "OK"));
  };

  // Case A: compaction.enabled = false MUST NOT trigger compaction even with huge multi-turn text.
  const disabledSettings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 0 } });
  const disabledSm = SessionManager.inMemory(dir);
  let disabledCompacts = 0;
  const loaderA = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: disabledSettings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.registerProvider(createMagpieProvider(server.baseUrl));
        pi.on("session_before_compact", () => {
          disabledCompacts += 1;
          return { cancel: true };
        });
      },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 12_000, source: "model" }),
        softByteRatio: 0.5,
        minReclaimableRatio: 0.1,
      }),
    ],
  });
  await loaderA.reload();
  const { session: sA } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    resourceLoader: loaderA,
    sessionManager: disabledSm,
    settingsManager: disabledSettings,
  });
  await sA.modelRuntime.refresh({ allowNetwork: true });
  await sA.setModel(sA.modelRuntime.getModel("magpie", "claude/claude-opus-test"));
  await sA.prompt("x".repeat(8_000));
  await sA.prompt("y".repeat(8_000));
  assert.equal(disabledCompacts, 0, "compaction.enabled=false must prevent settle compaction");
  sA.dispose();

  // Case B: single-turn giant prompt with ZERO older reclaimable history must NOT trigger compaction.
  const enabledSettings = SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 0 } });
  const singleTurnSm = SessionManager.inMemory(dir);
  let singleTurnCompacts = 0;
  const loaderB = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: enabledSettings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.registerProvider(createMagpieProvider(server.baseUrl));
        pi.on("session_before_compact", () => {
          singleTurnCompacts += 1;
          return { cancel: true };
        });
      },
      createRequestBudgetExtension({
        resolveLimits: () => ({ maxRequestBytes: 12_000, source: "model" }),
        softByteRatio: 0.5,
        minReclaimableRatio: 0.1,
      }),
    ],
  });
  await loaderB.reload();
  const { session: sB } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    resourceLoader: loaderB,
    sessionManager: singleTurnSm,
    settingsManager: enabledSettings,
  });
  await sB.modelRuntime.refresh({ allowNetwork: true });
  await sB.setModel(sB.modelRuntime.getModel("magpie", "claude/claude-opus-test"));
  await sB.prompt("z".repeat(20_000));
  assert.equal(singleTurnCompacts, 0, "single-turn spike with no older history must not trigger settle compaction");
  sB.dispose();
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
