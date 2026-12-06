// Pure helpers for long-running dispatch heartbeats, Prompt Cache keep-warm decisions,
// and post-compaction in-flight task snapshots (shared by both root and subagent runtimes).
import type { CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult } from "@earendil-works/pi-coding-agent";

import { singleLine } from "./result.js";
import { DISPATCH_IN_FLIGHT_TYPE } from "./types.js";
import { jobLabel, type JobSnapshot } from "./worker-host.js";

/** Default periodic heartbeat interval (10 minutes) for long-running background jobs & bg commands. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 600_000;

/** Maximum safe 32-bit Node timer delay (ms). */
const MAX_NODE_TIMER_MS = 2 ** 31 - 1;

/** Matches @earendil-works/pi-ai CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS ($0.05). */
export const CACHE_WARMING_MIN_SAVINGS_USD = 0.05;

/** Normalize a host/capsule heartbeat interval: 0 disables; non-finite or negative falls back to
 * default; values past Node's 32-bit timer ceiling clamp to MAX_NODE_TIMER_MS instead of 1 ms. */
export function normalizeHeartbeatIntervalMs(raw: number | undefined, fallback = DEFAULT_HEARTBEAT_INTERVAL_MS): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
  if (raw === 0) return 0;
  return Math.min(MAX_NODE_TIMER_MS, Math.max(1, Math.floor(raw)));
}

function formatElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${mins}m` : `${mins}m${rem}s`;
}

/** Lightweight status heartbeat for an active background subagent (zero child LLM summary cost). */
export function jobHeartbeatNotice(job: JobSnapshot, now = Date.now()): string {
  const startedAt = job.startedAt ?? job.createdAt;
  const elapsedSec = Math.max(0, Math.round((now - startedAt) / 1000));
  const idleSec = Math.max(0, Math.round((now - (job.lastActivityAt ?? startedAt)) / 1000));
  const turns = job.turns === undefined ? "" : `, turn ${job.turns}`;
  const activity = job.currentActivity !== undefined
    ? `, now: ${singleLine(job.currentActivity, 100)}`
    : job.lastSummary !== undefined && job.lastSummary.length > 0
      ? `, last: ${singleLine(job.lastSummary, 100)}`
      : "";
  const handle = job.name ?? job.id;
  return [
    `[heartbeat] ${jobLabel(job)} still ${job.status} (${formatElapsed(elapsedSec)} elapsed, last progress ${formatElapsed(idleSec)} ago${turns}, ${job.steps} steps${activity}).`,
    `It will keep running and notify you on completion. Use task_status({ id: "${handle}" }) to inspect, task({ jobId: "${handle}", task }) to steer, or task_cancel({ id: "${handle}" }) to stop it.`,
  ].join("\n");
}

/** Override Pi's pessimistic idle cache-warming stop when this session has active finite background
 * work that will wake it (continuationProbability = 1.0) and warming pays for itself. */
export function shouldForceCacheWarm(
  event: Pick<CacheWarmingDecisionEvent, "action" | "continuationProbability" | "missCost" | "warmCost">,
  hasActiveFiniteWork: boolean,
  canAutoWake: boolean,
): CacheWarmingDecisionEventResult | undefined {
  if (!hasActiveFiniteWork || !canAutoWake) return undefined;
  if (event.action !== "stop" || event.continuationProbability >= 1) return undefined;
  if (!(event.missCost > 0)) return undefined;
  if (event.missCost - event.warmCost < CACHE_WARMING_MIN_SAVINGS_USD) return undefined;
  return { action: "warm" };
}

/** Return the ID of the newest compaction entry on the active branch (avoids Pi's `.find()` duplicate
 * summary matching when identical compaction summaries occur on the branch). */
export function findLatestCompactionCheckpointId(entries: readonly unknown[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as { type?: unknown; id?: unknown } | undefined;
    if (entry?.type === "compaction" && typeof entry.id === "string") return entry.id;
  }
  return undefined;
}

/** Whether `messages` already contains the persisted `dispatch:in-flight` snapshot for `checkpointId`. */
export function hasCompactionSnapshotMessage(messages: readonly unknown[], checkpointId: string): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: unknown; customType?: unknown; details?: { checkpointId?: unknown } } | undefined;
    if (msg?.role === "custom" && msg.customType === DISPATCH_IN_FLIGHT_TYPE && msg.details?.checkpointId === checkpointId) {
      return true;
    }
  }
  return false;
}
