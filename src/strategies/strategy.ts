import type {
  ContentType,
  SkipReasonCode,
  StrategyMetadata,
  StrategyQuality,
} from "../types.js";
/** Context handed to a strategy for one call. */
export interface StrategyContext {
  /** Declared content type of the input. */
  readonly contentType: ContentType;
}

/** A strategy concluded the content should not change. */
export interface StrategyUnchanged {
  readonly status: "unchanged";
  readonly reason: SkipReasonCode;
  /** Human-readable explanation, surfaced in `skippedStrategies`. */
  readonly message: string;
}

/** A strategy produced replacement content. */
export interface StrategyOptimized {
  readonly status: "optimized";
  readonly content: string;
  /** Notes describing what changed, surfaced in `appliedStrategies`. */
  readonly notes: readonly string[];
}

export type StrategyOutcome = StrategyUnchanged | StrategyOptimized;

/**
 * An optimization strategy.
 *
 * Strategies are pure with respect to their input string: they return a new
 * string or declare that no change is warranted. They do not measure bytes,
 * estimate tokens, log, or know about any interface. The engine validates and
 * measures their output.
 *
 * A strategy that throws is treated as a non-fatal error by the engine; it
 * should prefer returning `unchanged` with an explanatory reason when the
 * content is simply not eligible.
 */
export interface OptimizationStrategy {
  readonly metadata: StrategyMetadata;
  /** Apply the strategy, or explain why it does not apply. */
  apply(content: string, context: StrategyContext): StrategyOutcome;
}

/** Convenience constructor that preserves literal types and provides defaults. */
export function defineStrategy(metadata: {
  name: string;
  version: string;
  description: string;
  supportedContentTypes: readonly ContentType[];
  lossless: boolean;
  reversible: boolean;
  qualities?: readonly StrategyQuality[];
}): StrategyMetadata {
  return {
    ...metadata,
    qualities: metadata.qualities ?? [],
  };
}
