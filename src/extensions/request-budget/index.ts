// Request Budget Guardrail: portable Pi extension (dual-entry, zero Paco coupling).
//   - `export default` for native `pi -e dist/extensions/request-budget/index.js`
//   - `createRequestBudgetExtension(options)` for hosts (Paco or custom harnesses)
//
// Scope: best-effort, fidelity-preserving request reduction driven by `model.inputLimits`
// (plus documented cloud defaults for known cloud providers/transports):
//   1. `turn_end`: on completed turns crossing the soft watermark, persistently replaces
//      delivered seen images via `context_edit` (preserving earlier drafts, `event.continue`,
//      unread `toolResultEntryIds`, and images that were never delivered to the model).
//   2. `context`: canonical AgentMessage[] reduction before provider serialization
//      (seen images -> per-message grouped cap -> oversized toolResult logs -> per-image unread
//      trimming), emitting an explicit warning if the payload still exceeds the hard budget.
//   3. `agent_settled`: respects `compaction.enabled`, skips aborted/failed runs, measures the
//      compaction- and edit-aware projection (excluding current turn from reclaimable history),
//      and awaits Pi's native `ctx.compact()` before `prompt()` resolves so callers never race.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

import {
  computeBudget,
  groupsConsecutiveToolResults,
  resolveEffectiveInputLimits,
  type EffectiveInputLimits,
  type RequestBudgetThresholds,
} from "./limits.js";
import {
  estimateSystemPromptBytes,
  estimateToolSchemaBytes,
  measureConversation,
  measureMessage,
  type MeasureOptions,
} from "./measure.js";
import {
  buildTurnEndImageEdits,
  reduceCanonicalContext,
  type ContextReductionResult,
} from "./reduce.js";

export { computeBudget, groupsConsecutiveToolResults, MIB, resolveEffectiveInputLimits } from "./limits.js";
export type { ComputedBudget, EffectiveInputLimits, RequestBudgetThresholds } from "./limits.js";
export {
  buildFileReadPathMapFromEntries,
  buildFileReadPathMapFromMessages,
  estimateSystemOverheadBytes,
  estimateSystemPromptBytes,
  estimateToolSchemaBytes,
  imageFingerprint,
  imagePlaceholderText,
  measureConversation,
  measureMessage,
  replaceAllImagesInContent,
} from "./measure.js";
export { buildTurnEndImageEdits, isHardExceeded, reduceCanonicalContext } from "./reduce.js";
export type { ContextReductionResult, ContextReductionStats, TurnEndReductionResult } from "./reduce.js";

export interface RequestBudgetOptions extends RequestBudgetThresholds {
  /** Override/customize effective limit resolution for a given model. */
  readonly resolveLimits?: (
    model: ExtensionContext["model"],
  ) => EffectiveInputLimits | undefined;
  /** Whether to trigger Pi's native `ctx.compact()` on `agent_settled` when pure text exceeds
   * the soft byte watermark and reclaimable history exists. Default: true. */
  readonly compactOnSettle?: boolean;
  /** Minimum reclaimable older-history bytes ratio before triggering `ctx.compact()` on settle. */
  readonly minReclaimableRatio?: number;
}

const DEFAULT_MIN_RECLAIMABLE_RATIO = 0.2;

function isDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PACO_REQUEST_BUDGET === "0" || env.PI_REQUEST_BUDGET === "0";
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatContextNotice(result: ContextReductionResult): string {
  const { stats, stillOverHardLimit } = result;
  const parts: string[] = [];
  const totalImgs = stats.removedSeenImages + stats.removedUnreadImages;
  if (totalImgs > 0) parts.push(`omitted ${totalImgs} image${totalImgs === 1 ? "" : "s"}`);
  if (stats.truncatedToolResults > 0) {
    parts.push(`truncated ${stats.truncatedToolResults} oversized tool result${stats.truncatedToolResults === 1 ? "" : "s"}`);
  }
  const base = parts.length > 0
    ? `Request budget: ${parts.join(", ")} (${formatMiB(stats.bytesBefore)} → ${formatMiB(stats.bytesAfter)}).`
    : `Request budget: payload (${formatMiB(stats.bytesAfter)}) exceeds provider budget with no removable images or tool logs.`;
  return stillOverHardLimit && parts.length > 0
    ? `${base} Payload still exceeds provider budget after best-effort reduction.`
    : base;
}

function activeToolCount(pi: ExtensionAPI): number {
  return typeof pi.getActiveTools === "function" ? pi.getActiveTools().length : 8;
}

function isAutoCompactionEnabled(pi: ExtensionAPI): boolean {
  if (typeof pi.getSettings !== "function") return true;
  return pi.getSettings()?.compaction?.enabled !== false;
}

function resolveForContext(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: RequestBudgetOptions,
) {
  const limits = (options.resolveLimits ?? resolveEffectiveInputLimits)(ctx.model);
  if (limits === undefined) return undefined;
  const budget = computeBudget(limits, options);
  const measureOptions: MeasureOptions = {
    systemPromptBytes: estimateSystemPromptBytes(ctx.getSystemPrompt()),
    toolSchemaBytes: estimateToolSchemaBytes(activeToolCount(pi)),
    groupToolResults: groupsConsecutiveToolResults(ctx.model),
  };
  return { limits, budget, measureOptions };
}

/** Estimate bytes strictly in older history (excluding system messages and the latest user/assistant
 * exchange) so single-turn spikes with zero reclaimable history do not spuriously trigger compact. */
function estimateReclaimableHistoryBytes(messages: readonly AgentMessage[]): number {
  const nonSystem = messages.filter((m) => (m as { role?: string }).role !== "system");
  if (nonSystem.length <= 2) return 0;
  let bytes = 0;
  for (let i = 0; i < nonSystem.length - 2; i += 1) {
    bytes += measureMessage(nonSystem[i]!).bytes;
  }
  return bytes;
}

function runSerializedCompaction(ctx: ExtensionContext): Promise<void> {
  return new Promise<void>((resolve) => {
    ctx.compact({
      customInstructions: "Summarize earlier conversation concisely to keep serialized request body size well below the provider limit; retain key file paths, constraints, and decisions.",
      onComplete: () => resolve(),
      onError: () => resolve(),
    });
  });
}

function mountRequestBudget(pi: ExtensionAPI, options: RequestBudgetOptions = {}): void {
  if (isDisabledByEnv()) return;

  let lastCompactedLeafId: string | undefined;
  let lastTurnOutcome: "completed" | "error" | "aborted" | undefined;
  let lastUndeliveredFingerprints: ReadonlySet<string> = new Set();

  pi.on("session_start", () => {
    lastCompactedLeafId = undefined;
    lastTurnOutcome = undefined;
    lastUndeliveredFingerprints = new Set();
  });

  pi.on("before_agent_start", () => {
    lastTurnOutcome = undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    lastTurnOutcome = event.outcome;
    const undelivered = lastUndeliveredFingerprints;
    lastUndeliveredFingerprints = new Set();
    const resolved = resolveForContext(pi, ctx, options);
    if (resolved === undefined) return undefined;
    const persistedIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
    const result = buildTurnEndImageEdits(event, persistedIds, resolved.budget, {
      ...resolved.measureOptions,
      undeliveredFingerprints: undelivered,
    });
    if (result.drafts.length === 0) return undefined;
    ctx.ui?.notify?.(
      `Request budget: cleared ${result.removedImages} seen image${result.removedImages === 1 ? "" : "s"} (-${formatMiB(result.savedBytes)}) to stay within provider limits.`,
      "info",
    );
    return {
      entries: [...event.entries, ...result.drafts],
      continue: event.continue,
    };
  });

  pi.on("context", (event, ctx) => {
    lastUndeliveredFingerprints = new Set();
    const resolved = resolveForContext(pi, ctx, options);
    if (resolved === undefined) return undefined;
    const reduced = reduceCanonicalContext(event.messages, resolved.budget, resolved.measureOptions);
    lastUndeliveredFingerprints = reduced.undeliveredFingerprints;
    if (!reduced.changed && !reduced.stillOverHardLimit) return undefined;
    ctx.ui?.notify?.(formatContextNotice(reduced), "warning");
    return reduced.changed ? { messages: reduced.messages } : undefined;
  });

  if (options.compactOnSettle !== false) {
    pi.on("agent_settled", async (event, ctx) => {
      if (event.aborted || lastTurnOutcome !== "completed" || !ctx.isIdle()) return;
      if (!isAutoCompactionEnabled(pi)) return;
      const resolved = resolveForContext(pi, ctx, options);
      if (resolved === undefined || resolved.budget.softBytes === undefined || resolved.budget.maxRequestBytes === undefined) {
        return;
      }
      const branch = ctx.sessionManager.getBranch();
      const leaf = branch[branch.length - 1];
      if (!leaf || leaf.type === "compaction" || leaf.id === lastCompactedLeafId) return;
      const messages = ctx.sessionManager.buildSessionProjection().messages;
      const measured = measureConversation(messages, resolved.measureOptions);
      if (measured.totalBytes < resolved.budget.softBytes) return;
      const minRatio = options.minReclaimableRatio ?? DEFAULT_MIN_RECLAIMABLE_RATIO;
      const reclaimableBytes = estimateReclaimableHistoryBytes(messages);
      if (reclaimableBytes < resolved.budget.maxRequestBytes * minRatio) return;
      lastCompactedLeafId = leaf.id;
      await runSerializedCompaction(ctx);
    });
  }
}

export function createRequestBudgetExtension(options: RequestBudgetOptions = {}): ExtensionFactory {
  return (pi) => {
    mountRequestBudget(pi, options);
  };
}

export default function requestBudgetExtension(pi: ExtensionAPI): void {
  mountRequestBudget(pi);
}
