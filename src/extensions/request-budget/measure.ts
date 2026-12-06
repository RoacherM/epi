// Canonical message byte and image accounting without serializing Pi-only metadata (usage,
// timestamps, tool details) or mis-measuring Uint8Array image buffers. Covers Pi's visible
// summary/bashExecution message shapes as well as provider thought/text signatures.
import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

const BLOCK_ENVELOPE_BYTES = 48;
const MESSAGE_ENVELOPE_BYTES = 96;
/** Conservative inflation factor for JSON string escaping (\n, \", \\). */
export const TEXT_JSON_ESCAPE_FACTOR = 1.06;

const FILE_READ_TOOLS = new Set(["read"]);

export interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly textSignature?: string;
  readonly thinking?: string;
  readonly thinkingSignature?: string;
  readonly thoughtSignature?: string;
  readonly data?: string;
  readonly mimeType?: string;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: Record<string, unknown>;
}

export interface MessageMeasure {
  readonly bytes: number;
  readonly imageCount: number;
  readonly imageBytes: number;
  readonly textBytes: number;
}

export interface ConversationMeasure {
  readonly totalBytes: number;
  readonly totalImages: number;
  readonly maxImagesInAnyProviderMessage: number;
  readonly perMessage: readonly MessageMeasure[];
}

export interface MeasureOptions {
  readonly systemOverheadBytes?: number;
  readonly systemPromptBytes?: number;
  readonly toolSchemaBytes?: number;
  readonly groupToolResults?: boolean;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function scaledTextBytes(text: string): number {
  return Math.ceil(utf8Bytes(text) * TEXT_JSON_ESCAPE_FACTOR);
}

function estimateThinkingBytes(block: ContentBlockLike): { bytes: number; isImage: false; textBytes: number } {
  const tb = typeof block.thinking === "string" ? scaledTextBytes(block.thinking) : 0;
  const sig = typeof block.thinkingSignature === "string" ? block.thinkingSignature.length : 0;
  return { bytes: BLOCK_ENVELOPE_BYTES + tb + sig, isImage: false, textBytes: tb };
}

function estimateToolCallBytes(block: ContentBlockLike): { bytes: number; isImage: false; textBytes: number } {
  const argsJson = block.arguments === undefined ? "" : JSON.stringify(block.arguments);
  const sig = typeof block.thoughtSignature === "string" ? block.thoughtSignature.length : 0;
  const tb = utf8Bytes(argsJson) + (block.name?.length ?? 0) + (block.id?.length ?? 0) + sig;
  return { bytes: BLOCK_ENVELOPE_BYTES + tb, isImage: false, textBytes: tb };
}

function estimateBlockBytes(block: ContentBlockLike): { bytes: number; isImage: boolean; textBytes: number } {
  if (block.type === "image" && typeof block.data === "string") {
    return { bytes: BLOCK_ENVELOPE_BYTES + block.data.length + (block.mimeType?.length ?? 16), isImage: true, textBytes: 0 };
  }
  if (block.type === "text" && typeof block.text === "string") {
    const tb = scaledTextBytes(block.text) + (typeof block.textSignature === "string" ? block.textSignature.length : 0);
    return { bytes: BLOCK_ENVELOPE_BYTES + tb, isImage: false, textBytes: tb };
  }
  if (block.type === "thinking") return estimateThinkingBytes(block);
  if (block.type === "toolCall") return estimateToolCallBytes(block);
  return { bytes: BLOCK_ENVELOPE_BYTES, isImage: false, textBytes: 0 };
}

interface PiSpecialMessageLike {
  readonly role?: string;
  readonly content?: unknown;
  readonly sections?: Record<string, string | null | undefined>;
  readonly summary?: unknown;
  readonly command?: unknown;
  readonly output?: unknown;
  readonly excludeFromContext?: unknown;
}

function measureSystemMessage(record: PiSpecialMessageLike): MessageMeasure {
  let tb = typeof record.content === "string" ? scaledTextBytes(record.content) : 0;
  if (record.sections && typeof record.sections === "object") {
    for (const value of Object.values(record.sections)) {
      if (typeof value === "string" && value.length > 0) tb += scaledTextBytes(value);
    }
  }
  return { bytes: MESSAGE_ENVELOPE_BYTES + tb, imageCount: 0, imageBytes: 0, textBytes: tb };
}

function measurePiSpecialMessage(record: PiSpecialMessageLike): MessageMeasure | undefined {
  if (record.role === "system") return measureSystemMessage(record);
  if (record.role === "compactionSummary" || record.role === "branchSummary") {
    const tb = typeof record.summary === "string" ? scaledTextBytes(record.summary) : 0;
    return { bytes: MESSAGE_ENVELOPE_BYTES + tb, imageCount: 0, imageBytes: 0, textBytes: tb };
  }
  if (record.role === "bashExecution") {
    if (record.excludeFromContext === true) {
      return { bytes: 0, imageCount: 0, imageBytes: 0, textBytes: 0 };
    }
    const cmd = typeof record.command === "string" ? scaledTextBytes(record.command) : 0;
    const out = typeof record.output === "string" ? scaledTextBytes(record.output) : 0;
    const tb = cmd + out;
    return { bytes: MESSAGE_ENVELOPE_BYTES + tb, imageCount: 0, imageBytes: 0, textBytes: tb };
  }
  return undefined;
}

export function isExcludedFromContext(message: AgentMessage): boolean {
  const record = message as unknown as PiSpecialMessageLike;
  return record.role === "bashExecution" && record.excludeFromContext === true;
}

export function measureMessage(message: AgentMessage): MessageMeasure {
  const record = message as unknown as PiSpecialMessageLike;
  const special = measurePiSpecialMessage(record);
  if (special !== undefined) return special;
  if (typeof record.content === "string") {
    const textBytes = scaledTextBytes(record.content);
    return { bytes: MESSAGE_ENVELOPE_BYTES + textBytes, imageCount: 0, imageBytes: 0, textBytes };
  }
  if (!Array.isArray(record.content)) {
    return { bytes: MESSAGE_ENVELOPE_BYTES, imageCount: 0, imageBytes: 0, textBytes: 0 };
  }
  let bytes = MESSAGE_ENVELOPE_BYTES;
  let imageCount = 0;
  let imageBytes = 0;
  let textBytes = 0;
  for (const item of record.content) {
    if (typeof item !== "object" || item === null) continue;
    const measured = estimateBlockBytes(item as ContentBlockLike);
    bytes += measured.bytes;
    if (measured.isImage) {
      imageCount += 1;
      imageBytes += measured.bytes;
    } else {
      textBytes += measured.textBytes;
    }
  }
  return { bytes, imageCount, imageBytes, textBytes };
}

function resolveInitialOverhead(
  messages: readonly AgentMessage[],
  perMessage: readonly MessageMeasure[],
  options: MeasureOptions,
): number {
  if (options.systemOverheadBytes !== undefined) return options.systemOverheadBytes;
  let projectedSystemTextBytes = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if ((messages[i] as { role?: string }).role === "system") {
      projectedSystemTextBytes += perMessage[i]!.textBytes;
    }
  }
  // If projected system messages already carry the rendered prompt (via content or sections),
  // avoid double-counting; if they render shorter than external systemPromptBytes, add only the delta.
  const promptDelta = Math.max(0, (options.systemPromptBytes ?? 0) - projectedSystemTextBytes);
  return promptDelta + (options.toolSchemaBytes ?? 0);
}

/** Measure canonical messages, accounting for transports (Bedrock, Anthropic, Gemini 3+) that merge
 * consecutive toolResult messages into one provider user message for maxImagesPerMessage. */
export function measureConversation(
  messages: readonly AgentMessage[],
  options: MeasureOptions = {},
): ConversationMeasure {
  const perMessage = messages.map(measureMessage);
  let totalBytes = resolveInitialOverhead(messages, perMessage, options);
  let totalImages = 0;
  let maxImagesInAnyProviderMessage = 0;
  let currentToolGroupImages = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (isExcludedFromContext(msg)) continue;
    const m = perMessage[i]!;
    totalBytes += m.bytes;
    totalImages += m.imageCount;
    const role = (msg as { role?: string }).role;
    if (options.groupToolResults === true && role === "toolResult") {
      currentToolGroupImages += m.imageCount;
      if (currentToolGroupImages > maxImagesInAnyProviderMessage) {
        maxImagesInAnyProviderMessage = currentToolGroupImages;
      }
    } else {
      currentToolGroupImages = 0;
      if (m.imageCount > maxImagesInAnyProviderMessage) {
        maxImagesInAnyProviderMessage = m.imageCount;
      }
    }
  }

  return { totalBytes, totalImages, maxImagesInAnyProviderMessage, perMessage };
}

export function estimateSystemPromptBytes(systemPrompt: string | undefined): number {
  return systemPrompt ? scaledTextBytes(systemPrompt) : 0;
}

export function estimateToolSchemaBytes(toolCount: number): number {
  return toolCount * 1024 + 512;
}

export function estimateSystemOverheadBytes(systemPrompt: string | undefined, toolCount: number): number {
  return estimateSystemPromptBytes(systemPrompt) + estimateToolSchemaBytes(toolCount);
}

export function imageFingerprint(block: unknown): string | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  const img = block as { type?: unknown; data?: unknown; mimeType?: unknown };
  if (img.type !== "image" || typeof img.data !== "string") return undefined;
  const mime = typeof img.mimeType === "string" ? img.mimeType : "";
  const digest = createHash("sha256").update(mime).update("\0").update(img.data).digest("base64url");
  return `${mime}:${img.data.length}:${digest}`;
}

function extractFileReadCall(block: unknown): { readonly id: string; readonly path: string } | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  const call = block as ContentBlockLike;
  if (call.type !== "toolCall" || typeof call.id !== "string") return undefined;
  if (!call.name || !FILE_READ_TOOLS.has(call.name)) return undefined;
  const rawPath = call.arguments?.path ?? call.arguments?.file_path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return undefined;
  return { id: call.id, path: rawPath };
}

/** Maps toolCallId -> file path ONLY when the tool is a known file-read tool (`read`) with a
 * non-empty string path. Preserves exact filename characters and never overwrites an earlier ID. */
export function buildFileReadPathMapFromMessages(messages: readonly AgentMessage[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const message of messages) {
    if ((message as { role?: string }).role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const readCall = extractFileReadCall(block);
      if (readCall !== undefined && !paths.has(readCall.id)) paths.set(readCall.id, readCall.path);
    }
  }
  return paths;
}

export function buildFileReadPathMapFromEntries(entries: readonly ProjectedSessionEntry[]): Map<string, string> {
  return buildFileReadPathMapFromMessages(entries.flatMap((entry) => entry.messages));
}

export function imagePlaceholderText(filePath: string | undefined): string {
  return filePath
    ? `[image omitted: ${filePath} — re-read if needed]`
    : "[image omitted to stay within provider request budget]";
}

export function collectImageFingerprints(messages: readonly AgentMessage[]): Set<string> {
  const fps = new Set<string>();
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const fp = imageFingerprint(block);
      if (fp !== undefined) fps.add(fp);
    }
  }
  return fps;
}

export function replaceAllImagesInContent(
  content: readonly unknown[],
  filePath: string | undefined,
  options: { readonly allowFingerprints?: ReadonlySet<string>; readonly skipFingerprints?: ReadonlySet<string> } = {},
): { readonly changed: boolean; readonly removedCount: number; readonly content: unknown[] } {
  let removedCount = 0;
  const next: unknown[] = [];
  for (const block of content) {
    const fp = imageFingerprint(block);
    const allowed = fp !== undefined
      && (options.allowFingerprints === undefined || options.allowFingerprints.has(fp))
      && !(options.skipFingerprints?.has(fp) === true);
    if (allowed) {
      removedCount += 1;
      next.push({ type: "text", text: imagePlaceholderText(filePath) });
    } else {
      next.push(block);
    }
  }
  return { changed: removedCount > 0, removedCount, content: next };
}
