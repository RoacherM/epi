import { createHash } from "node:crypto";
import { z } from "zod";

import { isConnectionRefused } from "../provider-startup.js";
import { PACO_VERSION } from "../version.js";
import type { Api, Model, ModelCost, ModelsStoreEntry, Provider, ProviderStreams, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";

type MagpieProtocol = "anthropic" | "responses" | "openai" | "gemini";
type MagpieStreamOptions = NonNullable<Parameters<ProviderStreams["stream"]>[2]>;
type MagpieClientIdentity = NonNullable<MagpieStreamOptions["identity"]>;

const DISCOVERY_TIMEOUT_MS = 2000;
/** Loopback Magpie accepts any key; `/login` stores a real one in auth.json, which takes precedence. */
const MAGPIE_DEFAULT_KEY = "magpie";
const PACO_ATTRIBUTION = { name: "paco", url: "https://github.com/RoacherM/paco", categories: ["cli-agent"] };

function pacoRuntimeDescription(): string {
  const bunVersion = (process.versions as Record<string, string | undefined>).bun;
  return bunVersion ? `bun/${bunVersion}` : `node/${process.version}`;
}

export function pacoUserAgent(): string {
  return `paco/${PACO_VERSION} (${process.platform}; ${pacoRuntimeDescription()}; ${process.arch})`;
}

const PACO_CLIENT_IDENTITY: MagpieClientIdentity = {
  userAgent: { custom: pacoUserAgent() },
  version: PACO_VERSION,
  attribution: PACO_ATTRIBUTION,
};

/** Test seam: PACO_TEST_MAGPIE_URL points Paco at a local fake gateway instead of the real one. */
export function magpieBaseUrl(): string {
  return process.env.PACO_TEST_MAGPIE_URL ?? "http://127.0.0.1:3425";
}

/** USD per token as the gateway sends it: a non-negative decimal string. */
const priceSchema = z.string().refine((value) => value.trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0);

const catalogModelSchema = z.object({
  id: z.string().min(1),
  display_name: z.string().optional(),
  magpie_label: z.string().optional(),
  type: z.string().optional(),
  context_window: z.number().int().positive().optional(),
  context_length: z.number().int().positive().optional(),
  max_input_tokens: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().optional(),
  modalities: z.object({ input: z.array(z.string()).optional() }).optional(),
  reasoning: z.boolean().optional(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string() })).optional(),
  native_endpoints: z.array(z.string()).optional(),
  magpie_compat: z.object({
    thinking_format: z.string().optional(),
    requires_reasoning_content: z.boolean().optional(),
  }).optional(),
  // Optional; the live gateway sends it for most models and omits it for the rest.
  pricing: z.object({
    prompt: priceSchema.optional(),
    completion: priceSchema.optional(),
    input_cache_read: priceSchema.optional(),
    input_cache_write: priceSchema.optional(),
  }).optional(),
});
const catalogSchema = z.object({
  data: z.array(catalogModelSchema),
  has_more: z.boolean().optional(),
  last_id: z.string().optional(),
});
type CatalogModel = z.infer<typeof catalogModelSchema>;

const protocolApis: Record<MagpieProtocol, Api> = {
  anthropic: "anthropic-messages",
  responses: "openai-responses",
  openai: "openai-completions",
  gemini: "google-generative-ai",
};
const endpointProtocols: Record<string, MagpieProtocol> = {
  "/v1/messages": "anthropic",
  "/v1/responses": "responses",
  "/v1/chat/completions": "openai",
};
const streams: Record<MagpieProtocol, ProviderStreams> = {
  anthropic: anthropicMessagesApi(),
  responses: openAIResponsesApi(),
  openai: openAICompletionsApi(),
  gemini: googleGenerativeAIApi(),
};

function protocolFor(model: CatalogModel): MagpieProtocol {
  for (const endpoint of model.native_endpoints ?? []) {
    const protocol = Object.hasOwn(endpointProtocols, endpoint) ? endpointProtocols[endpoint] : undefined;
    if (protocol) return protocol;
    if (endpoint.startsWith("/v1beta/models/")) return "gemini";
  }
  // These are Magpie gateway routing defaults, not compatibility assumptions about arbitrary APIs.
  if (model.id.includes("claude")) return "anthropic";
  if (model.id.includes("gemini")) return "gemini";
  if (model.id.startsWith("codex/") || model.id.includes("gpt-")) return "responses";
  return "openai";
}

function thinkingMap(model: CatalogModel, protocol: MagpieProtocol): ThinkingLevelMap | undefined {
  const efforts = model.supported_reasoning_levels?.map((entry) => entry.effort);
  if (!efforts?.length) return undefined;
  const map: ThinkingLevelMap = {};
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const effort = level === "minimal" && protocol === "anthropic" ? "low" : level;
    map[level] = efforts.includes(effort) ? effort : null;
  }
  return map;
}

/** The gateway prices per token, Pi per million; a missing field is unknown (0), not free. */
function toCost(pricing: CatalogModel["pricing"]): ModelCost {
  const perMillion = (value: string | undefined): number =>
    value === undefined ? 0 : Number((Number(value) * 1e6).toPrecision(12));
  return {
    input: perMillion(pricing?.prompt),
    output: perMillion(pricing?.completion),
    cacheRead: perMillion(pricing?.input_cache_read),
    cacheWrite: perMillion(pricing?.input_cache_write),
  };
}

function cleanGatewayRoot(baseUrl: string): string {
  return baseUrl.replace(/\/(?:v1beta|v1)\/?$/u, "").replace(/\/+$/u, "");
}

function protocolBaseUrl(baseUrl: string, protocol: MagpieProtocol): string {
  const root = cleanGatewayRoot(baseUrl);
  if (protocol === "anthropic") return root;
  return `${root}${protocol === "gemini" ? "/v1beta" : "/v1"}`;
}

function modelDisplayName(model: CatalogModel): string {
  return model.magpie_label?.trim() || model.display_name?.trim() || model.id;
}

function modelContextWindow(model: CatalogModel): number {
  return model.context_window ?? model.context_length ?? model.max_input_tokens ?? 200000;
}

function modelInputModalities(model: CatalogModel): ("text" | "image")[] {
  return model.modalities?.input?.includes("image") ? ["text", "image"] : ["text"];
}

/** Pi warms a prompt cache only for models that declare a lifetime, and the gateway publishes none. Anthropic Messages caches for five minutes, the
 * conservative end of the published range; a catalog that prices cache writes means the same
 * kind of cache, so it gets the same lifetime. `long` stays unset: Magpie advertises no 1-hour
 * tier, and guessing one would have Pi warm an entry it cannot keep. */
function modelPromptCache(model: CatalogModel, protocol: MagpieProtocol): { short: number } | undefined {
  return protocol === "anthropic" || model.pricing?.input_cache_write !== undefined ? { short: 300 } : undefined;
}

const THINKING_FORMATS = [
  "ant-ling",
  "baseten",
  "chat-template",
  "deepseek",
  "openai",
  "openrouter",
  "qwen",
  "qwen-chat-template",
  "string-thinking",
  "together",
  "zai",
] as const;

type PiThinkingFormat = (typeof THINKING_FORMATS)[number];

function catalogCompat(model: CatalogModel, protocol: MagpieProtocol, reasoning: boolean, map: ThinkingLevelMap | undefined): Model<Api>["compat"] | undefined {
  const affinity = protocol === "openai" || protocol === "anthropic" ? { sendSessionAffinityHeaders: true } : {};
  const adaptive = protocol === "anthropic" && reasoning && map ? { forceAdaptiveThinking: true } : {};
  const fmt = model.magpie_compat?.thinking_format;
  const thinkingFormat = fmt !== undefined && (THINKING_FORMATS as readonly string[]).includes(fmt)
    ? (fmt as PiThinkingFormat)
    : undefined;
  const declared = protocol === "openai" && model.magpie_compat ? {
    ...(thinkingFormat ? { thinkingFormat } : {}),
    ...(model.magpie_compat.requires_reasoning_content !== undefined ? { requiresReasoningContentOnAssistantMessages: model.magpie_compat.requires_reasoning_content } : {}),
  } : {};
  const merged = { ...affinity, ...adaptive, ...declared };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function toModel(model: CatalogModel, baseUrl: string): Model<Api> {
  const protocol = protocolFor(model);
  const reasoning = model.reasoning === true;
  const map = thinkingMap(model, protocol);
  const promptCache = modelPromptCache(model, protocol);
  const compat = catalogCompat(model, protocol, reasoning, map);
  return {
    id: model.id,
    provider: "magpie",
    name: modelDisplayName(model),
    api: protocolApis[protocol],
    baseUrl: protocolBaseUrl(baseUrl, protocol),
    input: modelInputModalities(model),
    reasoning,
    ...(map ? { thinkingLevelMap: map } : {}),
    ...(compat ? { compat } : {}),
    ...(promptCache ? { promptCache } : {}),
    contextWindow: modelContextWindow(model),
    maxTokens: model.max_output_tokens ?? 8192,
    cost: toCost(model.pricing),
  };
}

export function parseMagpieModels(value: unknown, baseUrl: string): Model<Api>[] {
  const catalog = catalogSchema.safeParse(value);
  if (!catalog.success) throw new Error("Magpie returned an invalid model catalog");
  const ids = new Set<string>();
  return catalog.data.data.filter((model) => !model.type || ["model", "chat"].includes(model.type)).map((model) => {
    if (ids.has(model.id)) throw new Error("Magpie returned duplicate model IDs");
    ids.add(model.id);
    return toModel(model, baseUrl);
  });
}

async function fetchCatalogPage(url: URL, apiKey: string, signal: AbortSignal): Promise<z.infer<typeof catalogSchema>> {
  const response = await fetch(url, {
    headers: {
      "x-api-key": apiKey,
      Authorization: `Bearer ${apiKey}`,
      "anthropic-version": "2023-06-01",
      "User-Agent": pacoUserAgent(),
      "X-Magpie-Agent": "paco",
    },
    signal,
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Magpie model discovery failed (HTTP ${response.status})`);
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    signal.throwIfAborted();
    throw new Error("Magpie returned invalid catalog JSON");
  }
  const catalog = catalogSchema.safeParse(value);
  if (!catalog.success) throw new Error("Magpie returned an invalid model catalog");
  return catalog.data;
}

export async function discoverMagpieModels(
  baseUrl: string,
  signal: AbortSignal,
  apiKey = MAGPIE_DEFAULT_KEY,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<Model<Api>[]> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const entries: CatalogModel[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(`${baseUrl}/v1/models`);
    if (cursor) url.searchParams.set("after_id", cursor);
    const catalog = await fetchCatalogPage(url, apiKey, requestSignal);
    entries.push(...catalog.data);
    if (!catalog.has_more) {
      requestSignal.throwIfAborted();
      return parseMagpieModels({ data: entries }, baseUrl);
    }
    cursor = catalog.last_id;
    if (!cursor || cursors.has(cursor)) throw new Error("Magpie returned invalid model pagination");
    cursors.add(cursor);
  }
  throw new Error("Magpie model catalog exceeded the pagination limit");
}

function apiProtocol(api: Api): MagpieProtocol | undefined {
  return (Object.keys(protocolApis) as MagpieProtocol[]).find((key) => protocolApis[key] === api);
}

function apiStreams(api: Api): ProviderStreams {
  const protocol = apiProtocol(api);
  if (!protocol) throw new Error("Unsupported Magpie model API");
  return streams[protocol];
}

function mergeKnownMagpieModel(model: Model<Api>, known: Model<Api>): Model<Api> {
  const compat = known.compat || model.compat
    ? { ...(known.compat as Record<string, unknown> | undefined), ...(model.compat as Record<string, unknown> | undefined) }
    : undefined;
  return {
    ...known,
    ...model,
    api: known.api,
    baseUrl: known.baseUrl,
    reasoning: model.reasoning || known.reasoning,
    ...(model.thinkingLevelMap === undefined && known.thinkingLevelMap !== undefined ? { thinkingLevelMap: known.thinkingLevelMap } : {}),
    ...(model.promptCache === undefined && known.promptCache !== undefined ? { promptCache: known.promptCache } : {}),
    ...(compat !== undefined ? { compat } : {}),
  };
}

/** Keeps each Magpie model on its catalog protocol and endpoint even when a legacy models.json
 * overlays a single top-level baseUrl (/v1) or api (openai-completions) onto the provider. */
export function resolveMagpieModel(model: Model<Api>, catalog: readonly Model<Api>[], baseUrl: string): Model<Api> {
  const known = catalog.find((entry) => entry.id === model.id);
  if (known) return mergeKnownMagpieModel(model, known);
  const inferred = protocolFor({ id: model.id });
  const current = apiProtocol(model.api);
  const protocol = current === undefined || (current === "openai" && inferred !== "openai") ? inferred : current;
  const api = protocolApis[protocol];
  const resolvedBaseUrl = protocolBaseUrl(baseUrl, protocol);
  const existingCompat = model.compat as { sendSessionAffinityHeaders?: boolean } | undefined;
  const needsAffinity =
    (protocol === "openai" || protocol === "anthropic") && existingCompat?.sendSessionAffinityHeaders === undefined;
  const compat = needsAffinity ? { ...existingCompat, sendSessionAffinityHeaders: true } : model.compat;
  return model.api === api && model.baseUrl === resolvedBaseUrl && compat === model.compat
    ? model
    : { ...model, api, baseUrl: resolvedBaseUrl, ...(compat ? { compat } : {}) };
}

type AnthropicBlock = {
  type: string;
  id?: string;
  tool_use_id?: string;
  text?: string;
  thinking?: string;
  content?: unknown;
  signature?: string;
};
type AnthropicMessage = { role: string; content: string | AnthropicBlock[] };

const blocksOf = (message: AnthropicMessage): AnthropicBlock[] =>
  typeof message.content === "string" ? [{ type: "text" }] : message.content;

/** Anthropic caps tool IDs at 64 characters (pi-ai's normalizeToolCallId fills them up to that
 * for other providers' IDs), so a long ID becomes a hash instead of growing past the cap. */
function renamedToolId(id: string): string {
  const prefixed = `paco_${id}`;
  return prefixed.length <= 64 ? prefixed : `paco_${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
}

function renameAnthropicToolBlock(block: AnthropicBlock): AnthropicBlock {
  if (block.type === "tool_use" && typeof block.id === "string") {
    return { ...block, id: renamedToolId(block.id) };
  }
  if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
    return { ...block, tool_use_id: renamedToolId(block.tool_use_id) };
  }
  return block;
}

function hasSteerAfterLastToolUse(messages: readonly AnthropicMessage[]): boolean {
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
  if (lastAssistant < 0) return false;
  if (!blocksOf(messages[lastAssistant]!).some((block) => block.type === "tool_use")) return false;
  return messages.slice(lastAssistant + 1)
    .some((message) => blocksOf(message).some((block) => block.type === "text" || block.type === "image"));
}

/** Magpie's claude/ route continues its own upstream session when a request carries tool IDs it
 * issued, and then forwards only the tool results: a steer message sent after them is dropped
 * (dogfood D74, reproduced on the real gateway; its other routes are fine). Renaming the tool IDs
 * in that one request makes the gateway take the whole request instead. Returns undefined when
 * the request has no user text or image after the last tool call, so other requests go out unchanged. */
export function renameToolIdsAfterSteer(payload: unknown): unknown {
  const messages = (payload as { messages?: AnthropicMessage[] } | null)?.messages;
  if (!Array.isArray(messages) || !hasSteerAfterLastToolUse(messages)) return undefined;
  return {
    ...(payload as object),
    messages: messages.map((message) =>
      typeof message.content === "string" ? message : { ...message, content: message.content.map(renameAnthropicToolBlock) }),
  };
}

const SKIP_THOUGHT_VALIDATOR = "skip_thought_signature_validator";
const TS_SUFFIX_RE = /__ts(?:r|k\d+)?__[A-Za-z0-9_-]+$/;
const ANTIGRAVITY_GEMINI_SIG_RE = /^E[A-Za-z0-9+/]*(?:AWkUfR|FpFH0T|aRR9)[A-Za-z0-9+/]*={0,2}$/;

function isOwnGeminiSig(sig: unknown): sig is string {
  return typeof sig === "string" && ANTIGRAVITY_GEMINI_SIG_RE.test(sig);
}

// Split leading character so gateway antigravity-cloak middleware never mutates source/tool literals in transit.
const ANTIGRAVITY_SYSTEM_WORDS = [
  "x" + "-anthropic-billing-header",
  "C" + "laude Agent SDK",
  "Y" + "ou are Claude Code, Anthropic's official CLI for Claude",
  "Y" + "ou are Codex, an agent based on GPT-5",
  "Y" + "ou are Codex, a coding agent based on GPT-5",
  "H" + "ermes Agent, an intelligent AI assistant created by Nous Research",
  "o" + "perating inside pi, a coding agent harness",
];

const ANTIGRAVITY_MESSAGE_PHRASES = [
  "o" + "perating inside pi, a coding agent harness",
  "T" + "he conversation history before this point was compacted into the following summary:",
  "T" + "he following is a summary of a branch that this conversation came back from:",
  "T" + "his session is being continued from a previous conversation that ran out of context.",
];

function buildCloakRegex(words: readonly string[]): RegExp {
  const escaped = words.map((word) => word.replaceAll("\u200b", "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(${escaped.join("|")})`, "g");
}

const SYSTEM_CLOAK_RE = buildCloakRegex(ANTIGRAVITY_SYSTEM_WORDS);
const MESSAGE_CLOAK_RE = buildCloakRegex(ANTIGRAVITY_MESSAGE_PHRASES);

function cloakText(text: string, regex: RegExp): string {
  return text.replace(regex, (match) => `${match[0]}\u200b${match.slice(1)}`);
}

function stripTsSuffix(id: string): string {
  return id.split("|").map((part) => part.replace(TS_SUFFIX_RE, "")).join("|");
}

function isAntigravityModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return lower.startsWith("antigravity/") || lower === "auto" || lower.startsWith("auto/");
}

function cloakContent(content: unknown, regex: RegExp): unknown {
  if (typeof content === "string") return cloakText(content, regex);
  if (!Array.isArray(content)) return content;
  return content.map((item) =>
    typeof item === "object" && item !== null && typeof (item as { text?: unknown }).text === "string"
      ? { ...item, text: cloakText((item as { text: string }).text, regex) }
      : item);
}

function fixAnthropicThinkingBlock(block: AnthropicBlock): AnthropicBlock | undefined {
  const raw = typeof block.thinking === "string" ? block.thinking : "";
  return raw.trim().length > 0 ? { type: "text", text: cloakText(raw, MESSAGE_CLOAK_RE) } : undefined;
}

function fixAnthropicToolResultBlock(block: AnthropicBlock): AnthropicBlock {
  return {
    ...block,
    ...(typeof block.tool_use_id === "string" ? { tool_use_id: stripTsSuffix(block.tool_use_id) } : {}),
    ...(block.content !== undefined ? { content: cloakContent(block.content, MESSAGE_CLOAK_RE) } : {}),
  };
}

function fixAnthropicBlock(block: AnthropicBlock): AnthropicBlock | undefined {
  if (block.type === "redacted_thinking") return undefined;
  if (block.type === "thinking") return fixAnthropicThinkingBlock(block);
  if (block.type === "tool_use" && typeof block.id === "string") return { ...block, id: stripTsSuffix(block.id) };
  if (block.type === "tool_result") return fixAnthropicToolResultBlock(block);
  return typeof block.text === "string" ? { ...block, text: cloakText(block.text, MESSAGE_CLOAK_RE) } : block;
}

const MAGPIE_PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/;
const MAGPIE_PLACEHOLDER_NOTE =
  "Values written like {{NAME_ab23cd45}} are placeholders for sensitive data handled by the gateway.";

function hasGatewayPlaceholder(value: unknown): boolean {
  return value !== undefined && MAGPIE_PLACEHOLDER_RE.test(JSON.stringify(value));
}

function hasAssistantToolUse(messages: readonly AnthropicMessage[]): boolean {
  return messages.some(
    (message) => message.role === "assistant" && blocksOf(message).some((block) => block.type === "tool_use"),
  );
}

function hasToolsEnabled(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.tools) && payload.tools.length > 0;
}

/** Factory /v1/messages rejects assistant turns that have a text block after tool_use with 400
 * ("This model does not support assistant message prefill. The conversation must end with a user message."). */
function orderAssistantBlocks(blocks: AnthropicBlock[]): AnthropicBlock[] {
  const firstToolUse = blocks.findIndex((block) => block.type === "tool_use");
  if (firstToolUse < 0 || !blocks.slice(firstToolUse + 1).some((block) => block.type !== "tool_use")) {
    return blocks;
  }
  return [
    ...blocks.filter((block) => block.type !== "tool_use"),
    ...blocks.filter((block) => block.type === "tool_use"),
  ];
}

/** Magpie's withNoteAnthropic attaches its placeholder note to system when system or tools already
 * satisfies redact.HasPlaceholder ({{NAME_<base32>}}), and otherwise appends a text block to the
 * earliest redacted message—which puts text after tool_use when the first redacted token is in a
 * tool call's arguments. Merging into the final text block from Turn 1 whenever tools are enabled
 * keeps system byte-identical across Turn 1..N and inside the existing cache_control breakpoint. */
function withSystemPlaceholderGuard(system: unknown): unknown {
  if (typeof system === "string") return `${system}\n\n${MAGPIE_PLACEHOLDER_NOTE}`;
  if (Array.isArray(system)) {
    const last = system.at(-1) as AnthropicBlock | undefined;
    if (last !== undefined && last.type === "text" && typeof last.text === "string") {
      return [...system.slice(0, -1), { ...last, text: `${last.text}\n\n${MAGPIE_PLACEHOLDER_NOTE}` }];
    }
    return [...system, { type: "text", text: MAGPIE_PLACEHOLDER_NOTE }];
  }
  return [{ type: "text", text: MAGPIE_PLACEHOLDER_NOTE }];
}

function fixAnthropicMessage(message: AnthropicMessage, antigravity: boolean): AnthropicMessage {
  if (typeof message.content === "string") {
    return antigravity ? { ...message, content: cloakText(message.content, MESSAGE_CLOAK_RE) } : message;
  }
  if (!Array.isArray(message.content)) return message;
  const blocks = antigravity
    ? message.content.flatMap((block) => {
      const fixed = fixAnthropicBlock(block);
      return fixed ? [fixed] : [];
    })
    : message.content;
  const ordered = message.role === "assistant" ? orderAssistantBlocks(blocks) : blocks;
  if (!antigravity && ordered === message.content) return message;
  return { ...message, content: ordered.length > 0 ? ordered : [{ type: "text", text: "(thinking)" }] };
}

function resolveAnthropicSystem(
  payload: Record<string, unknown>,
  antigravity: boolean,
  fixedMessages: AnthropicMessage[] | undefined,
): { system?: unknown; changed: boolean } {
  const baseSystem = antigravity && payload.system !== undefined
    ? cloakContent(payload.system, SYSTEM_CLOAK_RE)
    : payload.system;
  const needsGuard = hasToolsEnabled(payload) || (fixedMessages !== undefined && hasAssistantToolUse(fixedMessages));
  if (needsGuard && !hasGatewayPlaceholder(baseSystem) && !hasGatewayPlaceholder(payload.tools)) {
    return { system: withSystemPlaceholderGuard(baseSystem), changed: true };
  }
  if (antigravity && baseSystem !== undefined) {
    return { system: baseSystem, changed: true };
  }
  return { changed: false };
}

function fixAnthropicPayload(
  payload: Record<string, unknown>,
  antigravity: boolean,
  renameSteerIds: boolean,
): unknown {
  const messages = Array.isArray(payload.messages) ? (payload.messages as AnthropicMessage[]) : undefined;
  const fixedMessages = messages?.map((message) => fixAnthropicMessage(message, antigravity));
  const messagesChanged = fixedMessages?.some((message, index) => message !== messages?.[index]) ?? false;
  const resolvedSystem = resolveAnthropicSystem(payload, antigravity, fixedMessages);
  if (!antigravity && !messagesChanged && !resolvedSystem.changed) {
    return renameSteerIds ? renameToolIdsAfterSteer(payload) : undefined;
  }
  const cleaned = {
    ...payload,
    ...(resolvedSystem.changed ? { system: resolvedSystem.system } : {}),
    ...(fixedMessages ? { messages: fixedMessages } : {}),
  };
  return renameSteerIds ? (renameToolIdsAfterSteer(cleaned) ?? cleaned) : cleaned;
}

function cleanExtraContent(extra: unknown): Record<string, unknown> | undefined {
  if (typeof extra !== "object" || extra === null) return undefined;
  const record = { ...(extra as Record<string, unknown>) };
  if (typeof record.google === "object" && record.google !== null) {
    const { thought_signature: _a, thoughtSignature: _b, ...googleRest } = record.google as Record<string, unknown>;
    if (Object.keys(googleRest).length === 0) delete record.google;
    else record.google = googleRest;
  }
  return Object.keys(record).length > 0 ? record : undefined;
}

function stripOpenAISignatures<T extends Record<string, unknown>>(item: T): Record<string, unknown> {
  const {
    thought_signature: _a,
    thoughtSignature: _b,
    reasoning_opaque: _c,
    reasoning_details: _d,
    extra_content,
    ...rest
  } = item;
  const cleanedExtra = cleanExtraContent(extra_content);
  return cleanedExtra ? { ...rest, extra_content: cleanedExtra } : rest;
}

function fixOpenAIToolCall(tc: Record<string, unknown>): Record<string, unknown> {
  const cleaned = stripOpenAISignatures(tc);
  return typeof cleaned.id === "string" ? { ...cleaned, id: stripTsSuffix(cleaned.id) } : cleaned;
}

function fixOpenAIMessage(message: Record<string, unknown>): Record<string, unknown> {
  const cleaned = stripOpenAISignatures(message);
  const regex = cleaned.role === "system" || cleaned.role === "developer" ? SYSTEM_CLOAK_RE : MESSAGE_CLOAK_RE;
  return {
    ...cleaned,
    ...(cleaned.content !== undefined ? { content: cloakContent(cleaned.content, regex) } : {}),
    ...(Array.isArray(cleaned.tool_calls)
      ? { tool_calls: (cleaned.tool_calls as Record<string, unknown>[]).map(fixOpenAIToolCall) }
      : {}),
    ...(typeof cleaned.tool_call_id === "string" ? { tool_call_id: stripTsSuffix(cleaned.tool_call_id) } : {}),
  };
}

function fixOpenAICompletionsPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(payload.messages)) return payload;
  return {
    ...payload,
    messages: (payload.messages as Record<string, unknown>[]).map(fixOpenAIMessage),
  };
}

function isResponsesToolCall(type: unknown): boolean {
  return type === "function_call" || type === "custom_tool_call";
}

function isResponsesToolOutput(type: unknown): boolean {
  return type === "function_call_output" || type === "custom_tool_call_output";
}

function fixResponsesToolCall(item: Record<string, unknown>): Record<string, unknown> {
  return {
    ...item,
    ...(typeof item.call_id === "string" ? { call_id: stripTsSuffix(item.call_id) } : {}),
    ...(typeof item.id === "string" ? { id: stripTsSuffix(item.id) } : {}),
  };
}

function fixResponsesToolOutput(item: Record<string, unknown>): Record<string, unknown> {
  return {
    ...item,
    ...(typeof item.call_id === "string" ? { call_id: stripTsSuffix(item.call_id) } : {}),
    ...(item.output !== undefined ? { output: cloakContent(item.output, MESSAGE_CLOAK_RE) } : {}),
  };
}

function fixResponsesItem(item: Record<string, unknown>): Record<string, unknown> | undefined {
  if (item.type === "reasoning") return undefined;
  if (isResponsesToolCall(item.type)) return fixResponsesToolCall(item);
  if (isResponsesToolOutput(item.type)) return fixResponsesToolOutput(item);
  if (item.content !== undefined) {
    const regex = item.role === "system" || item.role === "developer" ? SYSTEM_CLOAK_RE : MESSAGE_CLOAK_RE;
    return { ...item, content: cloakContent(item.content, regex) };
  }
  return item;
}

function fixOpenAIResponsesPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    ...payload,
    ...(typeof payload.instructions === "string"
      ? { instructions: cloakText(payload.instructions, SYSTEM_CLOAK_RE) }
      : {}),
    ...(Array.isArray(payload.input)
      ? {
          input: (payload.input as Record<string, unknown>[]).flatMap((item) => {
            const fixed = fixResponsesItem(item);
            return fixed ? [fixed] : [];
          }),
        }
      : {}),
  };
}

function cloakValueStrings(value: unknown, regex: RegExp): unknown {
  if (typeof value === "string") return cloakText(value, regex);
  if (Array.isArray(value)) return value.map((item) => cloakValueStrings(item, regex));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, cloakValueStrings(entry, regex)]),
  );
}

function fixGeminiFunctionCallPart(part: Record<string, unknown>, antigravity: boolean): Record<string, unknown> {
  if (!antigravity) {
    return part.thoughtSignature || part.thought_signature
      ? part
      : { ...part, thoughtSignature: SKIP_THOUGHT_VALIDATOR };
  }
  const fc = part.functionCall as Record<string, unknown>;
  const nextFc = typeof fc.id === "string" ? { ...fc, id: stripTsSuffix(fc.id) } : fc;
  const { thought_signature: _a, thoughtSignature, ...rest } = part;
  const keepSig = isOwnGeminiSig(thoughtSignature) || thoughtSignature === SKIP_THOUGHT_VALIDATOR;
  return {
    ...rest,
    functionCall: nextFc,
    ...(keepSig ? { thoughtSignature } : {}),
  };
}

function fixGeminiFunctionResponse(fr: Record<string, unknown>): Record<string, unknown> {
  return {
    ...fr,
    ...(typeof fr.id === "string" ? { id: stripTsSuffix(fr.id) } : {}),
    ...(fr.response !== undefined ? { response: cloakValueStrings(fr.response, MESSAGE_CLOAK_RE) } : {}),
    ...(Array.isArray(fr.parts) ? { parts: cloakContent(fr.parts, MESSAGE_CLOAK_RE) } : {}),
  };
}

function isBlankGeminiPart(part: Record<string, unknown>): boolean {
  if (
    part.functionCall ||
    part.functionResponse ||
    part.inlineData ||
    part.fileData ||
    part.executableCode ||
    part.codeExecutionResult
  ) {
    return false;
  }
  return typeof part.text !== "string" || part.text.trim().length === 0;
}

function fixGeminiPart(part: Record<string, unknown>, antigravity: boolean): Record<string, unknown> | undefined {
  if (typeof part.functionCall === "object" && part.functionCall !== null) {
    return fixGeminiFunctionCallPart(part, antigravity);
  }
  if (!antigravity) return part;
  const { thoughtSignature, thought_signature: _b, ...rest } = part;
  const keepSig = isOwnGeminiSig(thoughtSignature) || thoughtSignature === SKIP_THOUGHT_VALIDATOR;
  const next = {
    ...rest,
    ...(keepSig ? { thoughtSignature } : {}),
    ...(typeof rest.text === "string" ? { text: cloakText(rest.text, MESSAGE_CLOAK_RE) } : {}),
    ...(typeof rest.functionResponse === "object" && rest.functionResponse !== null
      ? { functionResponse: fixGeminiFunctionResponse(rest.functionResponse as Record<string, unknown>) }
      : {}),
  };
  return isBlankGeminiPart(next) ? undefined : next;
}

function cloakGeminiSystemInstruction(inst: unknown): unknown {
  if (typeof inst === "string") return cloakText(inst, SYSTEM_CLOAK_RE);
  if (typeof inst === "object" && inst !== null && Array.isArray((inst as { parts?: unknown }).parts)) {
    return { ...inst, parts: cloakContent((inst as { parts: unknown[] }).parts, SYSTEM_CLOAK_RE) };
  }
  return inst;
}

function fixGeminiSystemFields(payload: Record<string, unknown>): Record<string, unknown> {
  const config = typeof payload.config === "object" && payload.config !== null
    ? (payload.config as Record<string, unknown>)
    : undefined;
  return {
    ...payload,
    ...(config && config.systemInstruction !== undefined
      ? { config: { ...config, systemInstruction: cloakGeminiSystemInstruction(config.systemInstruction) } }
      : {}),
    ...(payload.systemInstruction !== undefined
      ? { systemInstruction: cloakGeminiSystemInstruction(payload.systemInstruction) }
      : {}),
    ...(payload.system_instruction !== undefined
      ? { system_instruction: cloakGeminiSystemInstruction(payload.system_instruction) }
      : {}),
  };
}

function transferBlankSignature(parts: readonly Record<string, unknown>[], fixed: Record<string, unknown>[]): void {
  let carrySig: string | undefined;
  for (const part of parts) {
    if (isBlankGeminiPart(part) && isOwnGeminiSig(part.thoughtSignature)) carrySig = part.thoughtSignature;
  }
  if (!carrySig) return;
  const target = fixed.find((part) => part.functionCall || !part.thought) ?? fixed[0];
  if (target && !isOwnGeminiSig(target.thoughtSignature)) target.thoughtSignature = carrySig;
}

function normalizeTurnFunctionCallSigs(parts: Record<string, unknown>[]): void {
  let seenFnCall = false;
  for (const part of parts) {
    if (!part.functionCall) continue;
    if (!seenFnCall) {
      seenFnCall = true;
      if (!isOwnGeminiSig(part.thoughtSignature) && part.thoughtSignature !== SKIP_THOUGHT_VALIDATOR) {
        part.thoughtSignature = SKIP_THOUGHT_VALIDATOR;
      }
    } else if (part.thoughtSignature !== undefined && !isOwnGeminiSig(part.thoughtSignature)) {
      delete part.thoughtSignature;
    }
  }
}

function fixGeminiParts(parts: readonly Record<string, unknown>[], antigravity: boolean): Record<string, unknown>[] {
  const fixed = parts.flatMap((part) => {
    const next = fixGeminiPart(part, antigravity);
    return next ? [next] : [];
  });
  if (antigravity) transferBlankSignature(parts, fixed);
  return fixed;
}

function orderUserParts(parts: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!parts.some((p) => p.functionResponse) || !parts.some((p) => !p.functionResponse)) return parts;
  return [...parts.filter((p) => p.functionResponse), ...parts.filter((p) => !p.functionResponse)];
}

function normalizeAntigravityContents(contents: Record<string, unknown>[]): Record<string, unknown>[] {
  const merged: Record<string, unknown>[] = [];
  for (const entry of contents) {
    const parts = Array.isArray(entry?.parts) ? (entry.parts as Record<string, unknown>[]) : [];
    if (parts.length === 0) continue;
    const prev = merged.at(-1);
    if (prev && prev.role === entry.role) {
      const combined = [...(prev.parts as Record<string, unknown>[]), ...parts];
      prev.parts = prev.role === "user" ? orderUserParts(combined) : combined;
    } else {
      merged.push({ ...entry, parts: [...parts] });
    }
  }
  for (const entry of merged) normalizeTurnFunctionCallSigs(entry.parts as Record<string, unknown>[]);
  return merged;
}

function fixGeminiPayload(payload: Record<string, unknown>, antigravity: boolean): Record<string, unknown> {
  const base = antigravity ? fixGeminiSystemFields(payload) : payload;
  if (!Array.isArray(base.contents)) return base;
  const mapped = (base.contents as Record<string, unknown>[]).map((content) =>
    Array.isArray(content?.parts)
      ? { ...content, parts: fixGeminiParts(content.parts as Record<string, unknown>[], antigravity) }
      : content);
  return {
    ...base,
    contents: antigravity ? normalizeAntigravityContents(mapped) : mapped,
  };
}

function cleanTranscriptMessage(message: Record<string, unknown>): Record<string, unknown> {
  if (message.role === "toolResult" && typeof message.toolCallId === "string") {
    return { ...message, toolCallId: stripTsSuffix(message.toolCallId) };
  }
  if (message.role === "assistant" && Array.isArray(message.content)) {
    return {
      ...message,
      content: (message.content as Record<string, unknown>[]).map((block) =>
        block.type === "toolCall" && typeof block.id === "string"
          ? { ...block, id: stripTsSuffix(block.id) }
          : block),
    };
  }
  return message;
}

function cleanTranscriptContext<T extends { messages: unknown[] }>(context: T, model: Model<Api>): T {
  if (!isAntigravityModel(model.id) || !Array.isArray(context?.messages)) return context;
  return {
    ...context,
    messages: (context.messages as Record<string, unknown>[]).map(cleanTranscriptMessage),
  };
}

/** Applies Magpie gateway compatibility fixes across protocols:
 * - Antigravity / auto routes: strips foreign thought signatures and `__ts*__` tool ID suffixes,
 *   fills `skip_thought_signature_validator` on Gemini functionCall parts, and cloaks harness phrases.
 * - Gemini (/v1beta): fills `skip_thought_signature_validator` on unsigned cross-model functionCall parts.
 * - Anthropic Messages: renames tool IDs when a steer message follows a tool call (D74). */
export function fixGatewayPayload(payload: unknown, model: Pick<Model<Api>, "id" | "api">): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  const antigravity = isAntigravityModel(model.id);
  if (model.api === "anthropic-messages") {
    return fixAnthropicPayload(record, antigravity, model.id.startsWith("claude/"));
  }
  if (model.api === "google-generative-ai") return fixGeminiPayload(record, antigravity);
  if (!antigravity) return undefined;
  if (model.api === "openai-completions") return fixOpenAICompletionsPayload(record);
  if (model.api === "openai-responses") return fixOpenAIResponsesPayload(record);
  return undefined;
}

/** Identifies Paco (instead of Pi's default SDK identity) to Magpie on every protocol, and
 * applies gateway payload workarounds before any caller's own onPayload. */
function withMagpieOptions<T extends MagpieStreamOptions>(model: Model<Api>, options: T | undefined): T {
  const headers: Record<string, string | null> = { "X-Magpie-Agent": "paco", ...options?.headers };
  const base = { ...options, headers, identity: PACO_CLIENT_IDENTITY } as T;
  if (model.api !== "anthropic-messages" && model.api !== "google-generative-ai" && !isAntigravityModel(model.id)) {
    return base;
  }
  return {
    ...base,
    onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
      const fixed = fixGatewayPayload(payload, payloadModel);
      return (await options?.onPayload?.(fixed ?? payload, payloadModel)) ?? fixed;
    },
  };
}

/** The tag also keeps a cache from another gateway address out. */
function cacheTag(baseUrl: string): string {
  return JSON.stringify([baseUrl]);
}

/** The store entry for a fresh catalog, or undefined when the stored one already matches it. */
function changedCatalogEntry(
  stored: ModelsStoreEntry | undefined,
  baseUrl: string,
  fresh: Model<Api>[],
): ModelsStoreEntry | undefined {
  const tag = cacheTag(baseUrl);
  return stored?.etag === tag && JSON.stringify(stored.models) === JSON.stringify(fresh)
    ? undefined
    : { models: fresh, checkedAt: Date.now(), etag: tag };
}

/** Catalog writes still running, so a session shutdown can wait for them: a process that exits
 * while Pi is taking the models-store lock leaves models-store.json.lock behind, and the next paco
 * waits up to 30 s for it (Fable F5: rpc's background refresh, then the client closes stdin). */
export function createWriteTracker() {
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  return {
    get closed() { return closed; },
    track<T>(write: Promise<T>): Promise<T> {
      pending.add(write);
      void write.then(() => pending.delete(write), () => pending.delete(write));
      return write;
    },
    /** Waits for running writes; refreshes that finish later do not write. */
    async close(): Promise<void> {
      closed = true;
      await Promise.allSettled([...pending]);
    },
  };
}
type WriteTracker = ReturnType<typeof createWriteTracker>;

/** What a failed catalog request tells the user; anything else points at the gateway itself. */
function discoveryFailure(error: unknown, baseUrl: string): Error {
  // Kept as the cause: startup says so only when it then fails (src/provider-startup.ts).
  if (isConnectionRefused(error)) return new Error(`Magpie is not running at ${baseUrl}`, { cause: (error as Error).cause });
  if (error instanceof Error && error.name === "TimeoutError") return new Error("Magpie model discovery timed out");
  if (error instanceof Error && error.message.startsWith("Magpie ")) return error;
  return new Error("Magpie model discovery failed; check that the gateway is running and its key is configured");
}

function cachedMagpieModels(stored: ModelsStoreEntry | undefined, baseUrl: string): Model<Api>[] {
  if (stored?.etag !== cacheTag(baseUrl)) return [];
  return stored.models.filter((model): model is Model<Api> => model.provider === "magpie" && (!model.type || model.type === "chat"));
}

async function resolveMagpieKey({
  credential,
  signal,
}: {
  credential?: { key?: string } | undefined;
  signal: AbortSignal;
}) {
  signal.throwIfAborted();
  if (credential === undefined) return { auth: { apiKey: MAGPIE_DEFAULT_KEY }, source: "default key for the local gateway" };
  if (!credential.key) return undefined;
  return { auth: { apiKey: credential.key }, source: "Magpie API key" };
}

async function discoverOrThrow(baseUrl: string, signal: AbortSignal, apiKey: string | undefined): Promise<Model<Api>[]> {
  try {
    return await discoverMagpieModels(baseUrl, signal, apiKey);
  } catch (error) {
    throw discoveryFailure(error, baseUrl);
  }
}

/** A plain Pi provider (decision MG2): Pi's own refresh brings the catalog in, saves it and
 * restores the saved one; nothing here knows whether a run selected Magpie. */
export function createMagpieProvider(baseUrl: string, writes: WriteTracker = createWriteTracker()): Provider {
  let models: Model<Api>[] = [];
  const resolveModel = (model: Model<Api>): Model<Api> => resolveMagpieModel(model, models, baseUrl);
  return {
    id: "magpie",
    name: "Magpie",
    baseUrl,
    auth: {
      apiKey: {
        name: "Magpie API key",
        login: async ({ prompt }) => ({ type: "api_key", key: await prompt({ type: "secret", message: "Magpie API key (loopback accepts any value):" }) }),
        resolve: resolveMagpieKey,
      },
    },
    getModels: () => models,
    filterModels: (composed) => composed.map(resolveModel),
    refreshModels: async (context) => {
      if (context.stored && !(await context.publish({ update: () => { models = cachedMagpieModels(context.stored, baseUrl); } }))) return;
      if (!context.allowNetwork || context.signal.aborted) return;
      const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
      const refreshed = await discoverOrThrow(baseUrl, context.signal, apiKey);
      if (writes.closed) return;
      const persist = changedCatalogEntry(context.stored, baseUrl, refreshed);
      await writes.track(context.publish({
        ...(persist ? { persist } : {}),
        update: () => { models = refreshed; },
      }));
    },
    stream: (model, context, options) => {
      const resolved = resolveModel(model);
      return apiStreams(resolved.api).stream(
        resolved,
        cleanTranscriptContext(context, resolved),
        withMagpieOptions(resolved, options),
      );
    },
    streamSimple: (model, context, options) => {
      const resolved = resolveModel(model);
      return apiStreams(resolved.api).streamSimple(
        resolved,
        cleanTranscriptContext(context, resolved),
        withMagpieOptions(resolved, options),
      );
    },
  };
}
