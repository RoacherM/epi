// The portable dispatch extension's shared contracts. Everything under `src/extensions/dispatch/`
// imports only Node built-ins, the public Pi SDK, pi-tui, typebox and its own siblings.
// A host such as Paco plugs its own wiring in through `DispatchHostAdapter`.
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import type { JobSnapshot } from "./worker-host.js";

export const DISPATCH_EXT_VERSION = "0.1.0";

/** Process-wide registry key: the default `pi -e` entry keeps its process tables here so a
 * `/reload` (which re-runs the factory with a fresh `pi`) finds the children it already owns. */
export const DISPATCH_RUNTIME_SYMBOL = Symbol.for("pi.dispatch.runtime.v1");

/** Inherited by every worker and every command a worker runs; `>= 1` seals the single-layer
 * topology. */
export const DISPATCH_DEPTH_ENV = "PI_DISPATCH_DEPTH";
export const DISPATCH_INBOX_ENV = "PI_DISPATCH_INBOX";

/** The custom message type every dispatch notification uses. */
export const DISPATCH_NOTIFY_TYPE = "dispatch:notify";
export const DISPATCH_IN_FLIGHT_TYPE = "dispatch:in-flight";
export const DISPATCH_TIMER_ENTRY = "dispatch:timer";

export type DispatchRole = "root" | "task-worker" | "peer-worker";
export type WorkspaceMode = "inherit" | "branch" | "share";
export type SteerStrategy = "steer" | "enqueue" | "interrupt";
export type DispatchItemKind = "bg" | "job" | "tm";

export type JobStatus = "queued" | "running" | "completed" | "partial" | "failed" | "cancelled";
export type BgStatus = "running" | "exited" | "cancelled" | "lost";
export type TimerStatus = "pending" | "fired" | "cancelled";
export type DispatchItemStatus = JobStatus | BgStatus | TimerStatus;

/** One row of the unified `bg_*` / `job_*` / `tm_*` registry that `task_status`, `task_wait` and
 * `task_cancel` route over. `finite` work keeps a print-mode root or a worker alive at settle. */
export interface DispatchItemSummary {
  id: string;
  kind: DispatchItemKind;
  name?: string;
  status: DispatchItemStatus;
  label: string;
  active: boolean;
  finite: boolean;
  startedAt: number;
  finishedAt?: number;
  /** When finite work is killed or fires at the latest; bounds the settle drain. */
  deadlineAt?: number;
  /** Session that owns this item, used to scope footers, compaction snapshots, and cache warming. */
  sessionId?: string;
}

export interface DispatchItemReport {
  summary: DispatchItemSummary;
  text: string;
  details?: Record<string, unknown>;
}

export interface CancelOptions {
  forceDirty?: boolean;
}

/** One kind of dispatch item. `resolve` maps what the model typed (an id, a unique id prefix, or a
 * task name) to the canonical id, or undefined when this provider does not own it. */
export interface DispatchItemProvider {
  readonly kind: DispatchItemKind;
  resolve(ref: string): string | undefined;
  list(): DispatchItemSummary[];
  report(id: string): DispatchItemReport;
  wait(id: string, signal?: AbortSignal): Promise<void>;
  cancel(id: string, options: CancelOptions): Promise<DispatchItemReport>;
}

export type TaskLifecycleEvent =
  | { type: "task_start"; agent?: string; task: string; cwd: string }
  | { type: "task_stop"; job: JobSnapshot };

export interface LifecycleDecision {
  action: "continue" | "block" | "cancel" | "transform" | "replace";
  reason?: string | undefined;
}

export type ToolCallClass = "allow" | "defer" | "block";

export interface OutboxItem {
  action: "notify" | "ask";
  summary: string;
  details?: string;
  dedupKey?: string;
  sessionId: string | undefined;
}

export interface DispatchExtraItem {
  id: string;
  active: boolean;
  row: (theme: import("@earendil-works/pi-coding-agent").Theme) => string;
  detail: (theme: import("@earendil-works/pi-coding-agent").Theme) => { title: string; subtitle?: string | undefined; lines: readonly string[] };
}

export interface DispatchUiAdapter {
  /** Host renderers for dispatch tools (Paco passes its transcript components); Pi's defaults
   * apply to any tool not listed. */
  toolRenderers?: Partial<Record<string, Pick<ToolDefinition, "renderCall" | "renderResult">>>;
  /** Host-supplied custom message renderer for `dispatch:notify`. */
  notifyRenderer?: Parameters<import("@earendil-works/pi-coding-agent").ExtensionAPI["registerMessageRenderer"]>[1];
  /** Extra host-managed items (e.g. Paco's `monitor` streams) shown in `/tasks` and counted in the footer. */
  extraItems?: () => readonly DispatchExtraItem[];
  onExtraChange?: (listener: () => void) => () => void;
  /** Optional hint appended when `task_cancel` / `task_status` fails to resolve an ID owned by another host tool. */
  unknownRefHint?: (ref: string) => string | undefined;
}

/** One participant in the settle drain: in-flight finite work and its wake ledger. */
export interface SettleSource {
  finiteWork(): readonly { deadlineAt?: number | undefined }[];
  ledger: {
    hasReady(includeLowPriority?: boolean): boolean;
    flushNow(): void;
    holdFlush(): () => void;
    flushFromDrain(includeLowPriority?: boolean): boolean;
    onPut(listener: () => void): () => void;
  };
}

/** Everything a host may inject. Every field is optional: `pi -e dist/extensions/dispatch/index.js`
 * runs with none of them. */
export interface DispatchHostAdapter {
  /** Root of `bg/`, `boards/`, `inbox/`, `schedules/`, worker capsules and sessions. Default:
   * `<agentDir>/dispatch`. */
  stateDir?: string;
  /** Explicit Pi agent directory for workers and presets. Default: `getAgentDir()`. */
  agentDir?: string;
  /** The Node binary workers run on. Default: `process.execPath`. */
  nodeExecPath?: string;
  /** Override the worker entry script path (used by offline test fixtures). */
  workerPath?: string;
  /** Grace window between SIGTERM and SIGKILL when stopping a worker (ms). */
  killGraceMs?: number;
  /** A module URL exporting `createWorkerSession(capsule, slice, sdk)`; replaces the portable
   * worker's default Pi session assembly (Paco plugs its Manifest/Magpie pipeline in here). */
  workerBootstrapModule?: string;
  /** Default bootstrap only: extension files every worker session loads (e.g. a model provider).
   * Without a host, `PI_DISPATCH_WORKER_EXTENSIONS` (path-delimited) supplies them. */
  workerExtensionPaths?: readonly string[];
  /** Opaque, JSON-serialisable options forwarded to the bootstrap module in every capsule. */
  workerBootstrapOptions?: (request: Record<string, unknown>) => Record<string, unknown>;
  /** `agents/*.md` preset directories; the project one wins on a name clash. */
  agentsDirs?: { global?: string | undefined; project?: string | undefined };
  createConfigError?: (message: string) => Error;
  rewriteOutputText?: (text: string) => string;
  onTaskLifecycleEvent?: (event: TaskLifecycleEvent, ctx: ExtensionContext) => Promise<LifecycleDecision> | LifecycleDecision;
  classifyToolCall?: (call: { toolName: string; input: unknown; role: DispatchRole }) => ToolCallClass;
  onOutbox?: (item: OutboxItem) => void | Promise<void>;
  /** Process names the orphan reaper never signals (terminal multiplexers, build daemons, ...). */
  sharedDaemonNames?: readonly string[];
  /** Binds this root to a named external inbox and schedule target. */
  inboxTarget?: string;
  /** How a user binds the target, for the `schedule` error when none is bound (default: this
   * adapter's `inboxTarget` or `PI_DISPATCH_INBOX`). */
  inboxHint?: string;
  /** Upper bound of the print-mode / worker settle drain. */
  drainMaxMs?: number;
  /** Sync window before `bash` in `"auto"` mode detaches as `bg_<id>` (default 300000 ms). */
  syncWindowMs?: number;
  /** Periodic status heartbeat interval (ms) for active background jobs & non-daemon bg commands
   * (default 600000 ms = 10 min; 0 disables). */
  heartbeatIntervalMs?: number;
  /** Additional host-owned finite work participants (e.g. non-persistent monitors) included in the settle drain. */
  settleSources?: () => readonly SettleSource[];
  /** How long a foreground `task` or `task_wait` call may hold an interactive TUI turn before
   * handing back a receipt and moving to push wake (default 300s; 0 disables). */
  foregroundBudgetSeconds?: number;
  /** How long a named peer may park in `board_wait` before it settles as partial (default 15m). */
  boardIdleMs?: number;
  /** Custom entry type used to record subagent token usage (default `"dispatch:task-usage"`). */
  usageEntryType?: string;
  ui?: DispatchUiAdapter;
}

/** What a usage-reporting worker spent; summed across runs by the host. */
export interface TaskUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

export class DispatchConfigError extends Error {
  override name = "DispatchConfigError";
}
