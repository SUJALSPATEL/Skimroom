/**
 * Public package exports.
 *
 * The library API is the canonical surface. Interfaces (CLI now; SDK, proxy,
 * MCP and dashboard later) are thin consumers of these exports.
 */
import { createOptimizer } from "./engine/engine.js";
import { jsonCompactionStrategy } from "./strategies/json-compaction.js";
import type {
  OptimizationInput,
  OptimizationOptions,
  OptimizationResult,
} from "./types.js";

/** All first-party strategies, in execution order. */
export const builtinStrategies = [jsonCompactionStrategy] as const;

const defaultOptimizer = createOptimizer(builtinStrategies);

/**
 * Optimizes content with the built-in strategies.
 *
 * The engine is synchronous at this milestone: every implemented strategy is
 * deterministic and CPU-bound with no I/O. Calling with `await` is valid and
 * keeps the call site stable if a future strategy becomes asynchronous.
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
): OptimizationResult {
  return defaultOptimizer(input, options);
}

export { createOptimizer } from "./engine/engine.js";
export { defineStrategy } from "./strategies/strategy.js";
export type {
  OptimizationStrategy,
  StrategyContext,
  StrategyOutcome,
  StrategyOptimized,
  StrategyUnchanged,
} from "./strategies/strategy.js";
export { jsonCompactionStrategy } from "./strategies/json-compaction.js";
export {
  CONTENT_TYPES,
  OptimizationInputError,
  type AppliedStrategy,
  type ContentType,
  type ExecutionStatistics,
  type OptimizationInput,
  type OptimizationOptions,
  type OptimizationResult,
  type OptimizationWarning,
  type SkipReasonCode,
  type SkippedStrategy,
  type StrategyMetadata,
  type StrategyQuality,
  type StrategyTiming,
  type StrategyWarningCode,
  type TokenEstimateResult,
  type TokenEstimator,
} from "./types.js";
export { VERSION } from "./version.js";
