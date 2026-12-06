// One dispatch runtime per host process (root) or per worker: the notification ledger, the item
// registry and every primitive -- async bash, timers, the worker pool, the inbox -- wired together
// and mounted onto whichever `pi` the current session hands the factory. The runtime outlives
// `/reload` and session switches (its children keep running); only a real quit shuts it down.
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { loadAgents, type AgentDefinition } from "./agents.js";
import { bgHeartbeatNotice, BgProcessRuntime, createDispatchBashTool, exitNotice, type BgHeartbeatSnapshot, type BgJob } from "./bg-bash.js";
import { BoardHub, COORDINATOR, createBoardTools, DEFAULT_BOARD_IDLE_MS, PeerBoard } from "./board.js";
import { DEFAULT_HEARTBEAT_INTERVAL_MS, findLatestCompactionCheckpointId, hasCompactionSnapshotMessage, jobHeartbeatNotice, normalizeHeartbeatIntervalMs, shouldForceCacheWarm } from "./heartbeat.js";
import { InboxSpool, inboxNotice } from "./inbox-spool.js";
import { DrainBarrier, NotificationGate, NotificationLedger, PollGuard, type LedgerEntry } from "./notify-ledger.js";
import { createOutboxTool, installApprovalGuard } from "./outbox-guard.js";
import type { BoardMessage, WorkerCapsule, WorkerEvent } from "./protocol.js";
import { addSignalCleanup } from "./reaper.js";
import { DispatchRegistry } from "./registry.js";
import { readJsonl, singleLine } from "./result.js";
import { createStatusTools } from "./status-tools.js";
import { createTaskTool, jobNotice } from "./task-tool.js";
import { createTimerTool, TimerRuntime, timerNotice, type TimerItem } from "./timers.js";
import { bindDispatchViews, defaultToolRenderers } from "./tui-views.js";
import { DISPATCH_DEPTH_ENV, DISPATCH_IN_FLIGHT_TYPE, DISPATCH_INBOX_ENV, DISPATCH_TIMER_ENTRY, DispatchConfigError, type DispatchHostAdapter, type DispatchRole, type SettleSource, type TaskLifecycleEvent } from "./types.js";
import { forkableBranch, inheritedModelReference, jobLabel, WorkerPool, type JobSnapshot } from "./worker-host.js";

const DEFAULT_DRAIN_MAX_MS = 4 * 3_600_000 + 5_000;
const DRAIN_GRACE_MS = 5_000;
const MILESTONE_PREFIX = ":m:";
const STALL_DEBOUNCE_MS = 300;
const HOOK_RESULT_CAP = 32 * 1024;
const STATE_RETENTION_MS = 7 * 24 * 3_600_000;
const SELF_INDEX_PATH = fileURLToPath(new URL("./index.js", import.meta.url));

function cliExtensionPaths(argv: readonly string[]): string[] {
  const paths: string[] = [];
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if ((arg === "-e" || arg === "--extension") && typeof argv[i + 1] === "string") {
      paths.push(resolve(argv[++i]!));
    } else if (arg?.startsWith("--extension=")) {
      paths.push(resolve(arg.slice("--extension=".length)));
    }
  }
  return paths.filter((path) => path !== SELF_INDEX_PATH && !path.endsWith("/extensions/dispatch/index.ts") && existsSync(path));
}

/** What a worker process lends its own dispatch slice: the parent channel and its counters. */
export interface WorkerBridge {
  capsule: WorkerCapsule;
  emit: (event: WorkerEvent) => void;
  /** A parent steer is waiting: the settle drain must let the run end so it can be delivered. */
  steerPending: () => boolean;
  turns: () => number;
  nextStep: () => number;
  /** A peer's `board_wait` hit its idle cap: end the run as partial after this turn. */
  idleStop?: () => void;
}

export class DispatchRuntime {
  readonly gate = new NotificationGate();
  readonly ledger: NotificationLedger;
  readonly registry = new DispatchRegistry();
  readonly pollGuard = new PollGuard();
  readonly bg: BgProcessRuntime;
  readonly timers: TimerRuntime;
  readonly pool: WorkerPool | undefined;
  readonly peerBoard: PeerBoard | undefined;
  readonly barrier: DrainBarrier;
  /** Jobs whose settle must reach the model as a notification, and with which auto-wake. */
  readonly notifyOnSettle = new Map<string, boolean>();
  /** Foreground `task` / `task_wait` calls that `/bg` or `Alt+B` may detach early. */
  readonly foregroundWaits = new Set<() => void>();
  /** Root at depth 0: may spawn workers and talk to the user (`task`, `outbox`, board). */
  readonly canDelegate: boolean;
  private readonly effectiveRole: DispatchRole;
  private readonly boards = new Map<string, BoardHub>();
  private readonly settledHooks = new Map<string, Promise<void>>();
  private readonly activeHooks = new Set<Promise<void>>();
  private inbox: InboxSpool | undefined;
  private agentsCache: AgentDefinition[] | undefined;
  private milestoneSeq = 0;
  private heartbeatSeq = 0;
  private readonly jobHeartbeatTimers = new Map<string, NodeJS.Timeout>();
  private drainHorizonAt: number | undefined;
  private readonly releaseSignalCleanup: () => void;
  private readonly firedStalls = new Set<string>();
  private stallTimer: NodeJS.Timeout | undefined;
  private readonly uiListeners = new Set<() => void>();
  private readonly jobListeners = new Set<(job: JobSnapshot) => void>();

  constructor(readonly host: DispatchHostAdapter, readonly role: DispatchRole, readonly worker?: WorkerBridge) {
    this.canDelegate = role === "root" && !(Number(process.env[DISPATCH_DEPTH_ENV]) >= 1);
    this.effectiveRole = this.canDelegate ? "root" : (role === "root" ? "task-worker" : role);
    this.ledger = this.createLedger();
    const sharedDaemonNames = host.sharedDaemonNames ?? [];
    this.bg = new BgProcessRuntime({
      stateDir: () => this.stateDir(), role: this.effectiveRole, sharedDaemonNames,
      heartbeatIntervalMs: host.heartbeatIntervalMs,
      onChange: () => this.emitUiChange(),
      onHeartbeat: (job, snapshot) => this.onBgHeartbeat(job, snapshot),
      onExit: (job) => {
        this.ledger.discard(`${job.id}:hb`);
        this.ledger.put(job.id, { text: exitNotice(this.bg.report(job.id)) }, { originSessionId: job.sessionId });
      },
    });
    this.timers = this.createTimers();
    this.peerBoard = role === "peer-worker" && worker !== undefined ? this.createPeerBoard(worker) : undefined;
    this.pool = this.canDelegate ? this.createPool(sharedDaemonNames) : undefined;
    for (const provider of [this.bg.provider(), this.timers.provider(), this.pool?.provider()]) if (provider !== undefined) this.registry.register(provider);
    this.barrier = new DrainBarrier({
      sources: () => [this.settleSource(), ...(this.host.settleSources?.() ?? [])],
      capMs: () => this.drainCapMs(),
      graceMs: DRAIN_GRACE_MS,
      stopWhen: () => worker?.steerPending() === true,
    });
    this.ledger.onPut(() => this.peerBoard?.wake("notification"));
    this.releaseSignalCleanup = addSignalCleanup(() => {
      this.bg.killAllSync();
      this.pool?.killAllSync();
    });
  }

  /** Active session's board on a delegating root, or undefined in workers / depth >= 1. */
  get board(): BoardHub | undefined {
    return this.boardFor(this.gate.sessionId());
  }

  boardFor(sessionId: string | undefined): BoardHub | undefined {
    if (!this.canDelegate) return undefined;
    const key = sessionId ?? "nosession";
    let hub = this.boards.get(key);
    if (hub === undefined) {
      hub = new BoardHub({ stateDir: () => this.stateDir(), onPosted: (message) => this.onBoardPosted(sessionId, message) });
      hub.bind(sessionId);
      this.boards.set(key, hub);
    }
    return hub;
  }

  private createLedger(): NotificationLedger {
    return new NotificationLedger({
      gate: this.gate,
      footer: () => this.inFlightFooter(),
      activeSummary: () => this.registry.activeSummary(this.gate.sessionId(), true),
      allowLowPriorityWake: () => this.allowLowPriorityWake(),
      onAcked: (entries) => this.onAcked(entries),
      onChange: () => this.emitUiChange(),
      onSendError: (error) => process.stderr.write(`dispatch: notification failed: ${error instanceof Error ? error.message : String(error)}\n`),
    });
  }

  private createTimers(): TimerRuntime {
    return new TimerRuntime({
      role: this.effectiveRole, stateDir: () => this.stateDir(), inboxTarget: () => this.inboxTarget(), inboxHint: this.host.inboxHint ?? "host inboxTarget or PI_DISPATCH_INBOX", deadlineAt: this.worker?.capsule.deadlineAt,
      persist: this.canDelegate ? (data) => {
        try { this.gate.pi?.appendEntry(DISPATCH_TIMER_ENTRY, data); } catch { /* stale pi across reload/switch */ }
      } : undefined,
      ownsSchedules: () => this.inbox?.owns() === true,
      onChange: () => {
        this.emitUiChange();
      },
      onFire: (timer) => this.onTimerFired(timer),
    });
  }

  emitUiChange(): void {
    for (const fn of [...this.uiListeners]) {
      try { fn(); } catch { /* UI listener errors never break dispatch */ }
    }
  }

  onUiChange(listener: () => void): () => void {
    this.uiListeners.add(listener);
    return () => { this.uiListeners.delete(listener); };
  }

  onJobChange(listener: (job: JobSnapshot) => void): () => void {
    this.jobListeners.add(listener);
    return () => { this.jobListeners.delete(listener); };
  }

  hasDetachableForeground(): boolean {
    return this.bg.foreground.size > 0 || this.foregroundWaits.size > 0;
  }

  detachForeground(): number {
    const waitDetachers = [...this.foregroundWaits];
    for (const detach of waitDetachers) detach();
    return this.bg.detachForeground() + waitDetachers.length;
  }

  stateDir(): string {
    return this.host.stateDir ?? this.worker?.capsule.stateDir ?? join(this.agentDir(), "dispatch");
  }

  agentDir(): string {
    return this.host.agentDir ?? this.worker?.capsule.agentDir ?? getAgentDir();
  }

  inboxTarget(): string | undefined {
    return this.canDelegate ? this.host.inboxTarget ?? process.env[DISPATCH_INBOX_ENV] : undefined;
  }

  agents(): readonly AgentDefinition[] {
    this.agentsCache ??= loadAgents(this.host.agentsDirs ?? { global: join(this.agentDir(), "agents") }, this.host.createConfigError ?? ((message) => new DispatchConfigError(message)));
    return this.agentsCache;
  }

  sessionShort(): string {
    return (this.gate.sessionId() ?? "nosession").replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "session";
  }

  private settleSource(): SettleSource {
    return {
      finiteWork: () => this.registry.listForSession(this.gate.sessionId()).filter((item) => item.active && item.finite),
      ledger: this.ledger,
    };
  }

  private drainCapMs(): number {
    const workerDeadline = this.worker?.capsule.deadlineAt;
    if (this.host.drainMaxMs !== undefined) {
      const explicit = this.drainHorizonAt === undefined ? this.host.drainMaxMs : this.drainHorizonAt - Date.now();
      const bound = workerDeadline === undefined ? explicit : Math.min(explicit, workerDeadline - Date.now());
      return Math.max(0, bound);
    }
    if (workerDeadline !== undefined) return Math.max(0, Math.min(DEFAULT_DRAIN_MAX_MS, workerDeadline - Date.now()));
    // Open-ended jobs (no deadlineAt) are allowed to run past 4h unless host.drainMaxMs is set.
    if (this.settleSource().finiteWork().some((work) => work.deadlineAt === undefined)) {
      return Number.POSITIVE_INFINITY;
    }
    return DEFAULT_DRAIN_MAX_MS;
  }

  private createPool(sharedDaemonNames: readonly string[]): WorkerPool {
    const envPaths = process.env.PI_DISPATCH_WORKER_EXTENSIONS?.split(delimiter).filter((path) => path.length > 0) ?? [];
    const inheritedCliPaths = this.host.workerExtensionPaths === undefined && this.host.workerBootstrapModule === undefined ? cliExtensionPaths(process.argv) : [];
    const extensionPaths = [...new Set([...(this.host.workerExtensionPaths ?? []), ...inheritedCliPaths, ...envPaths])];
    return new WorkerPool({
      stateDir: () => this.stateDir(),
      agentDir: this.agentDir(),
      nodeExecPath: this.host.nodeExecPath ?? process.execPath,
      workerPath: this.host.workerPath ?? fileURLToPath(new URL("./pi-worker.js", import.meta.url)),
      sdkEntryUrl: import.meta.resolve("@earendil-works/pi-coding-agent"),
      bootstrapModule: this.host.workerBootstrapModule,
      bootstrapOptions: this.host.workerBootstrapOptions,
      extensionPaths,
      agents: () => this.agents(),
      sharedDaemonNames,
      rewriteOutputText: this.host.rewriteOutputText ?? ((text) => text),
      sessionShort: () => this.sessionShort(),
      boardPath: (sid) => this.boardFor(sid ?? this.gate.sessionId())?.path,
      boardSince: (sid) => this.boardFor(sid ?? this.gate.sessionId())?.maxSeq() ?? 0,
      boardIdleMs: this.host.boardIdleMs,
      heartbeatIntervalMs: this.host.heartbeatIntervalMs,
      killGraceMs: this.host.killGraceMs,
      onChange: (job) => {
        if ((job.status === "queued" || job.status === "running") && this.notifyOnSettle.has(job.id) && !job.parked) {
          this.armJobHeartbeat(job.id);
        } else if (job.parked) {
          this.clearJobHeartbeat(job.id);
        }
        for (const fn of [...this.jobListeners]) {
          try { fn(job); } catch { /* ignore */ }
        }
        this.emitUiChange();
      },
      onSettled: (job) => this.onJobSettled(job),
      onBoardPost: (job, text, channel) => this.boardFor(job.originSessionId)?.post(job.name ?? job.id, text, channel),
      onPeerState: () => this.scheduleStallCheck(),
      onMilestone: (job, summary) => this.ledger.put(`${job.id}${MILESTONE_PREFIX}${++this.milestoneSeq}`, { text: `${jobLabel(job)} progress: ${summary}` }, { originSessionId: job.originSessionId }),
    });
  }

  private createPeerBoard(worker: WorkerBridge): PeerBoard {
    return new PeerBoard({
      name: worker.capsule.name ?? worker.capsule.jobId, path: worker.capsule.boardPath, emit: worker.emit,
      finite: () => this.registry.list().filter((item) => item.active && item.finite).length,
      idleMs: worker.capsule.boardIdleMs ?? DEFAULT_BOARD_IDLE_MS,
    });
  }

  private reportLifecycleFailure(error: unknown, ctx: ExtensionContext | undefined): void {
    const message = error instanceof Error ? error.message : String(error);
    if (ctx?.mode === "tui" && typeof ctx.ui?.notify === "function") {
      try { ctx.ui.notify(message, "error"); return; } catch { /* fall back to stderr */ }
    }
    process.stderr.write(`paco: ${message}\n`);
  }

  private async allowBackgroundTaskStart(event: Extract<TaskLifecycleEvent, { type: "task_start" }>): Promise<boolean> {
    const ctx = this.gate.ctx;
    if (this.host.onTaskLifecycleEvent === undefined || ctx === undefined) return true;
    try {
      const decision = await this.host.onTaskLifecycleEvent(event, ctx);
      if (decision.action === "continue") return true;
      this.reportLifecycleFailure(new Error(decision.reason ?? `task_start was ${decision.action}ed by a hook`), ctx);
      return false;
    } catch (error) {
      this.reportLifecycleFailure(error, ctx);
      return false;
    }
  }

  /** Root fan-out of one new board message: peers, the coordinator's ledger, revivals, stall. */
  private onBoardPosted(originSessionId: string | undefined, message: BoardMessage): void {
    this.pool?.pushBoard(message, originSessionId);
    if (message.sender !== COORDINATOR && message.mentions.includes(COORDINATOR)) {
      const key = `board:${originSessionId ?? "nosession"}:${message.seq}`;
      this.ledger.put(key, { text: `[board #${message.seq}] @${message.sender}: ${message.text}\nboard_read({ since: ${message.seq - 1} }) for context.` }, { originSessionId });
    }
    void this.revivePeers(originSessionId, message);
    this.emitUiChange();
    this.scheduleStallCheck();
  }

  /** A settled peer that is @mentioned again is resumed in place from its session file. */
  private async revivePeers(originSessionId: string | undefined, message: BoardMessage): Promise<void> {
    const pool = this.pool;
    if (pool === undefined) return;
    for (const name of message.mentions) {
      if (name === "all" || name === COORDINATOR || name === message.sender) continue;
      const candidate = [...pool.list()].reverse().find((j) => j.role === "peer" && j.name === name && j.originSessionId === originSessionId);
      if (candidate === undefined || (candidate.status !== "completed" && candidate.status !== "partial") || candidate.workspace?.removed === true) continue;
      const prompt = `Board message #${message.seq} from @${message.sender}: ${message.text}`;
      const allowed = await this.allowBackgroundTaskStart({
        type: "task_start", task: prompt, cwd: candidate.cwd, ...(candidate.agent === undefined ? {} : { agent: candidate.agent }),
      });
      if (!allowed) continue;
      try {
        pool.resume(candidate.id, prompt);
        this.notifyOnSettle.set(candidate.id, true);
        this.armJobHeartbeat(candidate.id);
      } catch {
        // Its session file is gone or raced: the coordinator still sees the message on the board.
      }
    }
  }

  private scheduleStallCheck(): void {
    if (!this.canDelegate || this.stallTimer !== undefined) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = undefined;
      this.checkStall();
    }, STALL_DEBOUNCE_MS);
    this.stallTimer.unref();
  }

  /** One `[board stall]` per `stall:<epoch>:<maxSeq>`: every live peer is parked, none has
   * finite work of its own, the root has none either, and nothing is waiting to be delivered. */
  checkStall(): void {
    const { pool, board } = this;
    if (pool === undefined || board === undefined) return;
    const sessionId = this.gate.sessionId();
    const live = pool.list().filter((job) => job.role === "peer" && job.originSessionId === sessionId && (job.status === "queued" || job.status === "running"));
    if (live.length === 0 || live.some((job) => !job.parked || job.finite > 0)) return;
    if (this.registry.list().some((item) => item.kind !== "job" && item.active && item.finite) || this.ledger.hasUnsent(sessionId)) return;
    const key = `stall:${board.epoch}:${board.maxSeq()}`;
    if (this.firedStalls.has(key)) return;
    this.firedStalls.add(key);
    const who = live.map((job) => `@${job.name}`).join(", ");
    this.ledger.put(key, { text: `[board stall] Every live named peer (${who}) is waiting on the board and nothing else is running (latest seq ${board.maxSeq()}). Post @name on the board to hand them work, or task_cancel them.` }, { originSessionId: sessionId });
  }

  /** `forkFrom: "<name>"`: the peer's closed history, ready to seed a sibling peer. */
  private peerForkEntries(name: string): unknown[] {
    const pool = this.pool!;
    const id = pool.resolve(name);
    if (id === undefined || pool.status(id).role !== "peer") throw new Error(`forkFrom ${JSON.stringify(name)} is not a named peer`);
    const entries = readJsonl(pool.sessionPathOf(id)).filter((entry) => (entry as { type?: unknown }).type !== "session");
    if (entries.length === 0) throw new Error(`${name} has no conversation to fork from yet`);
    return forkableBranch(entries);
  }

  private postBrief(job: JobSnapshot): number | undefined {
    const board = this.boardFor(job.originSessionId);
    if (board === undefined || job.role !== "peer" || job.name === undefined) return undefined;
    board.epoch += 1;
    return board.post(COORDINATOR, `@${job.name} ${job.task}`).seq;
  }

  private boardTools(): ToolDefinition[] {
    if (this.canDelegate) {
      return createBoardTools({
        self: COORDINATOR,
        post: (text, channel) => this.board!.post(COORDINATOR, text, channel),
        read: (options) => this.board!.read(options),
        collect: (messages) => {
          const sid = this.gate.sessionId() ?? "nosession";
          for (const message of messages) {
            this.ledger.collect(`board:${sid}:${message.seq}`);
            this.ledger.collect(`board:${message.seq}`);
          }
        },
      });
    }
    const peer = this.peerBoard;
    if (peer === undefined) return [];
    return createBoardTools({
      self: peer.name,
      post: (text, channel) => peer.post(text, channel),
      read: (options) => peer.read(options),
      wait: (since, mentionsOnly, signal) => peer.wait(since, mentionsOnly, signal),
      onIdle: () => this.worker?.idleStop?.(),
    });
  }

  private inFlightFooter(): string | undefined {
    const active = this.registry.listForSession(this.gate.sessionId()).filter((item) => item.active);
    if (active.length === 0) return undefined;
    return `In flight: ${active.slice(0, 8).map((item) => `${item.name ?? item.id} (${item.status})`).join(", ")}${active.length > 8 ? ", ..." : ""}`;
  }

  private allowLowPriorityWake(): boolean {
    if (this.host.drainMaxMs === undefined) return true;
    const ctx = this.gate.ctx;
    if (ctx === undefined || !this.shouldDrain(ctx)) return true;
    // Anchor the explicit drain horizon on the first low-priority continuation check so heartbeats
    // arriving during `agent_before_settle` cannot chain indefinitely before `agent_settled`.
    if (this.drainHorizonAt === undefined) {
      this.drainHorizonAt = Date.now() + this.host.drainMaxMs;
    }
    return Date.now() < this.drainHorizonAt;
  }

  private onAcked(entries: readonly LedgerEntry[]): void {
    for (const entry of entries) {
      if (entry.key.endsWith(":hb")) continue;
      if (entry.key.startsWith("bg_")) this.bg.markNotified(entry.key);
      else if (entry.key.startsWith("tm_")) this.timers.markFiredPersisted(entry.key);
      else if (entry.key.startsWith("inbox:")) this.inbox?.markDone(entry.key.slice("inbox:".length));
    }
  }

  private onBgHeartbeat(job: BgJob, snapshot: BgHeartbeatSnapshot): void {
    if (job.status !== "running" || !job.backgrounded || job.isDaemon) return;
    this.ledger.put(`${job.id}:hb`, { text: bgHeartbeatNotice(job, snapshot) }, {
      run: ++this.heartbeatSeq,
      lowPriority: true,
      originSessionId: job.sessionId,
    });
  }

  private clearJobHeartbeat(jobId: string): void {
    const timer = this.jobHeartbeatTimers.get(jobId);
    if (timer !== undefined) {
      clearInterval(timer);
      this.jobHeartbeatTimers.delete(jobId);
    }
  }

  private armJobHeartbeat(jobId: string): void {
    if (this.jobHeartbeatTimers.has(jobId)) return;
    const intervalMs = normalizeHeartbeatIntervalMs(this.host.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
    if (intervalMs <= 0) return;
    const timer = setInterval(() => {
      const pool = this.pool;
      if (pool === undefined || !this.notifyOnSettle.has(jobId)) {
        this.clearJobHeartbeat(jobId);
        return;
      }
      let snap: JobSnapshot;
      try {
        snap = pool.status(jobId);
      } catch {
        this.clearJobHeartbeat(jobId);
        return;
      }
      if ((snap.status !== "queued" && snap.status !== "running") || snap.parked) {
        this.clearJobHeartbeat(jobId);
        return;
      }
      this.ledger.put(`${snap.id}:hb`, { text: jobHeartbeatNotice(snap) }, {
        run: ++this.heartbeatSeq,
        autoWake: this.notifyOnSettle.get(jobId) === true,
        lowPriority: true,
        originSessionId: snap.originSessionId,
      });
    }, intervalMs);
    timer.unref();
    this.jobHeartbeatTimers.set(jobId, timer);
  }

  private hasActiveFiniteWorkForSession(sessionId: string | undefined): boolean {
    for (const item of this.registry.listForSession(sessionId)) {
      if (!item.active || !item.finite) continue;
      if (item.kind === "job") {
        if (this.notifyOnSettle.get(item.id) !== true) continue;
        try {
          if (this.pool?.status(item.id).parked === true) continue;
        } catch { continue; }
      }
      return true;
    }
    return false;
  }

  private onTimerFired(timer: TimerItem): void {
    if (timer.kind === "follow_up") {
      this.ledger.put(timer.id, { text: timerNotice(timer) }, { originSessionId: timer.originSessionId });
      return;
    }
    if (timer.sessionMode === "fresh" && this.pool !== undefined) {
      void this.startFreshScheduledTask(timer).catch((error: unknown) => {
        const ctx = this.gate.ctx;
        if (ctx !== undefined) this.reportLifecycleFailure(error, ctx);
        else process.stderr.write(`dispatch: scheduled task failed: ${error instanceof Error ? error.message : String(error)}\n`);
      });
      return;
    }
    this.ledger.put(`${timer.id}:${timer.lastRunAt ?? Date.now()}`, { text: timerNotice(timer) });
  }

  private async startFreshScheduledTask(timer: TimerItem): Promise<void> {
    if (this.pool === undefined) return;
    const ctx = this.gate.ctx;
    const cwd = ctx?.cwd ?? process.cwd();
    const allowed = await this.allowBackgroundTaskStart({ type: "task_start", task: timer.prompt, cwd });
    if (!allowed) return;
    const job = await this.pool.startAsync({
      task: timer.prompt, cwd, inheritedModel: inheritedModelReference(ctx?.model, ctx?.thinkingLevel), originSessionId: this.gate.sessionId(),
    });
    this.notifyOnSettle.set(job.id, true);
    this.armJobHeartbeat(job.id);
  }

  private runTaskStopHook(job: JobSnapshot, ctx: ExtensionContext): void {
    const fn = this.host.onTaskLifecycleEvent;
    if (fn === undefined) return;
    const boundedJob: JobSnapshot = job.result !== undefined && job.result.length > HOOK_RESULT_CAP
      ? { ...job, result: `${job.result.slice(0, HOOK_RESULT_CAP)}\n[truncated]` }
      : { ...job };
    const promise = Promise.resolve()
      .then(() => fn({ type: "task_stop", job: boundedJob }, ctx))
      .then((decision) => {
        if (decision.action !== "continue") {
          throw new Error(decision.reason ?? `task_stop does not allow action "${decision.action}"`);
        }
      })
      .catch((error: unknown) => this.reportLifecycleFailure(error, ctx))
      .finally(() => {
        this.activeHooks.delete(promise);
        if (this.settledHooks.get(job.id) === promise) this.settledHooks.delete(job.id);
      });
    this.settledHooks.set(job.id, promise);
    this.activeHooks.add(promise);
  }

  private onJobSettled(job: JobSnapshot): void {
    this.clearJobHeartbeat(job.id);
    this.ledger.discard(`${job.id}:hb`);
    this.ledger.discard(`${job.id}${MILESTONE_PREFIX}`, true);
    this.recordUsage(job);
    const ctx = this.gate.ctx;
    if (ctx !== undefined) this.runTaskStopHook(job, ctx);
    const autoWake = this.notifyOnSettle.get(job.id);
    if (autoWake === undefined) return;
    this.notifyOnSettle.delete(job.id);
    this.ledger.put(job.id, { text: jobNotice(job) }, { run: job.run, autoWake, originSessionId: job.originSessionId });
  }

  /** A worker's tokens are billed to the same account but spent in another process: record them. */
  private recordUsage(job: JobSnapshot): void {
    if (job.runUsage === undefined) return;
    try {
      this.gate.pi?.appendEntry(this.host.usageEntryType ?? "dispatch:task-usage", {
        jobId: job.id, status: job.status, createdAt: job.createdAt, startedAt: job.startedAt, finishedAt: job.finishedAt, ...job.runUsage,
      });
    } catch {
      // A stale `pi` mid session switch: the usage is still on the job.
    }
  }

  private onSessionStart(ctx: ExtensionContext, reason: string | undefined): void {
    const sessionId = this.gate.sessionId();
    for (const meta of this.bg.reconcile(sessionId)) {
      if (!this.ledger.has(meta.id)) this.ledger.put(meta.id, { text: exitNotice(this.bg.report(meta.id)) }, { originSessionId: sessionId });
    }
    if (!this.canDelegate) return;
    this.boardFor(sessionId);
    if (reason === "reload") this.agentsCache = undefined;
    else this.timers.dropOtherSessions(sessionId);
    this.timers.fold(ctx.sessionManager.getEntries(), sessionId);
    // F39: claim inbox ownership before loading target schedules so a second host never double-fires.
    this.openInbox();
    if (this.inbox?.owns() === true) this.timers.loadSchedules();
    this.pruneOldStateFiles();
  }

  /** Remove stale worker session logs and session boards past 7-day retention (F39). */
  private pruneOldStateFiles(): void {
    const cutoff = Date.now() - STATE_RETENTION_MS;
    const keep = new Set((this.pool?.list() ?? []).map((job) => job.sessionPath));
    if (this.board?.path !== undefined) keep.add(this.board.path);
    for (const sub of ["sessions", "boards"] as const) {
      this.pruneJsonlDir(join(this.stateDir(), sub), cutoff, keep);
    }
  }

  private pruneJsonlDir(dir: string, cutoff: number, keep: ReadonlySet<string>): void {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const full = join(dir, name);
      if (keep.has(full)) continue;
      try {
        if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
      } catch { /* raced or vanished */ }
    }
  }

  private openInbox(): void {
    const target = this.inboxTarget();
    if (target === undefined || this.inbox !== undefined) return;
    const spool = new InboxSpool({
      stateDir: this.stateDir(), target,
      deliver: (key, event) => {
        if (this.gate.ctx === undefined) return false;
        if (!this.ledger.has(`inbox:${key}`)) this.ledger.put(`inbox:${key}`, { text: inboxNotice(target, event) });
        return true;
      },
    });
    spool.open();
    this.inbox = spool;
  }

  private shouldDrain(ctx: ExtensionContext): boolean {
    return this.role !== "root" || ctx.mode === "print" || ctx.mode === "json";
  }

  private shouldDetachDaemons(mode: string | undefined): boolean {
    return this.role === "root" && (mode === "print" || mode === "json");
  }

  private reportProgressTool(): ToolDefinition {
    const worker = this.worker!;
    return {
      name: "report_progress",
      label: "Report Progress",
      description: "Report a one-line milestone to the parent without ending this run; notifyParent: true wakes the parent with it.",
      parameters: Type.Object({
        summary: Type.String({ description: "Single-line milestone or status" }),
        notifyParent: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, rawParams) {
        const params = rawParams as { summary: string; notifyParent?: boolean };
        const summary = singleLine(params.summary, 200);
        worker.emit({ type: "progress", turns: worker.turns(), steps: worker.nextStep(), phase: "report", summary, ...(params.notifyParent === true ? { notifyParent: true } : {}) });
        return { content: [{ type: "text", text: summary.length > 0 ? `Progress reported: ${summary}` : "Progress reported." }], details: { summary } };
      },
    };
  }

  private tools(): { bashTool: ToolDefinition; others: ToolDefinition[] } {
    const sessionId = (): string | undefined => this.gate.sessionId();
    const renderers = { ...defaultToolRenderers(), ...(this.host.ui?.toolRenderers ?? {}) };
    const withRenderer = (tool: ToolDefinition): ToolDefinition => ({ ...tool, ...renderers[tool.name] });
    const bashTool = withRenderer(createDispatchBashTool(this.bg, sessionId, this.host.syncWindowMs) as unknown as ToolDefinition);
    const others: ToolDefinition[] = [
      ...createStatusTools({
        registry: this.registry, ledger: this.ledger, pollGuard: this.pollGuard, bg: this.bg,
        foregroundWaits: this.foregroundWaits, foregroundBudgetSeconds: this.host.foregroundBudgetSeconds,
        heartbeatIntervalMs: this.host.heartbeatIntervalMs,
        unknownRefHint: this.host.ui?.unknownRefHint,
        scope: this.canDelegate ? "all" : "own",
      }),
      createTimerTool(this.timers, this.effectiveRole, sessionId),
    ];
    if (this.role === "task-worker") others.push(this.reportProgressTool());
    if (this.pool !== undefined) {
      others.push(createTaskTool({
        pool: this.pool, ledger: this.ledger, gate: this.gate, host: this.host, agents: () => this.agents(), notifyOnSettle: this.notifyOnSettle,
        foregroundWaits: this.foregroundWaits, onJobChange: (fn) => this.onJobChange(fn),
        onJobBackgrounded: (jobId) => this.armJobHeartbeat(jobId),
        awaitSettledHooks: async (jobId) => { await this.settledHooks.get(jobId); },
        peerForkEntries: (name) => this.peerForkEntries(name), postBrief: (job) => this.postBrief(job),
      }) as unknown as ToolDefinition);
      if (this.host.onOutbox !== undefined || this.inboxTarget() !== undefined) {
        others.push(createOutboxTool(this.host, sessionId, (text) => this.gate.ctx?.ui.notify(text, "info")) as unknown as ToolDefinition);
      }
    }
    others.push(...this.boardTools());
    return { bashTool, others: others.map(withRenderer) };
  }

  private async onSessionShutdown(reason: string, ctx: ExtensionContext | undefined): Promise<void> {
    const mode = ctx?.mode ?? this.gate.ctx?.mode;
    this.gate.onSessionShutdown();
    if (reason !== "quit") return;
    if (this.shouldDetachDaemons(mode)) this.bg.detachDaemons();
    await this.shutdown();
  }

  /** Preserve active in-flight job_* and bg_* handles across BOTH manual and mid-tool-loop automatic
   * compaction on BOTH root and subagents, persisting once via `{ triggerTurn: false }` and
   * injecting once into `context_with_system` until the persisted entry appears in projection. */
  private mountCompactionSnapshot(pi: ExtensionAPI): void {
    let pending: { checkpointId: string; sessionId: string | undefined; text: string } | undefined;
    const clearPending = (): void => { pending = undefined; };
    pi.on("session_start", clearPending);
    pi.on("session_tree", clearPending);
    pi.on("session_shutdown", clearPending);
    pi.on("session_compact", (_event, ctx) => {
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? this.gate.sessionId();
      const checkpointId = findLatestCompactionCheckpointId(ctx?.sessionManager?.getBranch?.() ?? []);
      const snapshot = this.registry.inFlightSnapshot(sessionId);
      if (checkpointId === undefined || snapshot === undefined) {
        pending = undefined;
        return;
      }
      pending = { checkpointId, sessionId, text: snapshot };
      try {
        pi.sendMessage(
          { customType: DISPATCH_IN_FLIGHT_TYPE, content: snapshot, display: false, details: { checkpointId, sessionId } },
          { triggerTurn: false },
        );
        this.ledger.suppressNextCompactedSummary();
      } catch { /* best effort; context_with_system still preserves immediate visibility */ }
    });
    pi.on("context_with_system", (event, ctx) => {
      if (pending === undefined) return undefined;
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? this.gate.sessionId();
      const currentCheckpoint = findLatestCompactionCheckpointId(ctx?.sessionManager?.getBranch?.() ?? []);
      const stillActive = this.registry.listForSession(sessionId).some((item) => item.active);
      if (sessionId !== pending.sessionId || currentCheckpoint !== pending.checkpointId || !stillActive) {
        pending = undefined;
        return undefined;
      }
      if (hasCompactionSnapshotMessage(event.messages, pending.checkpointId)) {
        pending = undefined;
        return undefined;
      }
      const injected = {
        role: "custom" as const,
        customType: DISPATCH_IN_FLIGHT_TYPE,
        content: pending.text,
        display: false,
        details: { checkpointId: pending.checkpointId, sessionId },
        timestamp: Date.now(),
      };
      return { messages: [...event.messages, injected as (typeof event.messages)[number]] };
    });
  }

  /** Bind this runtime to the `pi` of the session now loading (startup, `/reload`, a switch). */
  mount(pi: ExtensionAPI): void {
    const { bashTool, others } = this.tools();
    let bashMounted = false;
    this.gate.bindPi(pi);
    this.ledger.bindEvents(pi, (ctx, reason) => {
      if (!bashMounted) {
        bashMounted = true;
        const externalBash = typeof pi.getAllTools === "function"
          && pi.getAllTools().some((tool) => tool.name === "bash" && tool.sourceInfo.source !== "builtin");
        if (!externalBash) pi.registerTool(bashTool);
      }
      this.drainHorizonAt = undefined;
      this.onSessionStart(ctx, reason);
    });
    bindDispatchViews(pi, this);
    this.mountCompactionSnapshot(pi);
    pi.on("cache_warming_decision", (event, ctx) => {
      const sessionId = ctx?.sessionManager?.getSessionId?.() ?? this.gate.sessionId();
      return shouldForceCacheWarm(
        event,
        this.hasActiveFiniteWorkForSession(sessionId),
        this.gate.defaultAutoWake(sessionId),
      );
    });
    pi.on("before_agent_start", (event) => {
      if (event.messageType === "user") this.drainHorizonAt = undefined;
    });
    pi.on("agent_settled", async (_event, ctx) => {
      if (!this.shouldDrain(ctx)) return;
      if (this.host.drainMaxMs !== undefined && this.drainHorizonAt === undefined) {
        this.drainHorizonAt = Date.now() + this.host.drainMaxMs;
      }
      await this.barrier.drain();
      const anyFinite = [this.settleSource(), ...(this.host.settleSources?.() ?? [])].some((s) => s.finiteWork().length > 0);
      if (!anyFinite) this.drainHorizonAt = undefined;
    });
    pi.on("session_shutdown", (event, ctx) => this.onSessionShutdown(event.reason, ctx));
    for (const tool of others) pi.registerTool(tool);
    installApprovalGuard(pi, this.host, this.effectiveRole);
  }

  async shutdown(): Promise<void> {
    this.gate.onSessionShutdown();
    clearTimeout(this.stallTimer);
    for (const timer of this.jobHeartbeatTimers.values()) clearInterval(timer);
    this.jobHeartbeatTimers.clear();
    this.drainHorizonAt = undefined;
    this.timers.stop();
    this.inbox?.close();
    this.inbox = undefined;
    await Promise.all([this.bg.shutdown(), this.pool?.shutdown()]);
    await Promise.allSettled([...this.activeHooks]);
    this.releaseSignalCleanup();
  }
}
