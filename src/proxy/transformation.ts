/**
 * Generic pipeline pieces shared by provider-specific request transformers.
 *
 * A provider transformer is responsible only for locating eligible pieces of
 * provider content and rebuilding the provider request. This module owns
 * everything that is independent of the provider and of the individual
 * strategies:
 *
 * - configuration validation and defaults;
 * - detection of content that already carries a Skimroom optimization marker,
 *   so re-sent historical messages are never recursively rewritten;
 * - content-type classification (JSON vs. text-like log output) so only the
 *   strategy that applies is invoked;
 * - invocation of the existing strategies through the existing optimizer
 *   (with thresholds scaled so the delivered content, including any notice,
 *   actually meets the configured savings);
 * - the reusable "Skimroom Context Notice" presentation.
 *
 * The strategies themselves are never duplicated here.
 */
import { createOptimizer } from "../engine/engine.js";
import {
  CONTENT_REFERENCE_PREFIX,
  contentReferenceFromDigest,
  parseContentReference,
  type ContentReference,
  type ContentStore,
} from "../storage/content-store.js";
import { sha256Hex, utf8ByteLength } from "../storage/encoding.js";
import {
  minimumSavings,
  TEXT_STRATEGY_NAMES,
  textStrategy,
  type TextStrategyName,
} from "../strategies/registry.js";
import { OptimizationInputError, type ContentType } from "../types.js";
import { ProxyConfigurationError } from "./errors.js";
import type { ProxyOptimizationMiddleware } from "./optimization.js";
import { retainingStore } from "./retention.js";
import {
  DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
  TOOL_RESULT_STRATEGY_NAMES,
  type ProxyTransformationOptions,
  type ResolvedToolResultConfig,
  type ResolvedTransformation,
  type ToolResultStrategyName,
} from "./transformation-types.js";
import type { ToolResultSkipReason, ToolResultTransformationStrategy } from "./types.js";

/** Default minimum tool-result size before optimization is attempted. */
export const DEFAULT_MIN_TOOL_RESULT_INPUT_BYTES = 1_024;
/** Default minimum absolute bytes the delivered tool result must save. */
export const DEFAULT_MIN_TOOL_RESULT_SAVINGS_BYTES = 128;
/** Default minimum fraction of original bytes the delivered tool result must save. */
export const DEFAULT_MIN_TOOL_RESULT_SAVINGS_RATIO = 0.05;

/** Opening marker of the generated notice. Also used for idempotency detection. */
export const SKIMROOM_NOTICE_MARKER = "[Skimroom Context Notice]";
/** Prefix of an embedded strategy retention footer (`[skimroom: ...]`). */
const SKIMROOM_EMBEDDED_MARKER = "[skimroom:";
/** Matches any Skimroom content reference embedded in tool output. */
const SKIMROOM_REFERENCE_PATTERN = /skimroom:\/\/v1\/[0-9a-f]{64}/;
/**
 * Upper bound on how much text is inspected for existing markers. Markers are
 * generated at the start (notice) or end (log-compaction footer) of the
 * delivered content, so checking both ends is sufficient and bounded.
 */
const MARKER_SCAN_WINDOW = 4_096;
/**
 * How much smaller a reversible result must be than a lossless one to be
 * preferred. Lossless output never needs a retrieval call.
 */
const REVERSIBLE_ADVANTAGE = 0.05;

/**
 * Returns true when `content` already carries a Skimroom optimization marker
 * or content reference. Such content is never optimized again, which makes
 * re-sent conversation history idempotent and keeps historical bytes stable.
 */
export function containsSkimroomMarker(content: string): boolean {
  const head = content.slice(0, MARKER_SCAN_WINDOW);
  const tail =
    content.length > MARKER_SCAN_WINDOW ? content.slice(-MARKER_SCAN_WINDOW) : "";
  if (
    head.includes(SKIMROOM_NOTICE_MARKER) ||
    head.includes(SKIMROOM_EMBEDDED_MARKER) ||
    tail.includes(SKIMROOM_NOTICE_MARKER) ||
    tail.includes(SKIMROOM_EMBEDDED_MARKER) ||
    SKIMROOM_REFERENCE_PATTERN.test(head) ||
    SKIMROOM_REFERENCE_PATTERN.test(tail)
  ) {
    return true;
  }
  return false;
}

/** Whether a strategy name is a supported live tool-result strategy. */
export function isToolResultStrategyName(
  value: unknown,
): value is ToolResultStrategyName {
  return (
    typeof value === "string" &&
    (TOOL_RESULT_STRATEGY_NAMES as readonly string[]).includes(value)
  );
}

function readNonNegativeInteger(
  value: number | undefined,
  fallback: number,
  name: string,
  minimum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      `${name} must be an integer greater than or equal to ${String(minimum)}`,
    );
  }
  return resolved;
}

function readStrategies(
  value: readonly ToolResultStrategyName[] | undefined,
): readonly ToolResultStrategyName[] {
  if (value === undefined) {
    return [...DEFAULT_TOOL_RESULT_STRATEGY_NAMES];
  }
  if (!Array.isArray(value)) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "toolResults.strategies must be an array of strategy names",
    );
  }
  const unique: ToolResultStrategyName[] = [];
  for (const candidate of value) {
    if (!isToolResultStrategyName(candidate)) {
      throw new ProxyConfigurationError(
        "invalid-transformation",
        `Unknown tool-result strategy "${String(candidate)}". Supported strategies: ${TOOL_RESULT_STRATEGY_NAMES.join(", ")}`,
      );
    }
    if (!unique.includes(candidate)) {
      unique.push(candidate);
    }
  }
  return unique;
}

/** Validates tool-result optimization options and applies defaults. */
export function resolveToolResultConfig(
  options: ProxyTransformationOptions["toolResults"] = {},
): ResolvedToolResultConfig {
  const candidate: unknown = options;
  if (typeof candidate !== "object" || candidate === null) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "toolResults configuration must be an object",
    );
  }
  const record = candidate as Record<string, unknown>;
  const enabled = record["enabled"] ?? false;
  if (typeof enabled !== "boolean") {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "toolResults.enabled must be a boolean",
    );
  }
  const strategies = readStrategies(
    record["strategies"] as readonly ToolResultStrategyName[] | undefined,
  );
  const minInputBytes = readNonNegativeInteger(
    typeof record["minInputBytes"] === "number" ? record["minInputBytes"] : undefined,
    DEFAULT_MIN_TOOL_RESULT_INPUT_BYTES,
    "toolResults.minInputBytes",
    1,
  );
  const minSavingsBytes = readNonNegativeInteger(
    typeof record["minSavingsBytes"] === "number" ? record["minSavingsBytes"] : undefined,
    DEFAULT_MIN_TOOL_RESULT_SAVINGS_BYTES,
    "toolResults.minSavingsBytes",
    0,
  );
  const minSavingsRatio =
    record["minSavingsRatio"] ?? DEFAULT_MIN_TOOL_RESULT_SAVINGS_RATIO;
  if (
    typeof minSavingsRatio !== "number" ||
    !Number.isFinite(minSavingsRatio) ||
    minSavingsRatio < 0 ||
    minSavingsRatio >= 1
  ) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "toolResults.minSavingsRatio must be a finite number in [0, 1)",
    );
  }
  const storage = record["storage"];
  if (storage !== undefined) {
    if (
      typeof storage !== "object" ||
      storage === null ||
      typeof (storage as Record<string, unknown>)["put"] !== "function" ||
      typeof (storage as Record<string, unknown>)["get"] !== "function" ||
      typeof (storage as Record<string, unknown>)["has"] !== "function"
    ) {
      throw new ProxyConfigurationError(
        "invalid-transformation",
        "toolResults.storage must implement the ContentStore contract",
      );
    }
  }
  return {
    strategies,
    minInputBytes,
    minSavingsBytes,
    minSavingsRatio,
    ...(storage === undefined ? {} : { storage: storage as ContentStore }),
  };
}

/**
 * Validates the explicit `optimization` option of the local proxy. Returns
 * `{ mode: "disabled" }` when no transformation configuration is supplied.
 */
export function resolveTransformationOptions(
  options: ProxyTransformationOptions | undefined,
): ResolvedTransformation {
  if (options === undefined) {
    return { mode: "disabled" };
  }
  const candidate: unknown = options;
  if (typeof candidate !== "object" || candidate === null) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "optimization configuration must be an object",
    );
  }
  const record = candidate as Record<string, unknown>;
  const mode = record["mode"] ?? "disabled";
  if (mode !== "disabled" && mode !== "enabled") {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      'optimization.mode must be "disabled" or "enabled"',
    );
  }
  if (mode === "disabled") {
    return { mode: "disabled" };
  }
  const toolResultsOptions: unknown = record["toolResults"] ?? {};
  if (typeof toolResultsOptions !== "object" || toolResultsOptions === null) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "toolResults configuration must be an object",
    );
  }
  const enabled = (toolResultsOptions as Record<string, unknown>)["enabled"] ?? false;
  if (typeof enabled !== "boolean") {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "toolResults.enabled must be a boolean",
    );
  }
  if (!enabled) {
    // `mode: "enabled"` alone never enables a transformation: each future
    // transformation family must be enabled individually.
    return { mode: "disabled" };
  }
  return {
    mode: "enabled",
    recordMode: "tool-results",
    toolResults: resolveToolResultConfig(toolResultsOptions),
  };
}

/**
 * Validates a legacy-option middleware that requests live transformation.
 * Returns `undefined` when the middleware is not a transformation middleware.
 */
export function resolveTransformationMiddleware(
  middleware: ProxyOptimizationMiddleware | undefined,
): ResolvedTransformation | undefined {
  if (middleware === undefined) {
    return undefined;
  }
  const record = middleware as unknown as Record<string, unknown>;
  if (record["mode"] !== "tool-results") {
    return undefined;
  }
  if (typeof record["name"] !== "string") {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "transformation middleware must have a string name",
    );
  }
  const toolResults = record["toolResults"];
  if (typeof toolResults !== "object" || toolResults === null) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "transformation middleware must include validated toolResults configuration",
    );
  }
  const enabled = (toolResults as Record<string, unknown>)["enabled"];
  if (enabled !== undefined && enabled !== true) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "transformation middleware toolResults must be enabled",
    );
  }
  return {
    mode: "enabled",
    recordMode: "tool-results",
    toolResults: resolveToolResultConfig(toolResults),
  };
}

/** Human-readable label used to describe the active transformation mode. */
export function transformationStrategyLabel(config: ResolvedToolResultConfig): string {
  if (config.strategies.length === 0) {
    return "none";
  }
  return `tool-results (${config.strategies.join(", ")}); durable storage ${config.storage === undefined ? "not configured (lossless only)" : "configured"}`;
}

/** Result of classifying tool-result text for strategy selection. */
export type ToolResultClassification =
  | { readonly contentType: "json"; readonly strategy: ToolResultTransformationStrategy }
  | { readonly contentType: "log"; readonly strategy: ToolResultTransformationStrategy }
  | { readonly kind: "unsupported" };

/** Text-like content must contain actual line breaks to be treated as logs. */
const LOG_LINE_BREAK = /\r?\n/;
/**
 * Control characters other than common whitespace make binary output unsupported.
 * Colour codes (`ESC [ ... m`) only decorate text, so they are allowed; any other
 * escape sequence, such as one that moves the cursor, is not.
 */
const BINARY_CONTROL =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f]|\u001b(?!\[[0-9;:]{0,40}m)/;
/** Longest single-line prefix inspected when sniffing JSON. */
const JSON_SNIFF_LIMIT = 1_000_000;

/**
 * Classifies tool-result text as JSON, text-like log output, or unsupported.
 *
 * Only valid JSON (object, array, string, number, boolean, or null) is
 * classified as JSON. Text with binary control characters is left untouched.
 * Content is only classified as a log when it contains line breaks; the
 * log-compaction strategy itself confirms whether anything is collapsible.
 */
export function classifyToolResult(content: string): ToolResultClassification {
  if (BINARY_CONTROL.test(content)) {
    return { kind: "unsupported" };
  }
  let trimmed = content.trim();
  if (trimmed.length > JSON_SNIFF_LIMIT) {
    trimmed = trimmed.slice(0, JSON_SNIFF_LIMIT);
  }
  if (trimmed.length > 0) {
    const first = trimmed[0];
    if (
      first === "{" ||
      first === "[" ||
      first === '"' ||
      (first !== undefined && /[-0-9tfn]/.test(first))
    ) {
      try {
        JSON.parse(content);
        return { contentType: "json", strategy: "json-compaction" };
      } catch {
        // Not JSON: fall through to text classification.
      }
    }
  }
  if (LOG_LINE_BREAK.test(content)) {
    return { contentType: "log", strategy: "log-compaction" };
  }
  return { kind: "unsupported" };
}

/** Options for building the user-facing optimization notice. */
export interface NoticeOptions {
  /** Reference to the exact retained original content. */
  readonly reference: ContentReference;
  /**
   * Whether the optimized content already embeds the reference itself (as the
   * log-compaction footer does). When true, the notice does not repeat it.
   */
  readonly referenceEmbedded: boolean;
  /** What was done to the output; one line. Defaults to a general statement. */
  readonly explanation?: string;
  /** Skill name of the MCP tool used to retrieve the original. */
  readonly toolName?: string;
}

/** MCP tool name referenced by generated notices. */
export const RETRIEVAL_TOOL_NAME = "retrieve_original";

/**
 * Formats the concise notice that precedes lossy optimized content. It
 * states that the tool output was optimized, names the exact retrieval
 * reference (unless already embedded in the optimized content), and points to
 * the MCP `retrieve_original` tool.
 */
export function formatContextNotice(options: NoticeOptions): string {
  const toolName = options.toolName ?? RETRIEVAL_TOOL_NAME;
  // One line: every shortened output pays for this text on every request.
  const target = options.referenceEmbedded
    ? "the reference embedded below"
    : options.reference;
  return `${SKIMROOM_NOTICE_MARKER} ${options.explanation ?? "Shortened tool output."} The original is preserved: call the MCP tool \`${toolName}\` with ${target}`;
}

/** Joins a notice and optimized content into the delivered tool-result string. */
export function composeOptimizedContent(notice: string, optimized: string): string {
  return `${notice}\n\n${optimized}`;
}

/** Result of evaluating one classified tool-result string against strategies. */
export type ToolResultEvaluation =
  | {
      readonly status: "optimized";
      readonly strategy: ToolResultTransformationStrategy;
      readonly contentType: ContentType;
      readonly deliveredContent: string;
      readonly optimizedContent: string;
      readonly originalBytes: number;
      readonly deliveredBytes: number;
      readonly bytesSaved: number;
      readonly originalRetained: boolean;
      readonly retrievalReferenceAvailable: boolean;
      readonly reference?: ContentReference;
    }
  | {
      readonly status: "skipped";
      readonly strategy: ToolResultTransformationStrategy;
      readonly skipReason: ToolResultSkipReason;
      readonly originalBytes: number;
    };

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function isContentReference(value: unknown): value is ContentReference {
  return typeof value === "string" && parseContentReference(value) !== undefined;
}

/** Enabled strategies that support a content type, in registry order. */
function candidateStrategies(
  contentType: ContentType,
  config: ResolvedToolResultConfig,
): readonly TextStrategyName[] {
  return TEXT_STRATEGY_NAMES.filter(
    (name) =>
      config.strategies.includes(name) &&
      textStrategy(name).metadata.supportedContentTypes.includes(contentType),
  );
}

/**
 * A store that keeps nothing: it only computes the reference the real store
 * would assign. Candidates are compared against it, so content is written to
 * durable storage for the chosen result only.
 */
function createDryRunStore(): ContentStore {
  const references = new Set<string>();
  const unavailable = (): never => {
    throw new Error("The dry-run store holds no content");
  };
  return {
    put(content) {
      const reference = contentReferenceFromDigest(sha256Hex(content));
      references.add(reference);
      return {
        reference,
        bytes: utf8ByteLength(content),
        digest: reference.slice(CONTENT_REFERENCE_PREFIX.length),
        deduplicated: false,
      };
    },
    get: unavailable,
    has: (reference) => references.has(reference),
    delete: unavailable,
    clear: unavailable,
  };
}

/**
 * Evaluates one tool-result string that has already been classified and
 * passed the size and marker checks.
 *
 * With one enabled strategy for the content type, that strategy decides. With
 * several, each is tried without writing to storage and the smallest delivered
 * result wins; a reversible result must beat the best lossless one by
 * `REVERSIBLE_ADVANTAGE`, because reading it may cost a retrieval. The winner is
 * then produced again against the real store. If its original cannot be
 * retained, the best remaining strategy that needs no storage is used instead.
 */
export async function evaluateToolResult(
  content: string,
  classification: Exclude<ToolResultClassification, { kind: "unsupported" }>,
  config: ResolvedToolResultConfig,
  signal?: AbortSignal,
): Promise<ToolResultEvaluation> {
  const { contentType } = classification;
  const enabled = candidateStrategies(contentType, config);
  const usable = enabled.filter(
    (name) =>
      config.storage !== undefined ||
      textStrategy(name).metadata.requiresStorage !== true,
  );
  const only = usable.length === 0 ? enabled[0] : usable[0];
  if (only === undefined) {
    return {
      status: "skipped",
      strategy: classification.strategy,
      skipReason: "strategy-disabled",
      originalBytes: utf8Bytes(content),
    };
  }
  if (usable.length <= 1) {
    return evaluateWithStrategy(content, contentType, only, config, signal);
  }

  const { storage, ...withoutStorage } = config;
  const dryRunConfig: ResolvedToolResultConfig =
    storage === undefined
      ? withoutStorage
      : { ...withoutStorage, storage: createDryRunStore() };
  const ranked: { readonly name: TextStrategyName; readonly cost: number }[] = [];
  let firstSkip: ToolResultEvaluation | undefined;
  for (const name of usable) {
    const trial = await evaluateWithStrategy(
      content,
      contentType,
      name,
      dryRunConfig,
      signal,
    );
    if (trial.status === "optimized") {
      const reversible = textStrategy(name).metadata.requiresStorage === true;
      ranked.push({
        name,
        cost: trial.deliveredBytes / (reversible ? 1 - REVERSIBLE_ADVANTAGE : 1),
      });
    } else {
      firstSkip ??= trial;
    }
  }
  // Stable sort: equal costs keep registry order.
  ranked.sort((left, right) => left.cost - right.cost);

  let retentionFailure: ToolResultEvaluation | undefined;
  for (const { name } of ranked) {
    if (
      retentionFailure !== undefined &&
      textStrategy(name).metadata.requiresStorage === true
    ) {
      continue;
    }
    const evaluation = await evaluateWithStrategy(
      content,
      contentType,
      name,
      config,
      signal,
    );
    if (evaluation.status === "optimized" || evaluation.skipReason === "cancelled") {
      return evaluation;
    }
    retentionFailure ??= evaluation;
  }
  return (
    retentionFailure ??
    firstSkip ?? {
      status: "skipped",
      strategy: only,
      skipReason: "no-optimization-benefit",
      originalBytes: utf8Bytes(content),
    }
  );
}

/**
 * Runs one strategy through the optimization engine.
 *
 * Savings thresholds are applied to the *delivered* content (including the
 * notice) so a transformation is applied only when the bytes the provider
 * receives actually shrink enough. Lossy strategies require a configured
 * content store and a successful retention before any replacement is
 * returned.
 */
async function evaluateWithStrategy(
  content: string,
  contentType: ContentType,
  strategyName: TextStrategyName,
  config: ResolvedToolResultConfig,
  signal: AbortSignal | undefined,
): Promise<ToolResultEvaluation> {
  const strategy = textStrategy(strategyName);
  const originalBytes = utf8Bytes(content);

  if (strategy.metadata.requiresStorage === true && config.storage === undefined) {
    return {
      status: "skipped",
      strategy: strategyName,
      skipReason: "storage-unavailable",
      originalBytes,
    };
  }

  if (signal?.aborted === true) {
    return {
      status: "skipped",
      strategy: strategyName,
      skipReason: "cancelled",
      originalBytes,
    };
  }

  const optimizer = createOptimizer([strategy], {
    ...(config.storage === undefined ? {} : { storage: retainingStore(config.storage) }),
  });

  let result: Awaited<ReturnType<typeof optimizer>>;
  try {
    result = await optimizer(
      { content, contentType: contentType },
      { strategies: [strategyName] },
    );
  } catch (error) {
    if (error instanceof OptimizationInputError) {
      return {
        status: "skipped",
        strategy: strategyName,
        skipReason: contentType === "json" ? "invalid-json" : "strategy-error",
        originalBytes,
      };
    }
    return {
      status: "skipped",
      strategy: strategyName,
      skipReason: "strategy-error",
      originalBytes,
    };
  }

  if (!result.changed) {
    const skipped = result.skippedStrategies.find((entry) => entry.name === strategyName);
    const warningCodes = result.warnings.map((warning) => warning.code);
    let skipReason: ToolResultSkipReason;
    if (
      skipped?.reason === "storage-unavailable" ||
      warningCodes.includes("storage-unavailable")
    ) {
      skipReason = "storage-unavailable";
    } else if (
      warningCodes.includes("retention-error") ||
      skipped?.reason === "strategy-error" ||
      warningCodes.includes("strategy-error")
    ) {
      skipReason = "retention-failed";
    } else if (contentType === "json" && skipped?.reason === "invalid-content") {
      skipReason = "invalid-json";
    } else if (
      skipped?.reason === "no-optimization-benefit" ||
      skipped?.reason === "no-change"
    ) {
      skipReason = "no-optimization-benefit";
    } else {
      skipReason = "no-optimization-benefit";
    }
    return { status: "skipped", strategy: strategyName, skipReason, originalBytes };
  }

  const optimized = result.optimizedContent;

  // A lossy (reversible) strategy must have retained the exact original and
  // produced a retrievable reference; otherwise its output is never delivered.
  let reference: ContentReference | undefined;
  let referenceEmbedded = false;
  if (strategy.metadata.requiresStorage === true) {
    if (!result.originalRetained || !isContentReference(result.originalReference)) {
      return {
        status: "skipped",
        strategy: strategyName,
        skipReason: "retention-failed",
        originalBytes,
      };
    }
    reference = result.originalReference;
    referenceEmbedded = optimized.includes(reference);
  }

  let deliveredContent: string;
  if (reference !== undefined) {
    const notice = formatContextNotice({ reference, referenceEmbedded });
    deliveredContent = composeOptimizedContent(notice, optimized);
  } else {
    deliveredContent = optimized;
  }

  const deliveredBytes = utf8Bytes(deliveredContent);

  if (deliveredBytes >= originalBytes) {
    return {
      status: "skipped",
      strategy: strategyName,
      skipReason: "below-savings-threshold",
      originalBytes,
    };
  }

  const bytesSaved = originalBytes - deliveredBytes;
  const savingsRatio = bytesSaved / originalBytes;
  // Thresholds apply to the delivered content, including any notice.
  // A strategy may lower the defaults, but never a minimum the user chose.
  const own = minimumSavings(strategyName);
  const minSavingsBytes =
    own !== undefined && config.minSavingsBytes === DEFAULT_MIN_TOOL_RESULT_SAVINGS_BYTES
      ? own.bytes
      : config.minSavingsBytes;
  const minSavingsRatio =
    own !== undefined && config.minSavingsRatio === DEFAULT_MIN_TOOL_RESULT_SAVINGS_RATIO
      ? own.ratio
      : config.minSavingsRatio;
  if (bytesSaved < minSavingsBytes || savingsRatio < minSavingsRatio) {
    return {
      status: "skipped",
      strategy: strategyName,
      skipReason: "below-savings-threshold",
      originalBytes,
    };
  }

  return {
    status: "optimized",
    strategy: strategyName,
    contentType: contentType,
    deliveredContent,
    optimizedContent: optimized,
    originalBytes,
    deliveredBytes,
    bytesSaved,
    originalRetained: reference !== undefined,
    retrievalReferenceAvailable: reference !== undefined,
    ...(reference === undefined ? {} : { reference }),
  };
}
