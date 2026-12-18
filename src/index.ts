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
export type {
  ProxyAddress,
  ProxyErrorCategory,
  ProxyObservabilityOptions,
  ProxyOptimizationMode,
  ProxyRequestRecord,
  ProxyRequestStatus,
  ProxyStatus,
} from "./proxy/types.js";
