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

import { MAX_TASK_TIMEOUT_SECONDS } from "../dist/extensions/dispatch/agents.js";
import { bgHeartbeatNotice, BgProcessRuntime } from "../dist/extensions/dispatch/bg-bash.js";
import {
  findLatestCompactionCheckpointId,
  hasCompactionSnapshotMessage,
  jobHeartbeatNotice,
  normalizeHeartbeatIntervalMs,
  shouldForceCacheWarm,
} from "../dist/extensions/dispatch/heartbeat.js";
import { DrainBarrier, NotificationGate, NotificationLedger } from "../dist/extensions/dispatch/notify-ledger.js";
import { DispatchRegistry } from "../dist/extensions/dispatch/registry.js";
import { DispatchRuntime } from "../dist/extensions/dispatch/runtime.js";
import { DISPATCH_IN_FLIGHT_TYPE } from "../dist/extensions/dispatch/types.js";
import { armAbsoluteTimer } from "../dist/extensions/dispatch/worker-host.js";
import { createMagpieProvider } from "../dist/providers/magpie.js";
import { startMagpieServer } from "./fixtures/magpie-server.mjs";

function sseText(model, id, text, usage = { input_tokens: 100, output_tokens: 15 }) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: usage.output_tokens ?? 15 } },
    { type: "message_stop" },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function sseToolCall(model, id, toolCallId, name, input) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 20 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolCallId, name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

test("armAbsoluteTimer handles MAX_TASK_TIMEOUT_SECONDS + grace without 32-bit overflow, and DrainBarrier does not truncate open-ended work by a shorter sibling", async () => {
  // 1. Over-32-bit deadline MUST NOT fire immediately in 1ms.
  let fired = false;
  const cancel = armAbsoluteTimer(Date.now() + MAX_TASK_TIMEOUT_SECONDS * 1000 + 2_000, () => {
    fired = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fired, false, "chunked absolute timer must not overflow 32-bit setTimeout to 1ms");
  cancel();

  // 2. Mixed finiteWork ([open-ended job, 15ms-deadline item]): DrainBarrier must NOT exit at 15ms!
  const gate = new NotificationGate();
  const ledger = new NotificationLedger({ gate, coalesceMs: 0 });
  const now = Date.now();
  let openEndedActive = true;
  const barrier = new DrainBarrier({
    sources: () => [{
      finiteWork: () => (openEndedActive
        ? [{ deadlineAt: undefined }, { deadlineAt: now + 15 }]
        : []),
      ledger,
    }],
    capMs: () => 500,
    graceMs: 0,
  });
  const started = Date.now();
  const timer = setTimeout(() => {
    openEndedActive = false;
    barrier.wake();
  }, 80);
  timer.unref();
  await barrier.drain();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 60, `DrainBarrier exited prematurely at ${elapsed}ms instead of waiting for open-ended item`);
});

test("heartbeat uses unique per-tick receipt revisions (reconcileFromBranch does not drop tick #2), defers during TUI typing, and isolates sessions", () => {
  const branch = [];
  let editorDraft = "";
  const sent = [];
  const gate = new NotificationGate();
  gate.bindPi({
    sendMessage(payload) { sent.push(payload); },
  });
  gate.onSessionStart({
    hasUI: true,
    ui: { getEditorText: () => editorDraft },
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "sess-A",
      getBranch: () => branch,
    },
  }, "startup");

  const ledger = new NotificationLedger({ gate, coalesceMs: 0 });

  // Tick 1 (run=1) flushes and is persisted on branch.
  ledger.put("job_1:hb", { text: "beat 1" }, { run: 1, lowPriority: true, originSessionId: "sess-A" });
  assert.equal(sent.length, 1);
  branch.push({ type: "custom_message", customType: ledger.customType, details: sent[0].details });
  ledger.reconcileFromBranch();
  assert.equal(ledger.has("job_1:hb"), false);

  // Tick 2 (run=2) with same coalescing slot key MUST survive reconcileFromBranch() when editor has draft!
  editorDraft = "user typing a prompt...";
  ledger.put("job_1:hb", { text: "beat 2" }, { run: 2, lowPriority: true, originSessionId: "sess-A" });
  assert.equal(sent.length, 1, "low-priority heartbeat must defer while TUI editor has non-empty draft");
  assert.equal(ledger.takeUnsentPayload(true), undefined, "agent_before_settle must not continue loop for heartbeat while TUI draft is non-empty");
  ledger.reconcileFromBranch();
  assert.equal(ledger.has("job_1:hb"), true, "tick #2 with distinct run must NOT be dropped by tick #1 receipt");

  // High-priority completion MUST still wake even while user has a draft!
  ledger.put("job_2", { text: "job_2 completed" }, { run: 1, originSessionId: "sess-A" });
  assert.equal(sent.length, 2, "critical completion notification must not be blocked by editor draft");

  // Clearing draft allows pending heartbeat to flush.
  editorDraft = "";
  ledger.flushNow();
  assert.equal(sent.length, 3);
  assert.match(sent[2].content, /beat 2/);

  // Session isolation on DispatchRegistry.
  const reg = new DispatchRegistry();
  reg.register({
    kind: "job",
    resolve: () => undefined,
    list: () => [
      { id: "job_a", kind: "job", name: "alpha", status: "running", label: "work A", active: true, finite: true, startedAt: Date.now() - 5_000, sessionId: "sess-A" },
      { id: "job_b", kind: "job", name: "beta", status: "running", label: "secret B", active: true, finite: true, startedAt: Date.now() - 5_000, sessionId: "sess-B" },
    ],
    report: () => { throw new Error("unused"); },
    wait: async () => {},
    cancel: async () => { throw new Error("unused"); },
  });
  const snapA = reg.inFlightSnapshot("sess-A") ?? "";
  assert.ok(snapA.includes("job_a (@alpha)"), "session A snapshot includes job_a");
  assert.ok(!snapA.includes("job_b") && !snapA.includes("secret B"), "session A snapshot must never leak session B");
});

test("bg-bash emits periodic heartbeats for hung and output-producing background commands, strips ANSI, skips daemons, and never clobbers real exit notifications", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "paco-bg-hb-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const heartbeats = [];
  const exits = [];
  let resolveTwoBeats;
  const twoBeatsSeen = new Promise((resolve) => { resolveTwoBeats = resolve; });

  const bg = new BgProcessRuntime({
    stateDir: () => stateDir,
    role: "root",
    sharedDaemonNames: [],
    heartbeatIntervalMs: 80,
    onHeartbeat: (job, snapshot) => {
      heartbeats.push({ id: job.id, text: bgHeartbeatNotice(job, snapshot), snapshot });
      if (heartbeats.length >= 2) resolveTwoBeats();
    },
    onExit: (job) => { exits.push(job.id); },
  });
  t.after(async () => { await bg.shutdown(); });

  // 1. Busy command with ANSI, C1 CSI (\u009b), CR, bidi override (\u202e), and >2KiB output -> stripped & strictly <= 2048 B.
  const noisy = bg.spawn({
    command: "node -e 'process.stdout.write(\"\\x1b[31m\\u009b32m\\u202e\" + \"A\".repeat(3000) + \"\\r\\n\"); setTimeout(() => { process.stdout.write(\"loop-2\\n\"); setTimeout(() => {}, 2000); }, 40);'",
    cwd: stateDir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 10, sessionId: "s1",
  });
  bg.background(noisy);

  // 2. Silent hung command -> reports 0 deltaBytes ("may be hung").
  const hung = bg.spawn({
    command: "sleep 2",
    cwd: stateDir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 10, sessionId: "s1",
  });
  bg.background(hung);

  // 3. Daemon -> MUST NOT emit heartbeats.
  const daemon = bg.spawn({
    command: "sleep 2",
    cwd: stateDir, env: process.env, stdin: true, isDaemon: true, lifetimeSeconds: undefined, sessionId: "s1",
  });
  bg.background(daemon);

  let resolveBothKinds;
  const bothKindsSeen = new Promise((resolve) => { resolveBothKinds = resolve; });
  const origHb = bg.options.onHeartbeat;
  bg.options.onHeartbeat = (job, snapshot) => {
    origHb(job, snapshot);
    const hasNoisy = heartbeats.some((h) => h.id === noisy.id && h.snapshot.deltaBytes > 0);
    const hasHung = heartbeats.some((h) => h.id === hung.id && h.snapshot.deltaBytes === 0);
    if (hasNoisy && hasHung) resolveBothKinds();
  };

  await Promise.race([
    bothKindsSeen,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for both noisy and hung bg heartbeats")), 3_000).unref()),
  ]);

  assert.equal(heartbeats.some((h) => h.id === daemon.id), false, "daemons must not emit periodic heartbeats");
  const noisyBeat = heartbeats.find((h) => h.id === noisy.id && h.snapshot.deltaBytes > 0);
  const hungBeat = heartbeats.find((h) => h.id === hung.id && h.snapshot.deltaBytes === 0);
  assert.ok(noisyBeat !== undefined, "must observe noisy bg heartbeat with positive deltaBytes");
  assert.ok(hungBeat !== undefined, "must observe hung bg heartbeat with zero deltaBytes");
  assert.ok(Buffer.byteLength(noisyBeat.snapshot.tail, "utf8") <= 2048, `tail exceeded 2048 B: ${Buffer.byteLength(noisyBeat.snapshot.tail, "utf8")}`);
  assert.equal(noisyBeat.snapshot.tail.includes("\x1b["), false, "must strip ANSI CSI");
  assert.equal(noisyBeat.snapshot.tail.includes("\u009b"), false, "must strip C1 CSI");
  assert.equal(noisyBeat.snapshot.tail.includes("\u202e"), false, "must strip bidi override");
  assert.equal(noisyBeat.snapshot.tail.includes("\r"), false, "must strip CR");
  assert.match(noisyBeat.text, /still producing output/);
  assert.match(hungBeat.text, /no new output/);

  // Exiting a command whose heartbeat already fired MUST still deliver the real exit notification!
  const short = bg.spawn({
    command: "sleep 0.14; echo FINISHED",
    cwd: stateDir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 10, sessionId: "s1",
  });
  bg.background(short);
  await short.exit;
  assert.ok(exits.includes(short.id), "real exit notification must still fire after heartbeats");
});

test("shouldForceCacheWarm overrides idle stop ONLY when active finite work exists, auto-wake is enabled, and savings >= $0.05", () => {
  // Profitable at p=1.0 ($0.345 - $0.03 = $0.315 >= $0.05) -> override to "warm".
  assert.deepEqual(
    shouldForceCacheWarm({ action: "stop", continuationProbability: 0.15, missCost: 0.345, warmCost: 0.03 }, true, true),
    { action: "warm" },
  );
  // No active finite work -> preserve Pi's decision (undefined).
  assert.equal(
    shouldForceCacheWarm({ action: "stop", continuationProbability: 0.15, missCost: 0.345, warmCost: 0.03 }, false, true),
    undefined,
  );
  // Esc silenced auto-wake -> preserve Pi's decision.
  assert.equal(
    shouldForceCacheWarm({ action: "stop", continuationProbability: 0.15, missCost: 0.345, warmCost: 0.03 }, true, false),
    undefined,
  );
  // Small prompt where missCost - warmCost < $0.05 -> do NOT burn warming money.
  assert.equal(
    shouldForceCacheWarm({ action: "stop", continuationProbability: 0.15, missCost: 0.04, warmCost: 0.01 }, true, true),
    undefined,
  );
  // Already streaming (continuationProbability === 1) or already warm -> do not interfere.
  assert.equal(
    shouldForceCacheWarm({ action: "stop", continuationProbability: 1, missCost: 0.345, warmCost: 0.03 }, true, true),
    undefined,
  );
  assert.equal(
    shouldForceCacheWarm({ action: "warm", continuationProbability: 0.15, missCost: 0.345, warmCost: 0.03 }, true, true),
    undefined,
  );
});

test("jobHeartbeatNotice reports elapsed time, last progress age, activity, and control handles without child LLM calls", () => {
  const now = 1_000_000;
  const text = jobHeartbeatNotice({
    id: "job_abcd1234",
    role: "worker",
    name: "builder",
    status: "running",
    task: "run full build",
    cwd: "/tmp",
    sessionPath: "/tmp/s.jsonl",
    createdAt: now - 610_000,
    startedAt: now - 600_000,
    lastActivityAt: now - 45_000,
    turns: 4,
    steps: 17,
    currentActivity: "bash: npm test",
    recentEvents: [],
    run: 1,
    parked: false,
    finite: 0,
  }, now);
  assert.match(text, /\[heartbeat\] job_abcd1234 \(builder\) still running \(10m elapsed, last progress 45s ago, turn 4, 17 steps, now: bash: npm test\)/);
  assert.match(text, /task_status\(\{ id: "builder" \}\)/);
  assert.match(text, /task_cancel\(\{ id: "builder" \}\)/);
});

test("dual-side post-compaction snapshot is visible on the VERY NEXT inference request after mid-tool-loop auto-compaction AND persisted once on disk", async (t) => {
  const server = await startMagpieServer();
  const dir = mkdtempSync(join(tmpdir(), "paco-compact-inflight-"));
  const runtime = new DispatchRuntime({ stateDir: join(dir, "dispatch"), heartbeatIntervalMs: 0 }, "root");
  t.after(async () => {
    await runtime.shutdown();
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const seenBodies = [];
  let reqCount = 0;
  server.state.inferenceHandler = (_req, res, body) => {
    seenBodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    reqCount += 1;
    if (reqCount === 1) return res.end(sseToolCall(body.model, "m1", "tc_big", "big_tool", {}));
    if (reqCount === 2) return res.end(sseText(body.model, "m2", "AFTER_AUTO_COMPACT"));
    return res.end(sseText(body.model, "m3", "FOLLOWUP_OK"));
  };

  const sessionPath = join(dir, "session.jsonl");
  // Mock model has contextWindow=1_000_000 -> reserveTokens=995_000 triggers threshold compaction at 5k tokens.
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 995_000, keepRecentTokens: 100 },
  });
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
      (pi) => {
        pi.registerProvider(createMagpieProvider(server.baseUrl));
        pi.registerTool({
          name: "big_tool",
          label: "big_tool",
          description: "Returns large text to trigger threshold compaction",
          parameters: Type.Object({}),
          async execute() {
            return { content: [{ type: "text", text: "X".repeat(60_000) }], details: {} };
          },
        });
        // Deterministic fast compaction summary (no LLM summarization call needed).
        pi.on("session_before_compact", (event) => ({
          compaction: {
            summary: "Compacted earlier history.",
            firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
          },
        }));
        runtime.mount(pi);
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
  await session.bindExtensions({ mode: "tui" });
  await session.modelRuntime.refresh({ allowNetwork: true });
  await session.setModel(session.modelRuntime.getModel("magpie", "claude/claude-opus-test"));

  // Start a background command owned by this session so it is in flight across compaction.
  const sid = sessionManager.getSessionId();
  const bgJob = runtime.bg.spawn({
    command: "sleep 30",
    cwd: dir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 60, sessionId: sid,
  });
  runtime.bg.background(bgJob);

  await session.prompt("trigger tool and auto-compact");
  await session.prompt("second prompt after settle");

  assert.equal(seenBodies.length, 3, "expected 3 inference requests (no extra model turn for snapshot)");
  const body1 = JSON.stringify(seenBodies[0]);
  const body2 = JSON.stringify(seenBodies[1]);
  const body3 = JSON.stringify(seenBodies[2]);
  assert.equal(body1.includes(bgJob.id), false, "turn 1 before compaction has no compaction snapshot");
  assert.equal(body2.includes(bgJob.id), true, "immediate turn 2 right after mid-loop auto-compaction MUST see active bg handle");
  assert.equal(body3.includes(bgJob.id), true, "subsequent top-level prompt sees persisted snapshot");

  // Exactly ONE persisted dispatch:in-flight entry on disk, matching latest compaction checkpoint.
  const reopened = SessionManager.open(sessionPath, dir, dir);
  const branch = reopened.getBranch();
  const checkpointId = findLatestCompactionCheckpointId(branch);
  assert.ok(checkpointId !== undefined);
  const persistedSnapshots = branch.filter((e) => e.type === "custom_message" && e.customType === DISPATCH_IN_FLIGHT_TYPE);
  assert.equal(persistedSnapshots.length, 1, "exactly one persisted in-flight snapshot on disk");
  assert.equal(hasCompactionSnapshotMessage(reopened.buildSessionProjection().messages, checkpointId), true);

  await runtime.shutdown();
  session.dispose();
});

test("DispatchRuntime mounts cache_warming_decision scoped to active finite work and defaultAutoWake (root and subagent)", () => {
  const dir = mkdtempSync(join(tmpdir(), "paco-cw-hook-"));
  const handlers = new Map();
  const fakePi = {
    on(event, fn) {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    },
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    sendMessage() {},
    getAllTools: () => [],
  };
  const runtime = new DispatchRuntime({ stateDir: join(dir, "dispatch"), heartbeatIntervalMs: 0 }, "root");
  try {
    runtime.mount(fakePi);
    const startHandlers = handlers.get("session_start") ?? [];
    const fakeCtx = {
      mode: "tui",
      isIdle: () => true,
      sessionManager: { getSessionId: () => "sess-1", getEntries: () => [], getBranch: () => [] },
      ui: { setStatus() {}, setWidget() {} },
    };
    for (const fn of startHandlers) fn({ reason: "startup" }, fakeCtx);

    const cwHandlers = handlers.get("cache_warming_decision") ?? [];
    assert.equal(cwHandlers.length, 1, "DispatchRuntime must register cache_warming_decision");
    const decide = (ev, sid = "sess-1") => cwHandlers[0](ev, { sessionManager: { getSessionId: () => sid } });
    const idleStopEvent = { type: "cache_warming_decision", action: "stop", continuationProbability: 0.15, missCost: 0.35, warmCost: 0.03 };

    // No active finite work -> undefined (preserve Pi's decision).
    assert.equal(decide(idleStopEvent), undefined);

    // Spawn an active finite bg job owned by sess-1 -> overrides idle stop to "warm"!
    const bgJob = runtime.bg.spawn({
      command: "sleep 30",
      cwd: dir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 60, sessionId: "sess-1",
    });
    runtime.bg.background(bgJob);
    assert.deepEqual(decide(idleStopEvent, "sess-1"), { action: "warm" });
    // Another session MUST NOT warm on sess-1's work!
    assert.equal(decide(idleStopEvent, "sess-other"), undefined);

    // After Esc abort settles sess-1 (auto-wake silenced) -> stops forcing warm!
    runtime.gate.onAgentSettled(true);
    assert.equal(decide(idleStopEvent, "sess-1"), undefined);
  } finally {
    void runtime.shutdown().finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
});

test("open-ended subagent (omitted timeoutSeconds) has deadlineAt=undefined, emits coalescing heartbeats with unique runs, and discards heartbeat on settle", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "paco-job-hb-"));
  // Create a tiny minimal fd-3 mock worker that stays alive ~220ms then finishes cleanly.
  const workerFile = join(dir, "mock-worker.mjs");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(workerFile, `
import { readFileSync, unlinkSync } from "node:fs";
import { Socket } from "node:net";
const cap = JSON.parse(readFileSync(process.argv[2], "utf8"));
try { unlinkSync(process.argv[2]); } catch {}
const sock = new Socket({ fd: 3, readable: true, writable: true });
sock.write(JSON.stringify({ type: "started", pid: process.pid }) + "\\n");
if (cap.deadlineAt !== undefined) {
  sock.write(JSON.stringify({ type: "result", ok: false, error: "unexpected deadlineAt=" + cap.deadlineAt }) + "\\n", () => process.exit(1));
} else {
  sock.write(JSON.stringify({ type: "progress", turns: 1, steps: 2, phase: "tool_start", tool: "bash", target: "npm test" }) + "\\n");
  setTimeout(() => {
    sock.write(JSON.stringify({ type: "result", ok: true, turns: 1, output: "OPEN_ENDED_DONE" }) + "\\n", () => process.exit(0));
  }, 220);
}
`);
  const runtime = new DispatchRuntime({
    stateDir: join(dir, "dispatch"),
    heartbeatIntervalMs: 60,
    workerPath: workerFile,
  }, "root");
  t.after(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const seenHeartbeats = [];
  const origPut = runtime.ledger.put.bind(runtime.ledger);
  runtime.ledger.put = (key, data, opts) => {
    if (key.endsWith(":hb")) seenHeartbeats.push({ key, run: opts?.run, text: data.text });
    return origPut(key, data, opts);
  };

  const snap = await runtime.pool.startAsync({
    task: "long background task",
    cwd: dir,
    originSessionId: "sess-root",
  });
  runtime.notifyOnSettle.set(snap.id, true);
  assert.equal(snap.deadlineAt, undefined, "omitted timeoutSeconds must produce deadlineAt=undefined");

  const done = await runtime.pool.wait(snap.id);
  assert.equal(done.status, "completed", done.error);
  assert.equal(done.result, "OPEN_ENDED_DONE");
  assert.ok(seenHeartbeats.length >= 2, `expected >=2 heartbeats, got ${seenHeartbeats.length}`);
  assert.notEqual(seenHeartbeats[0].run, seenHeartbeats[1].run, "consecutive heartbeat ticks must have distinct run revisions");
  assert.match(seenHeartbeats[0].text, /\[heartbeat\]/);
  assert.equal(runtime.ledger.has(`${snap.id}:hb`), false, "settle must discard pending heartbeat");
  assert.equal(runtime.ledger.has(snap.id), true, "final completion notification is queued");
});

test("background batch arms heartbeats with zero progress, per-job notifyOnSettle=false blocks cache warm, unbounded worker task_wait hands back on heartbeat interval, and normalizeHeartbeatIntervalMs guards invalid values", async (t) => {
  // 1. normalizeHeartbeatIntervalMs guards NaN / negative / >32-bit values and keeps 0 as disabled.
  assert.equal(normalizeHeartbeatIntervalMs(0), 0);
  assert.equal(normalizeHeartbeatIntervalMs(Number.NaN), 600_000);
  assert.equal(normalizeHeartbeatIntervalMs(-5), 600_000);
  assert.equal(normalizeHeartbeatIntervalMs(2_147_483_648), 2_147_483_647);

  // 2. Background batch (`tasks: [...], background: true`) arms heartbeats even when workers emit ZERO progress!
  const dir = mkdtempSync(join(tmpdir(), "paco-batch-hb-"));
  const silentWorker = join(dir, "silent-worker.mjs");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(silentWorker, `
import { readFileSync, unlinkSync } from "node:fs";
import { Socket } from "node:net";
try { unlinkSync(process.argv[2]); } catch {}
const sock = new Socket({ fd: 3, readable: true, writable: true });
sock.write(JSON.stringify({ type: "started", pid: process.pid }) + "\\n");
setTimeout(() => {
  sock.write(JSON.stringify({ type: "result", ok: true, turns: 1, output: "SILENT_DONE" }) + "\\n", () => process.exit(0));
}, 240);
`);
  const tools = new Map();
  const handlers = new Map();
  const fakePi = {
    on(ev, fn) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); },
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    sendMessage() {},
    getAllTools: () => [],
  };
  const runtime = new DispatchRuntime({
    stateDir: join(dir, "dispatch"),
    heartbeatIntervalMs: 60,
    workerPath: silentWorker,
  }, "root");
  t.after(async () => {
    await runtime.shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  runtime.mount(fakePi);
  const fakeCtx = {
    cwd: dir,
    mode: "print",
    isIdle: () => true,
    sessionManager: { getSessionId: () => "sess-batch", getEntries: () => [], getBranch: () => [] },
    ui: { setStatus() {}, setWidget() {} },
  };
  for (const fn of handlers.get("session_start") ?? []) fn({ reason: "startup" }, fakeCtx);

  const hbKeys = new Set();
  const origPut = runtime.ledger.put.bind(runtime.ledger);
  runtime.ledger.put = (key, data, opts) => {
    if (key.endsWith(":hb")) hbKeys.add(key);
    return origPut(key, data, opts);
  };

  const batchRes = await tools.get("task").execute("call-batch", {
    background: true,
    tasks: [
      { task: "silent one", name: "one" },
      { task: "silent two", name: "two" },
    ],
  }, undefined, undefined, fakeCtx);
  const batchJobs = batchRes.details.jobs;
  assert.equal(batchJobs.length, 2);
  await Promise.all(batchJobs.map((j) => runtime.pool.wait(j.id)));
  assert.equal(hbKeys.has(`${batchJobs[0].id}:hb`), true, "batch job 1 must emit heartbeat without progress");
  assert.equal(hbKeys.has(`${batchJobs[1].id}:hb`), true, "batch job 2 must emit heartbeat without progress");

  // 3. Per-job notifyOnSettle=false must NOT trigger cache_warming_decision override!
  const bgSilent = runtime.bg.spawn({
    command: "sleep 10",
    cwd: dir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 20, sessionId: "sess-wait",
  });
  runtime.bg.background(bgSilent);
  // Headless unbounded task_wait hands back on heartbeatIntervalMs (60ms) without cancelling bgSilent!
  const waitStarted = Date.now();
  const waitRes = await tools.get("task_wait").execute("tw-1", { ids: [bgSilent.id] }, undefined, undefined, { ...fakeCtx, mode: "print" });
  const waitElapsed = Date.now() - waitStarted;
  assert.equal(waitRes.details.waitEnd, "budget", "headless unbounded task_wait must hand back on check-in interval");
  assert.ok(waitElapsed < 1_000, `headless task_wait returned promptly (${waitElapsed}ms)`);
  assert.equal(runtime.bg.summary(bgSilent.id).active, true, "bg job keeps running after check-in handback");

  // Per-job notifyOnSettle=false check on cache_warming_decision.
  const cwHandler = (handlers.get("cache_warming_decision") ?? [])[0];
  const quietJob = await runtime.pool.startAsync({ task: "quiet", cwd: dir, originSessionId: "sess-quiet" });
  runtime.notifyOnSettle.set(quietJob.id, false);
  const idleStop = { type: "cache_warming_decision", action: "stop", continuationProbability: 0.15, missCost: 0.35, warmCost: 0.03 };
  assert.equal(cwHandler(idleStop, { sessionManager: { getSessionId: () => "sess-quiet" } }), undefined, "per-job notifyOnSettle=false must not force paid warming");
  await runtime.pool.cancel(quietJob.id, true);

  // 4. TUI with foregroundBudgetSeconds=0 MUST NOT trigger headless heartbeat check-in handback!
  const tuiRuntime = new DispatchRuntime({
    stateDir: join(dir, "dispatch-tui"),
    heartbeatIntervalMs: 40,
    foregroundBudgetSeconds: 0,
  }, "root");
  t.after(async () => { await tuiRuntime.shutdown(); });
  const tuiTools = new Map();
  const tuiHandlers = new Map();
  tuiRuntime.mount({
    on(ev, fn) { tuiHandlers.set(ev, [...(tuiHandlers.get(ev) ?? []), fn]); },
    registerTool(def) { tuiTools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    sendMessage() {},
    getAllTools: () => [],
  });
  const tuiCtx = {
    cwd: dir,
    mode: "tui",
    isIdle: () => true,
    sessionManager: { getSessionId: () => "sess-tui", getEntries: () => [], getBranch: () => [] },
    ui: { setStatus() {}, setWidget() {} },
  };
  for (const fn of tuiHandlers.get("session_start") ?? []) fn({ reason: "startup" }, tuiCtx);
  const shortBg = tuiRuntime.bg.spawn({
    command: "sleep 0.12; echo TUI_OK",
    cwd: dir, env: process.env, stdin: false, isDaemon: false, lifetimeSeconds: 10, sessionId: "sess-tui",
  });
  tuiRuntime.bg.background(shortBg);
  const tuiWait = await tuiTools.get("task_wait").execute("tw-tui", { ids: [shortBg.id] }, undefined, undefined, tuiCtx);
  assert.equal(tuiWait.details.waitEnd, "settled", "TUI foregroundBudgetSeconds=0 must not hand back early on heartbeatIntervalMs");

  // 5. Explicit drainMaxMs anchors horizon on the first low-priority continuation check BEFORE agent_settled,
  // and resets cleanly on a fresh user prompt (`before_agent_start` messageType='user').
  const boundedRuntime = new DispatchRuntime({
    stateDir: join(dir, "dispatch-bounded"),
    drainMaxMs: 60,
    heartbeatIntervalMs: 0,
  }, "root");
  t.after(async () => { await boundedRuntime.shutdown(); });
  const bHandlers = new Map();
  boundedRuntime.mount({
    on(ev, fn) { bHandlers.set(ev, [...(bHandlers.get(ev) ?? []), fn]); },
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    sendMessage() {},
    getAllTools: () => [],
  });
  const printCtx = {
    cwd: dir,
    mode: "print",
    isIdle: () => true,
    sessionManager: { getSessionId: () => "sess-print", getEntries: () => [], getBranch: () => [] },
    ui: { setStatus() {}, setWidget() {} },
  };
  for (const fn of bHandlers.get("session_start") ?? []) fn({ reason: "startup" }, printCtx);
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    boundedRuntime.ledger.put("bg_x:hb", { text: "beat 1" }, { run: 1, lowPriority: true, originSessionId: "sess-print" });
    assert.ok(boundedRuntime.ledger.takeUnsentPayload(true) !== undefined, "first heartbeat within drainMaxMs is allowed");
    // Advance clock past the 60ms anchored horizon without ever calling agent_settled:
    fakeNow += 120;
    boundedRuntime.ledger.put("bg_x:hb", { text: "beat 2" }, { run: 2, lowPriority: true, originSessionId: "sess-print" });
    assert.equal(boundedRuntime.ledger.takeUnsentPayload(true), undefined, "heartbeat past drainMaxMs horizon must be blocked even before agent_settled");
    // New user prompt resets horizon:
    for (const fn of bHandlers.get("before_agent_start") ?? []) fn({ messageType: "user", prompt: "new" }, printCtx);
    boundedRuntime.ledger.put("bg_x:hb", { text: "beat 3" }, { run: 3, lowPriority: true, originSessionId: "sess-print" });
    assert.ok(boundedRuntime.ledger.takeUnsentPayload(true) !== undefined, "fresh user prompt must restore drainMaxMs budget");
  } finally {
    Date.now = realNow;
  }
});
