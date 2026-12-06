// Pure reduction algorithms for Request Budget Guardrail:
//   1. buildTurnEndImageEdits: persistent `context_edit` drafts replacing all already-seen images
//      with file-path/honest placeholders when soft watermark is crossed on a completed turn.
//   2. reduceCanonicalContext: protocol-agnostic canonical AgentMessage[] budget enforcement for
//      first turns, forks, model switches, Bedrock parallel toolResult grouping, and single-turn
//      mega-bursts (never mutates caller arrays or live objects).
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntryDraft, TurnEndEvent } from "@earendil-works/pi-coding-agent";

import type { ComputedBudget } from "./limits.js";
import {
  buildFileReadPathMapFromEntries,
  buildFileReadPathMapFromMessages,
  imagePlaceholderText,
  measureConversation,
  measureMessage,
  replaceAllImagesInContent,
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
  readonly stats: ContextReductionStats;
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

function isHardExceeded(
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

function messageFilePath(message: AgentMessage, pathMap: ReadonlyMap<string, string>): string | undefined {
  const record = message as unknown as { role?: string; toolCallId?: string };
  return record.role === "toolResult" && typeof record.toolCallId === "string"
    ? pathMap.get(record.toolCallId)
    : undefined;
}

/** Build persistent `context_edit` drafts on a completed turn once soft watermark is reached.
 * Targets ONLY persisted branch entries strictly before the current turn (never preview-only IDs
 * and never current unread `toolResultEntryIds`). */
export function buildTurnEndImageEdits(
  event: TurnEndEvent,
  persistedBranchIds: ReadonlySet<string>,
  budget: ComputedBudget,
  options: { systemOverheadBytes?: number; groupToolResults?: boolean } = {},
): TurnEndReductionResult {
  if (event.outcome !== "completed") {
    return { drafts: [], removedImages: 0, savedBytes: 0 };
  }
  const entries = event.context.contextEntries;
  const allMessages = entries.flatMap((entry) => entry.messages);
  const measure = measureConversation(allMessages, options);
  if (!isSoftExceeded(measure, budget)) {
    return { drafts: [], removedImages: 0, savedBytes: 0 };
  }

  const unreadIds = new Set(event.toolResultEntryIds);
  const currentAssistantIndex = entries.findIndex((entry) => entry.sourceEntry.id === event.messageEntryId);
  const seenCutoff = currentAssistantIndex >= 0 ? currentAssistantIndex : entries.length;
  const pathMap = buildFileReadPathMapFromEntries(entries);
  const drafts: ContextEditEntryDraft[] = [];
  let removedImages = 0;
  let savedBytes = 0;

  for (let i = 0; i < seenCutoff; i += 1) {
    const projected = entries[i]!;
    const source = projected.sourceEntry;
    if (!persistedBranchIds.has(source.id) || unreadIds.has(source.id)) continue;
    if (!EDITABLE_ENTRY_TYPES.has(source.type)) continue;
    const msg = projected.messages[0];
    if (!msg) continue;
    const content = (msg as unknown as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    const pathHint = messageFilePath(msg, pathMap);
    const replaced = replaceAllImagesInContent(content, pathHint);
    if (!replaced.changed) continue;
    const before = measureMessage(msg).bytes;
    const afterMsg = { ...(msg as unknown as Record<string, unknown>), content: replaced.content } as unknown as AgentMessage;
    const after = measureMessage(afterMsg).bytes;
    drafts.push({
      type: "context_edit",
      targetId: source.id,
      replacement: { content: replaced.content as never },
    });
    removedImages += replaced.removedCount;
    savedBytes += Math.max(0, before - after);
  }

  return { drafts, removedImages, savedBytes };
}

function findLastAssistantIndex(messages: readonly AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if ((messages[i] as { role?: string }).role === "assistant") return i;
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

function isImageBlock(block: unknown): boolean {
  return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "image";
}

function dropImagesFromMessage(
  msg: AgentMessage,
  maxDrop: number,
  pathHint: string | undefined,
): { readonly message: AgentMessage; readonly dropped: number } {
  const content = (msg as unknown as { content?: unknown }).content;
  if (!Array.isArray(content) || maxDrop <= 0) return { message: msg, dropped: 0 };
  let dropped = 0;
  const next = content.map((block) => {
    if (dropped < maxDrop && isImageBlock(block)) {
      dropped += 1;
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
): number {
  let totalInGroup = 0;
  for (const idx of indices) totalInGroup += measureMessage(messages[idx]!).imageCount;
  let toDrop = totalInGroup - maxPerMessage;
  if (toDrop <= 0) return 0;

  let dropped = 0;
  for (const idx of indices) {
    if (toDrop <= 0) break;
    const msg = messages[idx]!;
    const result = dropImagesFromMessage(msg, toDrop, messageFilePath(msg, pathMap));
    if (result.dropped > 0) {
      messages[idx] = result.message;
      toDrop -= result.dropped;
      dropped += result.dropped;
    }
  }
  return dropped;
}

function enforcePerMessageImageCap(
  messages: AgentMessage[],
  maxPerMessage: number,
  groupToolResults: boolean,
  pathMap: ReadonlyMap<string, string>,
): number {
  let removed = 0;
  let i = 0;
  while (i < messages.length) {
    const role = (messages[i] as { role?: string }).role;
    if (groupToolResults && role === "toolResult") {
      const group: number[] = [];
      while (i < messages.length && (messages[i] as { role?: string }).role === "toolResult") {
        group.push(i);
        i += 1;
      }
      removed += dropExcessImagesInGroup(messages, group, maxPerMessage, pathMap);
    } else {
      removed += dropExcessImagesInGroup(messages, [i], maxPerMessage, pathMap);
      i += 1;
    }
  }
  return removed;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, maxBytes);
  // Back off past any incomplete multi-byte UTF-8 sequence at the boundary.
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(buf: Buffer, minStart: number): string {
  let start = Math.max(0, Math.min(buf.length, minStart));
  // Advance past any UTF-8 continuation bytes so we start on a valid code point.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

function trimSingleTextToSavings(text: string, bytesToSave: number): { readonly next: string; readonly saved: number } {
  const buf = Buffer.from(text, "utf8");
  const currentBytes = buf.length;
  const targetBytes = Math.max(MIN_KEEP_TEXT_CHARS, currentBytes - bytesToSave);
  if (targetBytes >= currentBytes - 128) return { next: text, saved: 0 };
  const keepHead = Math.max(256, Math.floor(targetBytes * 0.65));
  const keepTail = Math.max(128, targetBytes - keepHead);
  const head = sliceUtf8Head(buf, keepHead);
  const tail = sliceUtf8Tail(buf, Math.max(keepHead, currentBytes - keepTail));
  const omittedKiB = Math.max(1, Math.round((currentBytes - targetBytes) / 1024));
  const next = `${head}\n\n[... ${omittedKiB} KiB omitted to stay within provider request size limit ...]\n\n${tail}`;
  const afterBytes = Buffer.byteLength(next, "utf8");
  return afterBytes < currentBytes ? { next, saved: currentBytes - afterBytes } : { next: text, saved: 0 };
}

function truncateOversizedToolResults(
  messages: AgentMessage[],
  bytesOver: number,
): number {
  let remaining = bytesOver;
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

/** Enforce hard byte and image limits on canonical AgentMessage[] right before provider
 * serialization. Leaves messages untouched when already within hard limits (0 cache impact). */
export function reduceCanonicalContext(
  inputMessages: readonly AgentMessage[],
  budget: ComputedBudget,
  options: { systemOverheadBytes?: number; groupToolResults?: boolean } = {},
): ContextReductionResult {
  const before = measureConversation(inputMessages, options);
  if (!isHardExceeded(before, budget)) {
    return {
      messages: [...inputMessages],
      changed: false,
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
  const lastAssistant = findLastAssistantIndex(messages);
  const groupToolResults = options.groupToolResults === true;
  let removedSeenImages = 0;
  let removedUnreadImages = 0;
  let truncatedToolResults = 0;

  // Pass 1: strip all already-seen images (strictly before lastAssistant).
  if (lastAssistant > 0) {
    removedSeenImages += stripImagesFromIndexRange(messages, 0, lastAssistant, pathMap);
  }

  // Pass 2: enforce per-message image cap (including parallel toolResults grouped on Bedrock/Anthropic).
  if (budget.maxImagesPerMessage !== undefined) {
    removedUnreadImages += enforcePerMessageImageCap(messages, budget.maxImagesPerMessage, groupToolResults, pathMap);
  }

  // Pass 3: if still over hardBytes or maxImagesPerRequest, strip remaining unread images oldest-first.
  let current = measureConversation(messages, options);
  if (isHardExceeded(current, budget)) {
    const start = Math.max(0, lastAssistant);
    for (let i = start; i < messages.length && isHardExceeded(current, budget); i += 1) {
      const removed = stripImagesFromIndexRange(messages, i, i + 1, pathMap);
      if (removed > 0) {
        removedUnreadImages += removed;
        current = measureConversation(messages, options);
      }
    }
  }

  // Pass 4: if pure text still exceeds hardBytes, truncate oldest oversized toolResult text blocks.
  if (budget.hardBytes !== undefined && current.totalBytes > budget.hardBytes) {
    truncatedToolResults += truncateOversizedToolResults(messages, current.totalBytes - budget.hardBytes);
    current = measureConversation(messages, options);
  }

  const changed = removedSeenImages > 0 || removedUnreadImages > 0 || truncatedToolResults > 0;
  return {
    messages,
    changed,
    stats: {
      removedSeenImages,
      removedUnreadImages,
      truncatedToolResults,
      bytesBefore: before.totalBytes,
      bytesAfter: current.totalBytes,
    },
  };
}
