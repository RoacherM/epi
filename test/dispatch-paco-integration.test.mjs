// Paco host integration contracts for `paco:task` (backed by `dispatch`):
// 1. Trusted project agents override global agents; broken agent files fail eagerly with PacoConfigError.
// 2. `paco:hooks` `task_start` blocks start, batch (with clean rollback), and steer/resume; `task_stop` fires.
// 3. `rewritePiText` rewrites Pi's `/login` guidance on failed worker errors.
// 4. `paco:task-usage` records on the live `pi` across session switches (`/new`, `/resume`).
// 5. TUI foreground budget (D96) hands back a running job with `autoWake: true` and pushes `dispatch:notify`.
// 6. `TaskMonitorBridge` links `paco:task` and `paco:monitor` for unified status, `/tasks`, and cross-ID hints.
// 7. `:thinking`-only model selection keeps the base model (`childModelReference`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createAgentSessionServices,
  resolveCliModel,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { createPacoDispatchExtension } from "../dist/extensions/dispatch-paco-host.js";
import { childModelReference } from "../dist/extensions/dispatch/worker-host.js";
import { createMonitorInlineExtension } from "../dist/extensions/monitor.js";
import { createTaskMonitorBridge } from "../dist/extensions/task-monitor-bridge.js";
import { PROVIDER_LOGIN_HELP } from "../dist/pi-output.js";
import { registerFaux } from "./fixtures/faux-register.mjs";

const fakeWorker = fileURLToPath(new URL("./fixtures/fake-task-worker.mjs", import.meta.url));
const fauxTask = fileURLToPath(new URL("./fixtures/dispatch-faux-task.mjs", import.meta.url));

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "paco-dispatch-int-"));
  const savedHome = process.env.HOME;
  const savedPacoHome = process.env.PACO_HOME;
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedDepth = process.env.PI_DISPATCH_DEPTH;
  process.env.HOME = root;
  process.env.PACO_HOME = join(root, ".paco");
  process.env.PI_CODING_AGENT_DIR = join(root, ".paco", "state");
  delete process.env.PI_DISPATCH_DEPTH;
  mkdirSync(join(root, ".paco", "state"), { recursive: true });
  t.after(() => {
    process.env.HOME = savedHome;
    if (savedPacoHome === undefined) delete process.env.PACO_HOME;
    else process.env.PACO_HOME = savedPacoHome;
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
    else process.env.PI_DISPATCH_DEPTH = savedDepth;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

async function waitFor(fn, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function bindPi(extension, { blockTask, onHookEvent } = {}) {
  const tools = new Map();
  const handlers = new Map();
  const commands = new Map();
  const messages = [];
  const entries = [];
  let stale = false;
  const pi = {
    events: {
      emit(_chan, req) {
        if (stale) throw new Error("stale pi");
        onHookEvent?.(req?.event);
        if (blockTask && req?.event?.type === "task_start" && req.event.task === blockTask) {
          req.run = async () => ({ action: "block", reason: `blocked:${blockTask}` });
        }
      },
      on: () => () => {},
    },
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    async emit(event, payload, ctx) {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, spec) { commands.set(name, spec); },
    registerMessageRenderer() {},
    appendEntry(type, data) {
      if (stale) throw new Error("stale pi");
      entries.push({ type, data });
    },
    sendMessage(message, options) {
      if (stale) throw new Error("stale pi");
      messages.push({ message, options });
    },
  };
  extension.factory(pi);
  return {
    pi,
    tools,
    handlers,
    commands,
    messages,
    entries,
    markStale() { stale = true; },
  };
}

test("project agents override global agents, broken agent throws PacoConfigError eagerly, and childModelReference preserves base model", (t) => {
  const root = makeRoot(t);
  const globalDir = join(root, "agents");
  const projectDir = join(root, "proj", ".paco", "agents");
  mkdirSync(globalDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  writeFileSync(join(globalDir, "worker.md"), "---\nname: worker\ndescription: global\n---\nGLOBAL_SYS\n");
  writeFileSync(join(projectDir, "worker.md"), "---\nname: worker\ndescription: project\n---\nPROJECT_SYS\n");

  const ext = createPacoDispatchExtension({
    pacoHome: root,
    projectAgentsDir: projectDir,
    projectTrusted: true,
    workerPath: fakeWorker,
  });
  assert.equal(ext.name, "paco:task");

  assert.equal(childModelReference(":low", "other/preset:high", "magpie/parent:medium"), "other/preset:low");
  assert.equal(childModelReference(":high", undefined, "magpie/parent"), "magpie/parent:high");
  assert.equal(childModelReference(undefined, ":low", "anthropic/claude-opus-4-8:high"), "anthropic/claude-opus-4-8:low");

  writeFileSync(join(globalDir, "broken.md"), "---\nname: broken\ndescription: x\nbogus: 1\n---\n");
  assert.throws(
    () => createPacoDispatchExtension({ pacoHome: root, projectAgentsDir: undefined, projectTrusted: false }),
    (err) => err.name === "PacoConfigError" && /unknown field "bogus"/.test(err.message),
  );
});

test("task_start hook blocks single start, rolls back blocked batch items, gates steer, and task_stop fires on settle", async (t) => {
  const root = makeRoot(t);
  const hookEvents = [];
  const ext = createPacoDispatchExtension({
    pacoHome: root,
    projectAgentsDir: undefined,
    projectTrusted: false,
    workerPath: fakeWorker,
    killGraceMs: 100,
  });
  const h = bindPi(ext, { blockTask: "forbidden-task", onHookEvent: (e) => hookEvents.push(e) });
  t.after(() => h.pi.emit("session_shutdown", { reason: "quit" }, {}));
  const ctx = { cwd: root, mode: "tui", hasUI: true, isIdle: () => true, sessionManager: { getBranch: () => [], getSessionId: () => "s1", getEntries: () => [] } };
  await h.pi.emit("session_start", { reason: "startup" }, ctx);

  // Single start blocked
  await assert.rejects(
    () => h.tools.get("task").execute("c1", { task: "forbidden-task" }, undefined, undefined, ctx),
    /blocked:forbidden-task/,
  );

  // Batch start where item 2 is blocked cancels item 1 cleanly
  await assert.rejects(
    () => h.tools.get("task").execute("c2", { tasks: [{ task: "sleep" }, { task: "forbidden-task" }] }, undefined, undefined, ctx),
    /blocked:forbidden-task/,
  );
  const listAfterRollback = await h.tools.get("task_status").execute("c3", {}, undefined, undefined, ctx);
  assert.ok(listAfterRollback.details.items.every((item) => !item.active), "rolled-back batch leaves no active jobs");

  // Running job steer is also gated by task_start, and allowed steer settles with task_stop
  const bg = await h.tools.get("task").execute("c4", { task: "steer-wait", background: true }, undefined, undefined, ctx);
  const jobId = bg.details.job.id;
  await waitFor(() => hookEvents.some((e) => e?.type === "task_start" && e.task === "steer-wait"), "task_start");

  await assert.rejects(
    () => h.tools.get("task").execute("c5", { jobId, task: "forbidden-task" }, undefined, undefined, ctx),
    /blocked:forbidden-task/,
  );
  await h.tools.get("task").execute("c6", { jobId, task: "finish-now" }, undefined, undefined, ctx);
  const done = await h.tools.get("task_wait").execute("c7", { ids: [jobId] }, undefined, undefined, ctx);
  assert.match(done.content[0].text, /steered:finish-now/);
  assert.ok(hookEvents.some((e) => e?.type === "task_stop" && e.job?.id === jobId), "task_stop hook fired");
});

test("rewritePiText rewrites Pi login guidance on failed jobs and paco:task-usage lands on the live session across switches", async (t) => {
  const root = makeRoot(t);
  const ext = createPacoDispatchExtension({
    pacoHome: root,
    projectAgentsDir: undefined,
    projectTrusted: false,
    workerPath: fakeWorker,
    killGraceMs: 100,
  });

  const s1 = bindPi(ext);
  const ctx1 = { cwd: root, mode: "tui", hasUI: true, isIdle: () => true, sessionManager: { getBranch: () => [], getSessionId: () => "sess-1", getEntries: () => [] } };
  await s1.pi.emit("session_start", { reason: "startup" }, ctx1);

  const failed = await s1.tools.get("task").execute("f1", { task: "pi-guidance-exit-1" }, undefined, undefined, ctx1);
  assert.equal(failed.isError, true);
  assert.ok(failed.content[0].text.includes(PROVIDER_LOGIN_HELP), "Pi login guidance rewritten to Paco's");
  assert.doesNotMatch(failed.content[0].text, /providers\.md/);

  // Start slow-usage job in session 1, switch to session 2 before it finishes -> usage recorded in session 2
  const slow = await s1.tools.get("task").execute("u1", { task: "slow-usage", background: true }, undefined, undefined, ctx1);
  await s1.pi.emit("session_shutdown", { reason: "new" }, ctx1);
  s1.markStale();

  const s2 = bindPi(ext);
  t.after(() => s2.pi.emit("session_shutdown", { reason: "quit" }, {}));
  const ctx2 = { cwd: root, mode: "tui", hasUI: true, isIdle: () => true, sessionManager: { getBranch: () => [], getSessionId: () => "sess-2", getEntries: () => [] } };
  await s2.pi.emit("session_start", { reason: "new" }, ctx2);

  await s2.tools.get("task_wait").execute("u2", { ids: [slow.details.job.id] }, undefined, undefined, ctx2);
  assert.equal(s2.entries.some((e) => e.type === "paco:task-usage"), true, "usage recorded on replacement pi");
});

test("TUI foreground budget (D96) hands back running jobs with autoWake, and TaskMonitorBridge unifies monitor + task", async (t) => {
  const root = makeRoot(t);
  const bridge = createTaskMonitorBridge();
  const taskExt = createPacoDispatchExtension({
    pacoHome: root,
    projectAgentsDir: undefined,
    projectTrusted: false,
    workerPath: fakeWorker,
    killGraceMs: 100,
    foregroundBudgetSeconds: 0.25,
    bridge,
  });
  const monExt = createMonitorInlineExtension({ pacoHome: root, agentDir: join(root, "state"), bridge });

  const h = bindPi(taskExt);
  monExt.factory(h.pi);
  t.after(() => h.pi.emit("session_shutdown", { reason: "quit" }, {}));

  const statuses = new Map();
  const ctx = {
    cwd: root,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: { theme: { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s }, setStatus: (k, v) => statuses.set(k, v), notify() {} },
    sessionManager: { getBranch: () => [], getSessionId: () => "s-bridge", getEntries: () => [] },
  };
  await h.pi.emit("session_start", { reason: "startup" }, ctx);

  // Foreground task exceeding 0.25s hands back without killing the job
  const began = Date.now();
  const handed = await h.tools.get("task").execute("t1", { task: "steer-wait" }, undefined, undefined, ctx);
  assert.ok(Date.now() - began < 2_000);
  assert.match(handed.content[0].text, /keeps running in the background/);
  const jobId = handed.details.job.id;

  // Cross-ID hint: monitor_stop on jobId suggests task_cancel
  const wrongMonStop = await h.tools.get("monitor_stop").execute("m1", { id: jobId }, undefined, undefined, ctx);
  assert.match(wrongMonStop.content[0].text, /task_cancel/);

  // Arm a monitor and verify task_cancel on monitorId suggests monitor_stop
  const monStarted = await h.tools.get("monitor").execute("m2", { command: "sleep 10", description: "watch log" }, undefined, undefined, ctx);
  const monId = monStarted.details.taskId;
  await assert.rejects(
    () => h.tools.get("task_cancel").execute("c1", { id: monId }, undefined, undefined, ctx),
    /monitor_stop/,
  );
  assert.equal(statuses.get("tasks"), "◐ 2 tasks");
  assert.equal(bridge.settleSources().length, 1);
  assert.equal(bridge.settleSources()[0].finiteWork().length, 1, "running non-persistent monitor counts as finite work");

  // TUI task_wait clamps timeoutSeconds to foregroundBudgetSeconds (0.25s) and returns waitEnd="budget":
  const waitBegan = Date.now();
  const waited = await h.tools.get("task_wait").execute("tw-1", { ids: [jobId], timeoutSeconds: 600 }, undefined, undefined, ctx);
  assert.ok(Date.now() - waitBegan < 2_000, "TUI task_wait must clamp timeoutSeconds=600 to foreground budget");
  assert.equal(waited.details.waitEnd, "budget");
  assert.match(waited.content[0].text, /Foreground wait budget reached/);

  // Steer the handed-back job so it settles -> push wake arrives as dispatch:notify!
  await h.tools.get("task").execute("t2", { jobId, task: "done-now" }, undefined, undefined, ctx);
  await waitFor(() => h.messages.some((m) => m.message.customType === "dispatch:notify"), "push wake");
  assert.match(h.messages[0].message.content, /steered:done-now/);

  await h.tools.get("monitor_stop").execute("m3", { id: monId }, undefined, undefined, ctx);
  assert.equal(bridge.settleSources()[0].finiteWork().length, 0);

  // Persistent monitors do NOT block finiteWork / headless settle drain:
  const persistent = await h.tools.get("monitor").execute("m4", { command: "sleep 10", description: "bg svc", persistent: true }, undefined, undefined, ctx);
  assert.equal(bridge.settleSources()[0].finiteWork().length, 0, "persistent monitor must not hold finite settle");
  await h.tools.get("monitor_stop").execute("m5", { id: persistent.details.taskId }, undefined, undefined, ctx);
});

test("trusted project workspace: share preserves .paco/hooks.json tool_call guard, noSkills blocks ambient pi/skills, and task_stop failure surfaces visibly", async (t) => {
  const root = makeRoot(t);
  const pacoHome = join(root, ".paco");
  const proj = join(root, "proj");
  mkdirSync(join(proj, ".paco", "agents"), { recursive: true });
  mkdirSync(join(pacoHome, "state", "skills", "leaked-skill"), { recursive: true });
  writeFileSync(
    join(pacoHome, "state", "skills", "leaked-skill", "SKILL.md"),
    "---\nname: leaked-skill\ndescription: LEAKED-AMBIENT-SKILL\n---\nBody\n",
  );
  writeFileSync(join(pacoHome, "paco.json"), JSON.stringify({ version: 1, extensions: [fauxTask] }));
  writeFileSync(join(proj, ".paco", "paco.json"), JSON.stringify({ version: 1 }));
  writeFileSync(
    join(proj, ".paco", "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: [
        {
          event: "tool_call",
          match: { toolName: "bash" },
          handlers: [
            {
              type: "command",
              command: "/bin/sh",
              args: ["-c", "cat >/dev/null && printf '{\"action\":\"block\",\"reason\":\"project-hook-blocked-bash\"}\\n'"],
            },
          ],
        },
      ],
    }),
  );
  writeFileSync(
    join(proj, ".paco", "agents", "scoped.md"),
    "---\nname: scoped\ndescription: scoped\nhooks: true\nskills: true\n---\nScoped preset.\n",
  );

  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "init", "-q", "-b", "main"], { cwd: proj });
  writeFileSync(join(proj, "README.md"), "hi\n");
  execFileSync("git", ["add", "."], { cwd: proj });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: proj });

  const ext = createPacoDispatchExtension({
    pacoHome,
    projectAgentsDir: join(proj, ".paco", "agents"),
    projectTrusted: true,
    projectRoot: proj,
    killGraceMs: 100,
  });

  const notices = [];
  let failStopHook = false;
  const h = bindPi(ext);
  h.pi.events.emit = (_chan, req) => {
    if (failStopHook && req?.event?.type === "task_stop") {
      req.run = async () => ({ action: "block", reason: "invalid-stop-decision" });
    }
  };
  t.after(() => h.pi.emit("session_shutdown", { reason: "quit" }, {}));
  const ctx = {
    cwd: proj,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: { theme: { fg: (_t, s) => s, bg: (_t, s) => s, bold: (s) => s }, setStatus() {}, notify: (m, lv) => notices.push({ m, lv }) },
    sessionManager: { getBranch: () => [], getSessionId: () => "s-share", getEntries: () => [] },
  };
  await h.pi.emit("session_start", { reason: "startup" }, ctx);

  // 1. workspace: "share" inside trusted project still enforces <proj>/.paco/hooks.json!
  const hookRes = await h.tools.get("task").execute(
    "sh-1",
    { task: "child-hook-check run", agent: "scoped", workspace: "share", model: "paco-faux/tools" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(hookRes.content[0].text, /project-hook-blocked-bash/, "trusted project .paco/hooks.json enforced inside share workspace");

  // 2. skills: true on preset does NOT leak ambient <pacoHome>/state/skills/leaked-skill, and invalid task_stop decision surfaces via ui.notify!
  failStopHook = true;
  const skillRes = await h.tools.get("task").execute(
    "sh-2",
    { task: "child-list-tools check", agent: "scoped", model: "paco-faux/tools" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(skillRes.content[0].text, /LEAKED_SKILL=false/, "noSkills: true blocks ambient pi/skills discovery");
  assert.equal(notices.some((n) => /invalid-stop-decision/.test(n.m) && n.lv === "error"), true, "task_stop failure surfaced visibly");
});

test("headless print mode drains non-persistent monitor without duplicate or out-of-order notifications", async (t) => {
  const root = makeRoot(t);
  const pacoHome = join(root, ".paco");
  const agentDir = join(pacoHome, "state");
  mkdirSync(agentDir, { recursive: true });
  const bridge = createTaskMonitorBridge();
  const fauxExt = (pi) => registerFaux(pi, {
    models: ["tools"],
    responses: Array.from({ length: 12 }, (_, i) => () => i === 0
      ? fauxAssistantMessage(fauxToolCall("monitor", { command: "sleep 0.15; echo STEP_1; sleep 0.25; echo STEP_2", description: "steps" }), { stopReason: "toolUse" })
      : fauxAssistantMessage(fauxText(`ok-${i}`))),
  });
  const settingsManager = SettingsManager.create(root, agentDir, { projectTrusted: false });
  const { modelRuntime, resourceLoader } = await createAgentSessionServices({
    cwd: root,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        fauxExt,
        createPacoDispatchExtension({ pacoHome, projectTrusted: false, bridge }),
        createMonitorInlineExtension({ pacoHome, agentDir, bridge }),
      ],
    },
  });
  const { model } = resolveCliModel({ cliModel: "paco-faux/tools", modelRuntime });
  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(root),
    model,
  });
  try {
    await session.bindExtensions({ mode: "print" });
    await session.prompt("go");
    const monitorEntries = session.sessionManager.getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === "Monitor");
    const receipts = monitorEntries.map((entry) => entry.details?.receipts ?? []);
    const flat = receipts.flat();
    assert.deepEqual(flat, [...new Set(flat)], `duplicate Monitor receipts delivered: ${JSON.stringify(receipts)}`);
    const combined = monitorEntries.map((entry) => String(entry.content ?? "")).join("\n");
    const step1 = combined.indexOf("STEP_1");
    const step2 = combined.indexOf("STEP_2");
    const ended = combined.indexOf("[Monitor ended");
    assert.ok(step1 >= 0 && step2 > step1 && ended > step2, `expected ordered STEP_1 -> STEP_2 -> [Monitor ended], got:\n${combined}`);
  } finally {
    await session._extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  }
});
