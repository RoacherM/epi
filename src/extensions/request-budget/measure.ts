// Canonical message byte and image accounting without serializing Pi-only metadata (usage,
// timestamps, tool details) or mis-measuring Uint8Array image buffers.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

const BLOCK_ENVELOPE_BYTES = 48;
const MESSAGE_ENVELOPE_BYTES = 96;
/** Conservative inflation factor for JSON string escaping (\n, \", \\). */
const TEXT_JSON_ESCAPE_FACTOR = 1.06;

const FILE_READ_TOOLS = new Set(["read"]);

export interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly thinking?: string;
  readonly thinkingSignature?: string;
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

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function estimateThinkingBytes(block: ContentBlockLike): { bytes: number; isImage: false; textBytes: number } {
  const tb = typeof block.thinking === "string" ? Math.ceil(utf8Bytes(block.thinking) * TEXT_JSON_ESCAPE_FACTOR) : 0;
  const sig = typeof block.thinkingSignature === "string" ? block.thinkingSignature.length : 0;
  return { bytes: BLOCK_ENVELOPE_BYTES + tb + sig, isImage: false, textBytes: tb };
}

function estimateToolCallBytes(block: ContentBlockLike): { bytes: number; isImage: false; textBytes: number } {
  const argsJson = block.arguments === undefined ? "" : JSON.stringify(block.arguments);
  const tb = utf8Bytes(argsJson) + (block.name?.length ?? 0) + (block.id?.length ?? 0);
  return { bytes: BLOCK_ENVELOPE_BYTES + tb, isImage: false, textBytes: tb };
}

function estimateBlockBytes(block: ContentBlockLike): { bytes: number; isImage: boolean; textBytes: number } {
  if (block.type === "image" && typeof block.data === "string") {
    return { bytes: BLOCK_ENVELOPE_BYTES + block.data.length + (block.mimeType?.length ?? 16), isImage: true, textBytes: 0 };
  }
  if (block.type === "text" && typeof block.text === "string") {
    const tb = Math.ceil(utf8Bytes(block.text) * TEXT_JSON_ESCAPE_FACTOR);
    return { bytes: BLOCK_ENVELOPE_BYTES + tb, isImage: false, textBytes: tb };
  }
  if (block.type === "thinking") return estimateThinkingBytes(block);
  if (block.type === "toolCall") return estimateToolCallBytes(block);
  return { bytes: BLOCK_ENVELOPE_BYTES, isImage: false, textBytes: 0 };
}

export function measureMessage(message: AgentMessage): MessageMeasure {
  const record = message as unknown as { content?: unknown };
  if (typeof record.content === "string") {
    const textBytes = Math.ceil(utf8Bytes(record.content) * TEXT_JSON_ESCAPE_FACTOR);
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

/** Measure canonical messages, accounting for providers (Bedrock, Anthropic) that merge
 * consecutive toolResult messages into one provider-side user message for maxImagesPerMessage. */
export function measureConversation(
  messages: readonly AgentMessage[],
  options: { systemOverheadBytes?: number; groupToolResults?: boolean } = {},
): ConversationMeasure {
  const perMessage = messages.map(measureMessage);
  let totalBytes = options.systemOverheadBytes ?? 0;
  let totalImages = 0;
  let maxImagesInAnyProviderMessage = 0;
  let currentToolGroupImages = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const m = perMessage[i]!;
    totalBytes += m.bytes;
    totalImages += m.imageCount;
    const role = (messages[i] as { role?: string }).role;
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

export function estimateSystemOverheadBytes(systemPrompt: string | undefined, toolCount: number): number {
  const promptBytes = systemPrompt ? Math.ceil(utf8Bytes(systemPrompt) * TEXT_JSON_ESCAPE_FACTOR) : 0;
  return promptBytes + toolCount * 1024 + 512;
}

function extractFileReadCall(block: unknown): { readonly id: string; readonly path: string } | undefined {
  if (typeof block !== "object" || block === null) return undefined;
  const call = block as ContentBlockLike;
  if (call.type !== "toolCall" || typeof call.id !== "string") return undefined;
  if (!call.name || !FILE_READ_TOOLS.has(call.name)) return undefined;
  const rawPath = call.arguments?.path ?? call.arguments?.file_path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return undefined;
  return { id: call.id, path: rawPath.trim() };
}

/** Maps toolCallId -> file path ONLY when the tool is a known file-read tool (`read`) with a
 * non-empty string path. Never claims re-read provenance for arbitrary tools or pastes. */
export function buildFileReadPathMapFromMessages(messages: readonly AgentMessage[]): Map<string, string> {
  const paths = new Map<string, string>();
  for (const message of messages) {
    if ((message as { role?: string }).role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const readCall = extractFileReadCall(block);
      if (readCall !== undefined) paths.set(readCall.id, readCall.path);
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

export function replaceAllImagesInContent(
  content: readonly unknown[],
  filePath: string | undefined,
): { readonly changed: boolean; readonly removedCount: number; readonly content: unknown[] } {
  let removedCount = 0;
  const next: unknown[] = [];
  for (const block of content) {
    if (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "image") {
      removedCount += 1;
      next.push({ type: "text", text: imagePlaceholderText(filePath) });
    } else {
      next.push(block);
    }
  }
  return { changed: removedCount > 0, removedCount, content: next };
}
