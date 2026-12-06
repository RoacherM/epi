// Request Budget Guardrail: portable Pi extension (dual-entry, zero Paco coupling).
//   - `export default` for native `pi -e dist/extensions/request-budget/index.js`
//   - `createRequestBudgetExtension(options)` for hosts (Paco or custom harnesses)
//
// Three coordinated defenses driven by `model.inputLimits`:
//   1. `turn_end`: on completed turns crossing the soft watermark, persistently replaces ALL
//      already-seen images with file-path/honest placeholders via `context_edit` (preserving
//      earlier extension drafts, `event.continue`, and unread current-turn images).
//   2. `context`: protocol-agnostic canonical AgentMessage[] enforcement for first turns, forks,
//      model switches, Bedrock parallel toolResult grouping, and single-turn mega-bursts.
//   3. `agent_settled`: once idle, if pure-text request bytes still exceed the soft watermark and
//      reclaimable history exists, triggers Pi's native `ctx.compact()` so `session_before_compact`
//      vetoes, TUI compaction indicators, `session_compact`, and file tracking all work normally.
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

import {
  computeBudget,
  groupsConsecutiveToolResults,
  resolveEffectiveInputLimits,
  type EffectiveInputLimits,
  type RequestBudgetThresholds,
} from "./limits.js";
import { estimateSystemOverheadBytes, measureConversation } from "./measure.js";
import { buildTurnEndImageEdits, reduceCanonicalContext, type ContextReductionStats } from "./reduce.js";

export { computeBudget, groupsConsecutiveToolResults, MIB, resolveEffectiveInputLimits } from "./limits.js";
export type { ComputedBudget, EffectiveInputLimits, RequestBudgetThresholds } from "./limits.js";
export {
  buildFileReadPathMapFromEntries,
  buildFileReadPathMapFromMessages,
  estimateSystemOverheadBytes,
  imagePlaceholderText,
  measureConversation,
  measureMessage,
  replaceAllImagesInContent,
} from "./measure.js";
export { buildTurnEndImageEdits, reduceCanonicalContext } from "./reduce.js";
export type { ContextReductionResult, ContextReductionStats, TurnEndReductionResult } from "./reduce.js";

export interface RequestBudgetOptions extends RequestBudgetThresholds {
  /** Override/customize effective limit resolution for a given model. */
  readonly resolveLimits?: (
    model: ExtensionContext["model"],
  ) => EffectiveInputLimits | undefined;
  /** Whether to trigger Pi's native `ctx.compact()` on `agent_settled` when pure text exceeds
   * the soft byte watermark. Default: true. */
  readonly compactOnSettle?: boolean;
  /** Minimum reclaimable history bytes ratio before triggering `ctx.compact()` on settle. */
  readonly minReclaimableRatio?: number;
}

const DEFAULT_MIN_RECLAIMABLE_RATIO = 0.2;

function isDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PACO_REQUEST_BUDGET === "0" || env.PI_REQUEST_BUDGET === "0";
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatContextNotice(stats: ContextReductionStats): string {
  const parts: string[] = [];
  const totalImgs = stats.removedSeenImages + stats.removedUnreadImages;
  if (totalImgs > 0) parts.push(`omitted ${totalImgs} image${totalImgs === 1 ? "" : "s"}`);
  if (stats.truncatedToolResults > 0) {
    parts.push(`truncated ${stats.truncatedToolResults} oversized tool result${stats.truncatedToolResults === 1 ? "" : "s"}`);
  }
  return `Request budget: ${parts.join(", ")} (${formatMiB(stats.bytesBefore)} → ${formatMiB(stats.bytesAfter)}).`;
}

function activeToolCount(pi: ExtensionAPI): number {
  return typeof pi.getActiveTools === "function" ? pi.getActiveTools().length : 8;
}

function resolveForContext(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: RequestBudgetOptions,
) {
  const limits = (options.resolveLimits ?? resolveEffectiveInputLimits)(ctx.model);
  if (limits === undefined) return undefined;
  const budget = computeBudget(limits, options);
  const systemOverheadBytes = estimateSystemOverheadBytes(ctx.getSystemPrompt(), activeToolCount(pi));
  const groupToolResults = groupsConsecutiveToolResults(ctx.model);
  return { limits, budget, systemOverheadBytes, groupToolResults };
}

function mountRequestBudget(pi: ExtensionAPI, options: RequestBudgetOptions = {}): void {
  if (isDisabledByEnv()) return;

  let lastCompactedLeafId: string | undefined;

  pi.on("session_start", () => {
    lastCompactedLeafId = undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    const resolved = resolveForContext(pi, ctx, options);
    if (resolved === undefined) return undefined;
    const persistedIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
    const result = buildTurnEndImageEdits(event, persistedIds, resolved.budget, {
      systemOverheadBytes: resolved.systemOverheadBytes,
      groupToolResults: resolved.groupToolResults,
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
    const resolved = resolveForContext(pi, ctx, options);
    if (resolved === undefined) return undefined;
    const reduced = reduceCanonicalContext(event.messages, resolved.budget, {
      systemOverheadBytes: resolved.systemOverheadBytes,
      groupToolResults: resolved.groupToolResults,
    });
    if (!reduced.changed) return undefined;
    ctx.ui?.notify?.(formatContextNotice(reduced.stats), "warning");
    return { messages: reduced.messages };
  });

  if (options.compactOnSettle !== false) {
    pi.on("agent_settled", (event, ctx) => {
      if (event.aborted || !ctx.isIdle()) return;
      const resolved = resolveForContext(pi, ctx, options);
      if (resolved === undefined || resolved.budget.softBytes === undefined || resolved.budget.maxRequestBytes === undefined) {
        return;
      }
      const branch = ctx.sessionManager.getBranch();
      const leaf = branch[branch.length - 1];
      if (!leaf || leaf.type === "compaction" || leaf.id === lastCompactedLeafId) return;
      // Measure the compaction- and context_edit-aware session projection so already-cleared
      // images and already-compacted history are never double-counted.
      const messages = ctx.sessionManager.buildSessionProjection().messages;
      if (messages.length < 3) return;
      const measured = measureConversation(messages, {
        systemOverheadBytes: resolved.systemOverheadBytes,
        groupToolResults: resolved.groupToolResults,
      });
      if (measured.totalBytes < resolved.budget.softBytes) return;
      const minRatio = options.minReclaimableRatio ?? DEFAULT_MIN_RECLAIMABLE_RATIO;
      const historyBytes = measured.totalBytes - resolved.systemOverheadBytes;
      if (historyBytes < resolved.budget.maxRequestBytes * minRatio) return;
      lastCompactedLeafId = leaf.id;
      ctx.compact({
        customInstructions: "Summarize earlier conversation concisely to keep serialized request body size well below the provider limit; retain key file paths, constraints, and decisions.",
      });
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
