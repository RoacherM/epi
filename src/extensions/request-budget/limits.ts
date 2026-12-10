// Effective provider request-size and image-count limits, resolved strictly from Pi's
// Model.inputLimits first and filled only for known cloud providers/transports whose catalog entry
// omits maxRequestBytes or image caps. Zero Paco/Magpie-specific coupling: works in native Pi.
import type { Api, Model } from "@earendil-works/pi-ai";

export const MIB = 1024 * 1024;
const KIB = 1024;
const DEFAULT_HARD_MARGIN_BYTES = 256 * KIB;
const MAX_HARD_MARGIN_RATIO = 0.06;

export interface EffectiveInputLimits {
  readonly maxRequestBytes?: number;
  readonly maxImagesPerRequest?: number;
  readonly maxImagesPerMessage?: number;
  readonly maxImageBytes?: number;
  readonly source: "model" | "fallback" | "merged";
}

export interface RequestBudgetThresholds {
  /** Fraction of maxRequestBytes at which seen images are cleared or post-run compaction runs. */
  readonly softByteRatio?: number;
  /** Fraction of maxImagesPerRequest at which seen images are cleared on turn_end. */
  readonly softImageRatio?: number;
  /** Fixed safety margin subtracted from maxRequestBytes (clamped to <= 6% for tiny caps). */
  readonly hardMarginBytes?: number;
}

export interface ComputedBudget {
  readonly maxRequestBytes?: number;
  readonly softBytes?: number;
  readonly hardBytes?: number;
  readonly maxImagesPerRequest?: number;
  readonly softImages?: number;
  readonly maxImagesPerMessage?: number;
}

/** Providers whose endpoints are known hosted cloud APIs or cloud proxies. Unknown custom/local
 * providers (e.g. `ollama`, `corp-ollama`, self-hosted gateways) are NOT guessed by model name
 * unless their transport API itself is cloud-exclusive or Model.inputLimits is explicitly set. */
const KNOWN_CLOUD_PROVIDERS = new Set([
  "anthropic",
  "amazon-bedrock",
  "google",
  "google-vertex",
  // Pi 1.9's Google AI Ultra plan sign-in (api google-interactions, generativelanguage.googleapis.com).
  "google-ai-ultra",
  "openai",
  "openai-codex",
  "xai",
  "magpie",
  "openrouter",
  "opencode-go",
  "github-copilot",
  "vercel-ai-gateway",
]);

const GOOGLE_APIS = new Set(["google-generative-ai", "google-vertex"]);
const ALWAYS_GROUPING_APIS = new Set(["bedrock-converse-stream", "anthropic-messages"]);
const VIRTUAL_MODEL_API = "pi-virtual";

const CLOUD_ONLY_APIS = new Set([
  "anthropic-messages",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-vertex",
  "openai-codex-responses",
]);

type ModelRef = Pick<Model<Api>, "provider" | "api" | "id">;

function isKnownCloudTarget(model: ModelRef): boolean {
  return KNOWN_CLOUD_PROVIDERS.has(model.provider.toLowerCase()) || CLOUD_ONLY_APIS.has(model.api);
}

function isBedrockModel(model: ModelRef): boolean {
  return (
    model.provider === "amazon-bedrock"
    || model.api === "bedrock-converse-stream"
    || /(?:^|\/)bedrock\//i.test(model.id)
  );
}

function isGeminiModel(model: ModelRef): boolean {
  return (
    model.provider === "google"
    || model.provider === "google-vertex"
    || model.api === "google-generative-ai"
    || model.api === "google-vertex"
    || /(?:^|\/)gemini-/i.test(model.id)
  );
}

function isClaudeModel(model: ModelRef): boolean {
  return (
    model.provider === "anthropic"
    || model.api === "anthropic-messages"
    || /(?:^|\/)claude-/i.test(model.id)
  );
}

function isGrokModel(model: ModelRef): boolean {
  return model.provider === "xai" || /(?:^|\/)grok-/i.test(model.id);
}

function isCodexOrOpenAiProxy(model: ModelRef): boolean {
  return (
    model.provider === "openai-codex"
    || model.api === "openai-codex-responses"
    || (model.provider !== "openai" && /(?:^|\/)(?:codex|gpt-)/i.test(model.id))
  );
}

function claudeFallbackImageLimit(modelId: string): number {
  const lower = modelId.toLowerCase();
  if (/claude-3/.test(lower)) return 100;
  // pi-ai@1.8.0 sets 600 for Claude 4.6+ / 5.x (both hyphen & OpenRouter dot notation), 100 for 3.x / 4.0–4.5.
  const match = /claude-(?:haiku|sonnet|opus)-4(?:[-.](\d{1,2})\b)?/.exec(lower);
  if (match) {
    const minor = match[1] === undefined ? 0 : Number(match[1]);
    return minor <= 5 ? 100 : 600;
  }
  return 600;
}

type RawLimits = Omit<EffectiveInputLimits, "source">;

function familyFallbackLimits(model: ModelRef): RawLimits | undefined {
  if (model.api === VIRTUAL_MODEL_API || !isKnownCloudTarget(model)) return undefined;
  if (isBedrockModel(model)) return { maxRequestBytes: 25 * MIB, maxImagesPerMessage: 20 };
  if (isGeminiModel(model)) return { maxRequestBytes: 20 * MIB, maxImagesPerRequest: 3600 };
  if (isGrokModel(model)) return { maxRequestBytes: 32 * MIB, maxImagesPerRequest: 10 };
  if (isClaudeModel(model)) {
    return { maxRequestBytes: 32 * MIB, maxImagesPerRequest: claudeFallbackImageLimit(model.id) };
  }
  if (isCodexOrOpenAiProxy(model)) return { maxRequestBytes: 32 * MIB };
  if (model.provider === "openai") return { maxRequestBytes: 50 * MIB, maxImagesPerRequest: 1500 };
  return undefined;
}

function extractDeclaredLimits(declared: Model<Api>["inputLimits"]): RawLimits {
  if (declared === undefined) return {};
  return {
    ...(declared.maxRequestBytes === undefined ? {} : { maxRequestBytes: declared.maxRequestBytes }),
    ...(declared.images?.maxPerRequest === undefined ? {} : { maxImagesPerRequest: declared.images.maxPerRequest }),
    ...(declared.images?.maxPerMessage === undefined ? {} : { maxImagesPerMessage: declared.images.maxPerMessage }),
    ...(declared.images?.resize?.maxBytes === undefined ? {} : { maxImageBytes: declared.images.resize.maxBytes }),
  };
}

function hasAnyCoreLimit(limits: RawLimits): boolean {
  return (
    limits.maxRequestBytes !== undefined
    || limits.maxImagesPerRequest !== undefined
    || limits.maxImagesPerMessage !== undefined
  );
}

function usedFallbackField(declared: RawLimits, fallback: RawLimits | undefined): boolean {
  if (fallback === undefined) return false;
  return (
    (declared.maxRequestBytes === undefined && fallback.maxRequestBytes !== undefined)
    || (declared.maxImagesPerRequest === undefined && fallback.maxImagesPerRequest !== undefined)
    || (declared.maxImagesPerMessage === undefined && fallback.maxImagesPerMessage !== undefined)
  );
}

/** Resolve effective limits for a model: explicit Model.inputLimits always wins field-by-field;
 * documented cloud defaults fill only omitted fields for known cloud providers/transports.
 * Returns undefined for local/unknown providers without explicit Model.inputLimits. */
export function resolveEffectiveInputLimits(
  model: Pick<Model<Api>, "provider" | "api" | "id" | "inputLimits"> | undefined,
): EffectiveInputLimits | undefined {
  if (model === undefined) return undefined;
  const declared = extractDeclaredLimits(model.inputLimits);
  const fallback = familyFallbackLimits(model);
  const merged: RawLimits = { ...fallback, ...declared };
  if (!hasAnyCoreLimit(merged)) return undefined;
  const hasDeclared = hasAnyCoreLimit(declared);
  const usedFallback = usedFallbackField(declared, fallback);
  const source: EffectiveInputLimits["source"] = hasDeclared && usedFallback
    ? "merged"
    : hasDeclared ? "model" : "fallback";
  return { ...merged, source };
}

function clampRatio(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(0.98, Math.max(0.1, value));
}

/** Compute soft and hard enforcement budgets from effective limits. Proportional margin capping
 * ensures legal tiny maxRequestBytes (e.g. unit tests or tight proxies) never produce <= 0. */
export function computeBudget(
  limits: EffectiveInputLimits,
  thresholds: RequestBudgetThresholds = {},
): ComputedBudget {
  const softByteRatio = clampRatio(thresholds.softByteRatio, 0.75);
  const softImageRatio = clampRatio(thresholds.softImageRatio, 0.80);
  const requestedMargin = thresholds.hardMarginBytes ?? DEFAULT_HARD_MARGIN_BYTES;

  let softBytes: number | undefined;
  let hardBytes: number | undefined;
  if (limits.maxRequestBytes !== undefined) {
    const cap = Math.max(1, Math.floor(limits.maxRequestBytes));
    const margin = Math.min(Math.max(0, Math.floor(requestedMargin)), Math.floor(cap * MAX_HARD_MARGIN_RATIO));
    hardBytes = Math.max(1, cap - margin);
    softBytes = Math.max(1, Math.min(hardBytes, Math.floor(cap * softByteRatio)));
  }

  let softImages: number | undefined;
  if (limits.maxImagesPerRequest !== undefined) {
    const cap = Math.max(1, Math.floor(limits.maxImagesPerRequest));
    softImages = Math.max(1, Math.floor(cap * softImageRatio));
  }

  return {
    ...(limits.maxRequestBytes === undefined ? {} : { maxRequestBytes: limits.maxRequestBytes }),
    ...(softBytes === undefined ? {} : { softBytes }),
    ...(hardBytes === undefined ? {} : { hardBytes }),
    ...(limits.maxImagesPerRequest === undefined ? {} : { maxImagesPerRequest: limits.maxImagesPerRequest }),
    ...(softImages === undefined ? {} : { softImages }),
    ...(limits.maxImagesPerMessage === undefined ? {} : { maxImagesPerMessage: limits.maxImagesPerMessage }),
  };
}

function googleGroupsToolResults(modelId: string): boolean {
  // Matches pi-ai/dist/api/google-shared.js supportsMultimodalFunctionResponse:
  // Gemini 3+ merges toolResult images into one user content; Gemini 1.x/2.x emits separate contents.
  const match = /gemini(?:-live)?-(\d+)/i.exec(modelId);
  if (!match) return true;
  return Number.parseInt(match[1]!, 10) >= 3;
}

/** Whether the model's wire transport merges consecutive toolResult messages into a single
 * provider user message (Bedrock Converse, Anthropic Messages, Google Gemini 3+ / Vertex). */
export function groupsConsecutiveToolResults(
  model: Pick<Model<Api>, "provider" | "api" | "id"> | undefined,
): boolean {
  if (model === undefined) return false;
  if (ALWAYS_GROUPING_APIS.has(model.api)) return true;
  if (GOOGLE_APIS.has(model.api)) return googleGroupsToolResults(model.id);
  return false;
}
