// Effective provider request-size and image-count limits, resolved strictly from Pi's
// Model.inputLimits first and filled for known cloud providers/families whose catalog entry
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

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "lm-studio", "vllm", "llama-cpp", "llama.cpp", "local"]);

function isBedrockModel(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
  return (
    model.provider === "amazon-bedrock"
    || model.api === "bedrock-converse-stream"
    || /(?:^|\/)bedrock\//i.test(model.id)
  );
}

function isGeminiModel(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
  return (
    model.provider === "google"
    || model.provider === "google-vertex"
    || model.api === "google-generative-ai"
    || model.api === "google-vertex"
    || /(?:^|\/)gemini-/i.test(model.id)
  );
}

function isClaudeModel(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
  return (
    model.provider === "anthropic"
    || model.api === "anthropic-messages"
    || /(?:^|\/)claude-/i.test(model.id)
  );
}

function isGrokModel(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
  return model.provider === "xai" || /(?:^|\/)grok-/i.test(model.id);
}

function isCodexOrOpenAiProxy(model: Pick<Model<Api>, "provider" | "api" | "id">): boolean {
  return (
    model.provider === "openai-codex"
    || model.api === "openai-codex-responses"
    || (model.provider !== "openai" && /(?:^|\/)(?:codex|gpt-)/i.test(model.id))
  );
}

function claudeFallbackImageLimit(modelId: string): number {
  return /claude-(?:haiku|sonnet|opus)-4/i.test(modelId) ? 100 : 600;
}

function familyFallbackLimits(
  model: Pick<Model<Api>, "provider" | "api" | "id">,
): Omit<EffectiveInputLimits, "source"> | undefined {
  if (LOCAL_PROVIDERS.has(model.provider.toLowerCase())) return undefined;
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

type RawLimits = Omit<EffectiveInputLimits, "source">;

function extractDeclaredLimits(
  declared: Model<Api>["inputLimits"],
): RawLimits {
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
 * documented family defaults fill only the fields the catalog omitted. Returns undefined when
 * neither the model nor known cloud families declare a limit (e.g. local Ollama). */
export function resolveEffectiveInputLimits(
  model: Pick<Model<Api>, "provider" | "api" | "id" | "inputLimits"> | undefined,
): EffectiveInputLimits | undefined {
  if (model === undefined) return undefined;
  const declared = extractDeclaredLimits(model.inputLimits);
  const fallback = familyFallbackLimits(model);
  const merged: RawLimits = {
    ...fallback,
    ...declared,
  };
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

/** Whether consecutive toolResult messages are grouped into one provider user message (e.g.
 * Amazon Bedrock Converse and Anthropic Messages). Used for accurate maxImagesPerMessage checks. */
export function groupsConsecutiveToolResults(
  model: Pick<Model<Api>, "provider" | "api" | "id"> | undefined,
): boolean {
  if (model === undefined) return false;
  return isBedrockModel(model) || isClaudeModel(model);
}
