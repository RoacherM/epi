// Request Budget Guardrail: portable Pi extension (dual-entry, zero Paco coupling).
//   - `export default` for native `pi -e dist/extensions/request-budget/index.js`
//   - `createRequestBudgetExtension(options)` for hosts (Paco or custom harnesses)
//
// Scope: best-effort, fidelity-preserving request reduction driven by `model.inputLimits`
// (plus documented cloud defaults for known cloud providers/transports):
//   1. `turn_end`: on completed turns crossing the soft watermark, persistently replaces ONLY
//      images positively confirmed as delivered in a sent `context` payload during this session
//      (preserving earlier drafts, `event.continue`, unread `toolResultEntryIds`, and any image
//      omitted before delivery across turns or session reopens).
//   2. `context`: canonical AgentMessage[] reduction before provider serialization
//      (seen images -> per-message grouped cap -> oversized toolResult logs -> per-image unread
//      trimming), emitting an observable warning (UI notify or stderr in headless/json mode)
//      whenever reduction runs or the payload still exceeds the hard budget.
//   3. `agent_settled`: respects `compaction.enabled`, skips aborted/failed runs, measures the
//      compaction- and edit-aware projection (excluding the active user turn from reclaimable
//      history), and awaits Pi's native `ctx.compact()` before `prompt()` resolves.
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
  collectImageFingerprints,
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
  collectImageFingerprints,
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
  /** Optional sink for budget notices (called in addition to UI notify / headless stderr). */
  readonly onNotice?: (message: string, level: "info" | "warning") => void;
  /** Whether to trigger Pi's native `ctx.compact()` on `agent_settled` when pure text exceeds
   * the soft byte watermark and reclaimable prior-turn history exists. Default: true. */
  readonly compactOnSettle?: boolean;
  /** Minimum reclaimable prior-turn history bytes ratio before triggering `ctx.compact()`. */
  readonly minReclaimableRatio?: number;
}

const DEFAULT_MIN_RECLAIMABLE_RATIO = 0.2;
const VIRTUAL_MODEL_API = "pi-virtual";

function isDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PACO_REQUEST_BUDGET === "0" || env.PI_REQUEST_BUDGET === "0";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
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
    ? `Request budget: ${parts.join(", ")} (${formatBytes(stats.bytesBefore)} → ${formatBytes(stats.bytesAfter)}).`
    : `Request budget: payload (${formatBytes(stats.bytesAfter)}) exceeds provider budget with no removable images or tool logs.`;
  return stillOverHardLimit && parts.length > 0
    ? `${base} Payload still exceeds provider budget after best-effort reduction.`
    : base;
}

function emitNotice(
  ctx: ExtensionContext,
  options: RequestBudgetOptions,
  message: string,
  level: "info" | "warning",
): void {
  options.onNotice?.(message, level);
  if (ctx.hasUI) {
    ctx.ui?.notify?.(message, level);
  } else if (level === "warning") {
    // Headless / print / json runs have a no-op UI; stderr stays visible without corrupting JSON stdout.
    process.stderr.write(`[request-budget] ${message}\n`);
  }
}

function activeToolCount(pi: ExtensionAPI): number {
  return typeof pi.getActiveTools === "function" ? pi.getActiveTools().length : 8;
}

function isAutoCompactionEnabled(pi: ExtensionAPI): boolean {
  if (typeof pi.getSettings !== "function") return true;
  return pi.getSettings()?.compaction?.enabled !== false;
}

/** For a virtual model (`api === "pi-virtual"`) without explicit inputLimits, resolve the latest
 * known physical response model from the conversation so subsequent turns enforce its limits. */
function resolveEffectiveModel(
  ctx: ExtensionContext,
  messages: readonly AgentMessage[],
): ExtensionContext["model"] {
  const model = ctx.model;
  if (model === undefined || model.api !== VIRTUAL_MODEL_API || model.inputLimits !== undefined) {
    return model;
  }
  const registry = ctx.modelRegistry;
  if (typeof registry?.find !== "function") return model;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string; stopReason?: string; provider?: string; model?: string };
    if (msg.role !== "assistant" || msg.stopReason === "error" || msg.stopReason === "aborted") continue;
    if (typeof msg.provider === "string" && typeof msg.model === "string") {
      const physical = registry.find(msg.provider, msg.model);
      if (physical !== undefined && physical.api !== VIRTUAL_MODEL_API) return physical;
    }
  }
  return model;
}

function resolveForContext(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  options: RequestBudgetOptions,
  messages: readonly AgentMessage[],
) {
  const effectiveModel = resolveEffectiveModel(ctx, messages);
  const limits = (options.resolveLimits ?? resolveEffectiveInputLimits)(effectiveModel);
  if (limits === undefined) return undefined;
  const budget = computeBudget(limits, options);
  const measureOptions: MeasureOptions = {
    systemPromptBytes: estimateSystemPromptBytes(ctx.getSystemPrompt()),
    toolSchemaBytes: estimateToolSchemaBytes(activeToolCount(pi)),
    groupToolResults: groupsConsecutiveToolResults(effectiveModel),
  };
  return { limits, budget, measureOptions };
}

/** Estimate bytes strictly before the active user turn (all non-system messages prior to the last
 * `user` message), so a single user interaction with tool calls does not trigger a no-op compact. */
function estimateReclaimableHistoryBytes(messages: readonly AgentMessage[]): number {
  const nonSystem = messages.filter((m) => (m as { role?: string }).role !== "system");
  let lastUserIndex = -1;
  for (let i = nonSystem.length - 1; i >= 0; i -= 1) {
    if ((nonSystem[i] as { role?: string }).role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex <= 0) return 0;
  let bytes = 0;
  for (let i = 0; i < lastUserIndex; i += 1) {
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
  /** Positive allowlist of image fingerprints confirmed surviving in at least one sent `context`
   * payload during this session. Never persistently erases images whose delivery was not proven. */
  const deliveredFingerprints = new Set<string>();

  pi.on("session_start", () => {
    lastCompactedLeafId = undefined;
    lastTurnOutcome = undefined;
    deliveredFingerprints.clear();
  });

  pi.on("before_agent_start", () => {
    lastTurnOutcome = undefined;
  });

  pi.on("turn_end", (event, ctx) => {
    lastTurnOutcome = event.outcome;
    const contextMessages = event.context.contextEntries.flatMap((entry) => entry.messages);
    const resolved = resolveForContext(pi, ctx, options, contextMessages);
    if (resolved === undefined) return undefined;
    const persistedIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
    const result = buildTurnEndImageEdits(event, persistedIds, resolved.budget, {
      ...resolved.measureOptions,
      deliveredFingerprints,
    });
    if (result.drafts.length === 0) return undefined;
    emitNotice(
      ctx,
      options,
      `Request budget: cleared ${result.removedImages} seen image${result.removedImages === 1 ? "" : "s"} (-${formatBytes(result.savedBytes)}) to stay within provider limits.`,
      "info",
    );
    return {
      entries: [...event.entries, ...result.drafts],
      continue: event.continue,
    };
  });

  pi.on("context", (event, ctx) => {
    const resolved = resolveForContext(pi, ctx, options, event.messages);
    if (resolved === undefined) {
      for (const fp of collectImageFingerprints(event.messages)) deliveredFingerprints.add(fp);
      return undefined;
    }
    const reduced = reduceCanonicalContext(event.messages, resolved.budget, resolved.measureOptions);
    const sentMessages = reduced.changed ? reduced.messages : event.messages;
    for (const fp of collectImageFingerprints(sentMessages)) deliveredFingerprints.add(fp);
    if (!reduced.changed && !reduced.stillOverHardLimit) return undefined;
    emitNotice(ctx, options, formatContextNotice(reduced), "warning");
    return reduced.changed ? { messages: reduced.messages } : undefined;
  });

  if (options.compactOnSettle !== false) {
    pi.on("agent_settled", async (event, ctx) => {
      if (event.aborted || lastTurnOutcome !== "completed" || !ctx.isIdle()) return;
      if (!isAutoCompactionEnabled(pi)) return;
      const branch = ctx.sessionManager.getBranch();
      const leaf = branch[branch.length - 1];
      if (!leaf || leaf.type === "compaction" || leaf.id === lastCompactedLeafId) return;
      const messages = ctx.sessionManager.buildSessionProjection().messages;
      const resolved = resolveForContext(pi, ctx, options, messages);
      if (resolved === undefined || resolved.budget.softBytes === undefined || resolved.budget.maxRequestBytes === undefined) {
        return;
      }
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
