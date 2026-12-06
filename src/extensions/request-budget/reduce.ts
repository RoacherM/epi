// Pure reduction algorithms for Request Budget Guardrail:
//   1. buildTurnEndImageEdits: persistent `context_edit` drafts replacing delivered seen images
//      with file-path/honest placeholders when soft watermark is crossed on a completed turn.
//   2. reduceCanonicalContext: best-effort canonical AgentMessage[] budget enforcement:
//      Pass 1 seen images -> Pass 2 per-message cap -> Pass 3 oversized toolResult text
//      (marker-inclusive, clean UTF-8) -> Pass 4 per-image unread trimming (never whole-message).
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntryDraft, TurnEndEvent } from "@earendil-works/pi-coding-agent";

import type { ComputedBudget } from "./limits.js";
import {
  buildFileReadPathMapFromEntries,
  buildFileReadPathMapFromMessages,
  imageFingerprint,
  imagePlaceholderText,
  isExcludedFromContext,
  measureConversation,
  measureMessage,
  replaceAllImagesInContent,
  TEXT_JSON_ESCAPE_FACTOR,
  type MeasureOptions,
} from "./measure.js";

export interface TurnEndReductionResult {
  readonly drafts: readonly ContextEditEntryDraft[];
  readonly removedImages: number;
  readonly savedBytes: number;
}

export interface ContextReductionStats {
  readonly removedSeenImages: number;
  readonly removedUnreadImages: number;
  readonly truncatedToolResults: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

export interface ContextReductionResult {
  readonly messages: AgentMessage[];
  readonly changed: boolean;
  readonly stillOverHardLimit: boolean;
  readonly undeliveredFingerprints: ReadonlySet<string>;
  readonly stats: ContextReductionStats;
}

export interface TurnEndReductionOptions extends MeasureOptions {
  /** Positive allowlist of image fingerprints confirmed surviving in at least one sent `context`
   * request during this session. Images not in this set are preserved in the session projection. */
  readonly deliveredFingerprints?: ReadonlySet<string>;
}

const MIN_KEEP_TEXT_CHARS = 512;
const EDITABLE_ENTRY_TYPES = new Set(["message", "custom_message"]);

function isSoftExceeded(
  measure: ReturnType<typeof measureConversation>,
  budget: ComputedBudget,
): boolean {
  if (budget.softBytes !== undefined && measure.totalBytes >= budget.softBytes) return true;
  if (budget.softImages !== undefined && measure.totalImages >= budget.softImages) return true;
  if (
    budget.maxImagesPerMessage !== undefined
    && measure.maxImagesInAnyProviderMessage > budget.maxImagesPerMessage
  ) {
    return true;
  }
  return false;
}

export function isHardExceeded(
  measure: ReturnType<typeof measureConversation>,
  budget: ComputedBudget,
): boolean {
  if (budget.hardBytes !== undefined && measure.totalBytes > budget.hardBytes) return true;
  if (budget.maxImagesPerRequest !== undefined && measure.totalImages > budget.maxImagesPerRequest) return true;
  if (
    budget.maxImagesPerMessage !== undefined
    && measure.maxImagesInAnyProviderMessage > budget.maxImagesPerMessage
  ) {
    return true;
  }
  return false;
}

/** Return a re-read path hint ONLY for single-image `read` tool results. Multi-image results
 * from custom tools overriding `read` fall back to the honest generic placeholder. */
function messageFilePath(message: AgentMessage, pathMap: ReadonlyMap<string, string>): string | undefined {
  const record = message as unknown as { role?: string; toolCallId?: string };
  if (record.role !== "toolResult" || typeof record.toolCallId !== "string") return undefined;
  if (measureMessage(message).imageCount !== 1) return undefined;
  return pathMap.get(record.toolCallId);
}

function buildEntryImageEdit(
  projected: TurnEndEvent["context"]["contextEntries"][number],
  pathMap: ReadonlyMap<string, string>,
  deliveredFingerprints: ReadonlySet<string> | undefined,
): { readonly draft: ContextEditEntryDraft; readonly removedImages: number; readonly savedBytes: number } | undefined {
  const source = projected.sourceEntry;
  if (!EDITABLE_ENTRY_TYPES.has(source.type)) return undefined;
  const msg = projected.messages[0];
  if (!msg) return undefined;
  const content = (msg as unknown as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  const replaced = replaceAllImagesInContent(content, messageFilePath(msg, pathMap), {
    ...(deliveredFingerprints === undefined ? {} : { allowFingerprints: deliveredFingerprints }),
  });
  if (!replaced.changed) return undefined;
  const before = measureMessage(msg).bytes;
  const after = measureMessage(cloneWithContent(msg, replaced.content)).bytes;
  return {
    draft: { type: "context_edit", targetId: source.id, replacement: { content: replaced.content as never } },
    removedImages: replaced.removedCount,
    savedBytes: Math.max(0, before - after),
  };
}

/** Build persistent `context_edit` drafts on a completed turn once soft watermark is reached.
 * Targets ONLY persisted branch entries strictly before the resolved current assistant entry
 * (never preview-only IDs, never unread `toolResultEntryIds`, never undelivered images). */
export function buildTurnEndImageEdits(
  event: TurnEndEvent,
  persistedBranchIds: ReadonlySet<string>,
  budget: ComputedBudget,
  options: TurnEndReductionOptions = {},
): TurnEndReductionResult {
  if (event.outcome !== "completed") {
    return { drafts: [], removedImages: 0, savedBytes: 0 };
  }
  const entries = event.context.contextEntries;
  const currentAssistantIndex = entries.findIndex((entry) => entry.sourceEntry.id === event.messageEntryId);
  if (currentAssistantIndex < 0) {
    return { drafts: [], removedImages: 0, savedBytes: 0 };
  }
  const allMessages = entries.flatMap((entry) => entry.messages);
  const measure = measureConversation(allMessages, options);
  if (!isSoftExceeded(measure, budget)) {
    return { drafts: [], removedImages: 0, savedBytes: 0 };
  }

  const unreadIds = new Set(event.toolResultEntryIds);
  const pathMap = buildFileReadPathMapFromEntries(entries);
  const drafts: ContextEditEntryDraft[] = [];
  let removedImages = 0;
  let savedBytes = 0;

  for (let i = 0; i < currentAssistantIndex; i += 1) {
    const projected = entries[i]!;
    const sourceId = projected.sourceEntry.id;
    if (!persistedBranchIds.has(sourceId) || unreadIds.has(sourceId)) continue;
    const edit = buildEntryImageEdit(projected, pathMap, options.deliveredFingerprints);
    if (edit === undefined) continue;
    drafts.push(edit.draft);
    removedImages += edit.removedImages;
    savedBytes += edit.savedBytes;
  }

  return { drafts, removedImages, savedBytes };
}

function findLastCompletedAssistantIndex(messages: readonly AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i] as { role?: string; stopReason?: string };
    if (msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
      return i;
    }
  }
  return -1;
}

function cloneWithContent(message: AgentMessage, content: unknown): AgentMessage {
  return { ...(message as unknown as Record<string, unknown>), content } as unknown as AgentMessage;
}

function stripImagesFromIndexRange(
  messages: AgentMessage[],
  start: number,
  endExclusive: number,
  pathMap: ReadonlyMap<string, string>,
): number {
  let removed = 0;
  for (let i = start; i < endExclusive; i += 1) {
    const msg = messages[i]!;
    const content = (msg as unknown as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const replaced = replaceAllImagesInContent(content, messageFilePath(msg, pathMap));
    if (!replaced.changed) continue;
    messages[i] = cloneWithContent(msg, replaced.content);
    removed += replaced.removedCount;
  }
  return removed;
}

function dropImagesFromMessage(
  msg: AgentMessage,
  maxDrop: number,
  pathHint: string | undefined,
  undelivered: Set<string>,
): { readonly message: AgentMessage; readonly dropped: number } {
  const content = (msg as unknown as { content?: unknown }).content;
  if (!Array.isArray(content) || maxDrop <= 0) return { message: msg, dropped: 0 };
  let dropped = 0;
  const next = content.map((block) => {
    const fp = dropped < maxDrop ? imageFingerprint(block) : undefined;
    if (fp !== undefined) {
      dropped += 1;
      undelivered.add(fp);
      return { type: "text", text: imagePlaceholderText(pathHint) };
    }
    return block;
  });
  return dropped > 0 ? { message: cloneWithContent(msg, next), dropped } : { message: msg, dropped: 0 };
}

function dropExcessImagesInGroup(
  messages: AgentMessage[],
  indices: readonly number[],
  maxPerMessage: number,
  pathMap: ReadonlyMap<string, string>,
  undelivered: Set<string>,
): number {
  let totalInGroup = 0;
  for (const idx of indices) totalInGroup += measureMessage(messages[idx]!).imageCount;
  let toDrop = totalInGroup - maxPerMessage;
  if (toDrop <= 0) return 0;

  let dropped = 0;
  for (const idx of indices) {
    if (toDrop <= 0) break;
    const msg = messages[idx]!;
    const result = dropImagesFromMessage(msg, toDrop, messageFilePath(msg, pathMap), undelivered);
    if (result.dropped > 0) {
      messages[idx] = result.message;
      toDrop -= result.dropped;
      dropped += result.dropped;
    }
  }
  return dropped;
}

function collectToolResultGroup(messages: readonly AgentMessage[], start: number): { group: number[]; next: number } {
  const group: number[] = [];
  let i = start;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (isExcludedFromContext(msg)) {
      i += 1;
      continue;
    }
    if ((msg as { role?: string }).role !== "toolResult") break;
    group.push(i);
    i += 1;
  }
  return { group, next: i };
}

function enforcePerMessageImageCap(
  messages: AgentMessage[],
  maxPerMessage: number,
  groupToolResults: boolean,
  pathMap: ReadonlyMap<string, string>,
  undelivered: Set<string>,
): number {
  let removed = 0;
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (isExcludedFromContext(msg)) {
      i += 1;
      continue;
    }
    if (groupToolResults && (msg as { role?: string }).role === "toolResult") {
      const { group, next } = collectToolResultGroup(messages, i);
      removed += dropExcessImagesInGroup(messages, group, maxPerMessage, pathMap, undelivered);
      i = next;
    } else {
      removed += dropExcessImagesInGroup(messages, [i], maxPerMessage, pathMap, undelivered);
      i += 1;
    }
  }
  return removed;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, minStart: number): string {
  let start = Math.max(0, Math.min(buf.length, minStart));
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

function trimSingleTextToSavings(text: string, scaledBytesToSave: number): { readonly next: string; readonly saved: number } {
  const buf = Buffer.from(text, "utf8");
  const currentBytes = buf.length;
  const scaledBefore = Math.ceil(currentBytes * TEXT_JSON_ESCAPE_FACTOR);
  const targetScaled = Math.max(0, scaledBefore - scaledBytesToSave);
  const targetRawBytes = Math.floor(targetScaled / TEXT_JSON_ESCAPE_FACTOR);
  const omittedKiB = Math.max(1, Math.round(Math.max(1, currentBytes - targetRawBytes) / 1024));
  const marker = `\n\n[... ${omittedKiB} KiB omitted to stay within provider request size limit ...]\n\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const keepBudget = Math.max(MIN_KEEP_TEXT_CHARS, targetRawBytes - markerBytes);
  if (keepBudget + markerBytes >= currentBytes) return { next: text, saved: 0 };

  const keepHead = Math.max(256, Math.floor(keepBudget * 0.65));
  const keepTail = Math.max(128, keepBudget - keepHead);
  const head = sliceUtf8Head(buf, keepHead);
  const tail = sliceUtf8Tail(buf, Math.max(keepHead, currentBytes - keepTail));
  const next = `${head}${marker}${tail}`;
  const scaledAfter = Math.ceil(Buffer.byteLength(next, "utf8") * TEXT_JSON_ESCAPE_FACTOR);
  return scaledAfter < scaledBefore ? { next, saved: scaledBefore - scaledAfter } : { next: text, saved: 0 };
}

function truncateOversizedToolResults(
  messages: AgentMessage[],
  scaledBytesOver: number,
): number {
  let remaining = scaledBytesOver;
  let truncatedCount = 0;
  for (let i = 0; i < messages.length && remaining > 0; i += 1) {
    const msg = messages[i]!;
    if ((msg as { role?: string }).role !== "toolResult") continue;
    const content = (msg as unknown as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    let changed = false;
    const next = content.map((block) => {
      if (remaining <= 0 || typeof block !== "object" || block === null) return block;
      const b = block as { type?: unknown; text?: unknown };
      if (b.type !== "text" || typeof b.text !== "string") return block;
      const trimmed = trimSingleTextToSavings(b.text, remaining);
      if (trimmed.saved <= 0) return block;
      remaining -= trimmed.saved;
      changed = true;
      return { ...b, text: trimmed.next };
    });
    if (changed) {
      messages[i] = cloneWithContent(msg, next);
      truncatedCount += 1;
    }
  }
  return truncatedCount;
}

interface UnreadDropContext {
  readonly budget: ComputedBudget;
  readonly options: MeasureOptions;
  readonly pathMap: ReadonlyMap<string, string>;
  readonly undelivered: Set<string>;
}

function nextImageDropStep(
  imgCount: number,
  current: ReturnType<typeof measureConversation>,
  budget: ComputedBudget,
): number {
  if (budget.hardBytes !== undefined && current.totalBytes > budget.hardBytes) return 1;
  if (budget.maxImagesPerRequest !== undefined && current.totalImages > budget.maxImagesPerRequest) {
    return Math.min(imgCount, current.totalImages - budget.maxImagesPerRequest);
  }
  return 1;
}

/** Drop unread images one image block at a time (oldest-first) until within budget, so a message
 * with multiple attachments keeps as many legal images as fit instead of losing all of them. */
function dropUnreadImagesIncrementally(
  messages: AgentMessage[],
  startIndex: number,
  ctx: UnreadDropContext,
): number {
  let removed = 0;
  let current = measureConversation(messages, ctx.options);
  for (let i = startIndex; i < messages.length && isHardExceeded(current, ctx.budget); i += 1) {
    while (isHardExceeded(current, ctx.budget)) {
      const msg = messages[i]!;
      const imgCount = measureMessage(msg).imageCount;
      if (imgCount === 0) break;
      const step = nextImageDropStep(imgCount, current, ctx.budget);
      const res = dropImagesFromMessage(msg, step, messageFilePath(msg, ctx.pathMap), ctx.undelivered);
      if (res.dropped === 0) break;
      messages[i] = res.message;
      removed += res.dropped;
      current = measureConversation(messages, ctx.options);
    }
  }
  return removed;
}

/** Best-effort canonical AgentMessage[] reduction right before provider serialization.
 * Leaves messages untouched when already within hard limits (0 cache impact). */
export function reduceCanonicalContext(
  inputMessages: readonly AgentMessage[],
  budget: ComputedBudget,
  options: MeasureOptions = {},
): ContextReductionResult {
  const before = measureConversation(inputMessages, options);
  const undelivered = new Set<string>();
  if (!isHardExceeded(before, budget)) {
    return {
      messages: [...inputMessages],
      changed: false,
      stillOverHardLimit: false,
      undeliveredFingerprints: undelivered,
      stats: {
        removedSeenImages: 0,
        removedUnreadImages: 0,
        truncatedToolResults: 0,
        bytesBefore: before.totalBytes,
        bytesAfter: before.totalBytes,
      },
    };
  }

  const messages = [...inputMessages];
  const pathMap = buildFileReadPathMapFromMessages(messages);
  const lastAssistant = findLastCompletedAssistantIndex(messages);
  const groupToolResults = options.groupToolResults === true;
  let removedSeenImages = 0;
  let removedUnreadImages = 0;
  let truncatedToolResults = 0;

  // Pass 1: strip all already-seen images strictly before last completed assistant.
  if (lastAssistant > 0) {
    removedSeenImages += stripImagesFromIndexRange(messages, 0, lastAssistant, pathMap);
  }

  // Pass 2: enforce per-message image cap (grouped across consecutive toolResults on Bedrock/Anthropic/Gemini).
  if (budget.maxImagesPerMessage !== undefined) {
    removedUnreadImages += enforcePerMessageImageCap(
      messages,
      budget.maxImagesPerMessage,
      groupToolResults,
      pathMap,
      undelivered,
    );
  }

  // Pass 3: truncate oversized toolResult logs BEFORE dropping unread current-turn images,
  // so mixed results (new image + huge log) preserve the image whenever trimming logs suffices.
  let current = measureConversation(messages, options);
  if (budget.hardBytes !== undefined && current.totalBytes > budget.hardBytes) {
    truncatedToolResults += truncateOversizedToolResults(messages, current.totalBytes - budget.hardBytes);
    current = measureConversation(messages, options);
  }

  // Pass 4: if still over maxImagesPerRequest or hardBytes, drop unread images one by one.
  if (isHardExceeded(current, budget)) {
    removedUnreadImages += dropUnreadImagesIncrementally(messages, Math.max(0, lastAssistant), {
      budget,
      options,
      pathMap,
      undelivered,
    });
    current = measureConversation(messages, options);
  }

  const changed = removedSeenImages > 0 || removedUnreadImages > 0 || truncatedToolResults > 0;
  return {
    messages,
    changed,
    stillOverHardLimit: isHardExceeded(current, budget),
    undeliveredFingerprints: undelivered,
    stats: {
      removedSeenImages,
      removedUnreadImages,
      truncatedToolResults,
      bytesBefore: before.totalBytes,
      bytesAfter: current.totalBytes,
    },
  };
}
