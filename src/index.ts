/**
 * Public package exports.
 *
 * The library API is the canonical surface. Interfaces (CLI now; SDK, proxy,
 * MCP and dashboard later) are thin consumers of these exports.
 */
import { createSkimroom } from "./skimroom.js";
import type {
  OptimizationInput,
  OptimizationOptions,
  OptimizationResult,
} from "./types.js";

export {
  builtinStrategies,
  createSkimroom,
  type Skimroom,
  type SkimroomOptions,
  type SkimroomStorageOptions,
} from "./skimroom.js";

const defaultSkimroom = createSkimroom();

/**
 * Optimizes content with the built-in strategies.
 *
 * This convenience entry point has no content store, so strategies that need
 * retention to stay reversible (such as log compaction) are skipped. Create a
 * Skimroom instance with a store to enable them.
 *
 * @example
 * ```ts
 * const result = await optimize({ content: jsonPayload, contentType: "json" });
 * console.log(result.optimizedContent);
 * console.log(result.statistics.bytesSaved);
 * ```
 */
export function optimize(
  input: OptimizationInput,
  options?: OptimizationOptions,
): Promise<OptimizationResult> {
  return defaultSkimroom.optimize(input, options);
}

export { createOptimizer } from "./engine/engine.js";
export type { OptimizerConfig } from "./engine/engine.js";
export {
  defineStrategy,
  RetentionError,
  StorageUnavailableError,
  type OptimizationStrategy,
  type StrategyContext,
  type StrategyOutcome,
  type StrategyOptimized,
  type StrategyUnchanged,
} from "./strategies/strategy.js";
export { jsonCompactionStrategy } from "./strategies/json-compaction.js";
export {
  createLogCompactionStrategy,
  logCompactionStrategy,
} from "./strategies/log-compaction.js";
export {
  InMemoryContentStore,
  type InMemoryContentStoreOptions,
} from "./storage/memory-content-store.js";
export {
  DurableContentStore,
  type DurableContentStoreOptions,
  type PruneOptions,
  type PruneReport,
} from "./storage/durable-content-store.js";
export {
  CONTENT_REFERENCE_PREFIX,
  ContentEncodingError,
  ContentExpiredError,
  ContentExpiryUnknownError,
  ContentIntegrityError,
  ContentLimitError,
  ContentNotFoundError,
  ContentStorageError,
  ContentStoreConfigurationError,
  ContentStoreError,
  InvalidContentReferenceError,
  contentReferenceFromDigest,
  parseContentReference,
  type ContentReference,
  type ContentStore,
  type ContentStoreErrorCode,
  type ContentStoreStatistics,
  type MaybePromise,
  type RetainOptions,
  type RetainedContent,
  type StoredContent,
} from "./storage/content-store.js";
export {
  OriginalRetrievalError,
  hasOriginal,
  retrieveOriginal,
  type OriginalRetrievalErrorCode,
  type RetrievedOriginal,
} from "./storage/retrieval.js";
export {
  CONTENT_TYPES,
  OptimizationInputError,
  readTokenEstimatorMetadata,
  type AppliedStrategy,
  type ContentType,
  type ExecutionStatistics,
  type OptimizationInput,
  type OptimizationOptions,
  type OptimizationResult,
  type OptimizationWarning,
  type RetentionRecord,
  type SkipReasonCode,
  type SkippedStrategy,
  type StrategyMetadata,
  type StrategyQuality,
  type StrategyTiming,
  type StrategyWarningCode,
  type TokenCountingScope,
  type TokenEstimateResult,
  type TokenEstimator,
  type TokenEstimatorMetadata,
  type TokenEstimatorWithMetadata,
} from "./types.js";
export { VERSION } from "./version.js";

export {
  ANTHROPIC_COUNT_TOKENS_ROUTE,
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_DISPLAY_NAME,
  ANTHROPIC_MESSAGES_ROUTE,
  ANTHROPIC_PROVIDER_ID,
  anthropicAdapter,
  createAnthropicAdapter,
} from "./providers/anthropic.js";
export {
  createAnthropicToolResultTransformer,
  MAX_RECORDED_TOOL_RESULT_OUTCOMES,
} from "./providers/anthropic-transform.js";
export {
  OPENAI_DEFAULT_BASE_URL,
  OPENAI_DISPLAY_NAME,
  OPENAI_PROVIDER_ID,
  OPENAI_RESPONSES_ROUTE,
  createOpenAiAdapter,
  openAiAdapter,
} from "./providers/openai.js";
export {
  createOpenAiFunctionOutputTransformer,
  MAX_RECORDED_FUNCTION_OUTPUT_OUTCOMES,
} from "./providers/openai-transform.js";
export {
  GEMINI_DEFAULT_BASE_URL,
  GEMINI_DISPLAY_NAME,
  GEMINI_GENERATE_CONTENT_ROUTE,
  GEMINI_PROVIDER_ID,
  GEMINI_STREAM_GENERATE_CONTENT_ROUTE,
  createGeminiAdapter,
  geminiAdapter,
  parseGeminiPath,
  type GeminiPathInfo,
} from "./providers/gemini.js";
export {
  createGeminiFunctionResponseTransformer,
  MAX_RECORDED_FUNCTION_RESPONSE_OUTCOMES,
} from "./providers/gemini-transform.js";
export {
  getHeader,
  hasHeader,
  normalizeHeaders,
  sanitizeDownstreamResponseHeaders,
  sanitizeUpstreamRequestHeaders,
  type HeaderMap,
  type HeaderValue,
  type OutgoingHeaders,
} from "./providers/headers.js";
export type {
  ProviderAdapter,
  ProviderErrorCategory,
  ProviderErrorParameters,
  ProviderErrorResponse,
  ProviderRequest,
  ProviderRequestMetadata,
  ProviderRequestValidation,
  ProviderRoute,
  ProviderRouteKind,
  ValidatedProviderRequest,
} from "./providers/provider.js";
export { ProxyConfigurationError, ProxyStartupError } from "./proxy/errors.js";
export {
  LocalProxy,
  PROXY_STATUS_PATH,
  createLocalProxy,
  type LocalProxyOptions,
  type ProxyMode,
} from "./proxy/local-proxy.js";
export {
  createProxyObservability,
  type ProxyObservability,
} from "./proxy/observability.js";
export {
  createObserveOnlyOptimizationMiddleware,
  defaultOptimizationMiddleware,
  type ObserveOnlyOptimizationOptions,
  type ProxyOptimizationContext,
  type ProxyOptimizationMiddleware,
  type ProxyOptimizationObservation,
} from "./proxy/optimization.js";
export {
  DEFAULT_MIN_TOOL_RESULT_INPUT_BYTES,
  DEFAULT_MIN_TOOL_RESULT_SAVINGS_BYTES,
  DEFAULT_MIN_TOOL_RESULT_SAVINGS_RATIO,
  RETRIEVAL_TOOL_NAME,
  SKIMROOM_NOTICE_MARKER,
  classifyToolResult,
  composeOptimizedContent,
  containsSkimroomMarker,
  evaluateToolResult,
  formatContextNotice,
  isToolResultStrategyName,
  resolveToolResultConfig,
  resolveTransformationMiddleware,
  resolveTransformationOptions,
  transformationStrategyLabel,
  type NoticeOptions,
  type ToolResultClassification,
  type ToolResultEvaluation,
} from "./proxy/transformation.js";
export {
  DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
  TOOL_RESULT_STRATEGY_NAMES,
  type ProviderRequestTransformer,
  type ProxyTransformationMiddleware,
  type ProxyTransformationOptions,
  type ResolvedToolResultConfig,
  type ResolvedTransformation,
  type ToolResultStrategyName,
  type ToolResultTransformationOptions,
  type TransformationOutcome,
  type TransformationRequest,
} from "./proxy/transformation-types.js";
export type {
  FunctionOutputOutcomeRecord,
  IneligibleFunctionOutputCounts,
  IneligibleToolResultCounts,
  ProxyAddress,
  ProxyErrorCategory,
  ProxyObservabilityOptions,
  ProxyOptimizationMode,
  ProxyOptimizationStatus,
  ProxyRequestRecord,
  ProxyRequestStatus,
  ProxyStatus,
  ProxyTransformationRecord,
  ToolResultOutcomeRecord,
  ToolResultSkipReason,
  ToolResultTransformationStrategy,
} from "./proxy/types.js";
