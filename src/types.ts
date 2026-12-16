/**
 * Public contracts for the Skimroom optimization engine.
 *
 * These types are intentionally independent of any interface (CLI, HTTP,
 * MCP, dashboard). Every surface consumes the same engine through them.
 */

import type { ContentReference, ContentStore } from "./storage/content-store.js";

/**
 * Content types the engine understands.
 *
 * Content type is always declared by the caller; the engine never sniffs
 * content. A value is added here only when a strategy actually supports it.
 */
export const CONTENT_TYPES = ["json", "log"] as const;

export type ContentType = (typeof CONTENT_TYPES)[number];

/**
 * Content submitted for optimization.
 *
 * Throws `OptimizationInputError` at runtime if `content` is not a string or
 * `contentType` is not a supported value.
 */
export interface OptimizationInput {
  /** The content to optimize. */
  readonly content: string;
  /** Declared content type. */
  readonly contentType: ContentType;
  /** Optional caller-supplied identifier, echoed into the result. */
  readonly id?: string;
}

/** Options controlling a single optimization call. */
export interface OptimizationOptions {
  /**
   * Restrict execution to these strategy names. When omitted, every strategy
   * eligible for the content type runs. Unknown names are reported as skipped.
   */
  readonly strategies?: readonly string[];
  /**
   * Optional token estimator. When supplied, the engine reports token counts
   * for the original and optimized content.
   */
  readonly tokenEstimator?: TokenEstimator;
  /**
   * Store used to retain original content for strategies that discard
   * information. Overrides the store the optimizer was created with.
   */
  readonly storage?: ContentStore;
  /**
   * Retain the exact input content even when no strategy requires it, so the
   * caller can always retrieve what was submitted. The reference is reported
   * in `retainedOriginals`. Requires a configured store.
   */
  readonly retainOriginal?: boolean;
}

/**
 * Token estimation is provider-dependent and therefore pluggable.
 *
 * The engine ships no default implementation: byte reduction is not token
 * reduction, and a estimator must be chosen with evidence about coverage,
 * accuracy, licensing, and maintenance.
 */
export interface TokenEstimator {
  /** Short identifier for the estimator, recorded in results. */
  readonly name: string;
  /** Estimate the number of tokens for `content`. */
  estimate(content: string): number;
}

/** Token counts for a single optimization call. */
export interface TokenEstimateResult {
  /** Name of the estimator that produced these values. */
  readonly estimator: string;
  readonly originalTokens: number;
  readonly optimizedTokens: number;
  readonly tokensSaved: number;
}

/**
 * Machine-readable properties a strategy guarantees about its output.
 *
 * Callers can reason about safety without knowing strategy internals.
 */
export type StrategyQuality =
  | "preserves-json-semantics"
  | "whitespace-only-change"
  | "byte-reversible"
  | "recoverable-via-reference";

/** Static description of an optimization strategy. */
export interface StrategyMetadata {
  /** Stable identifier used in options and results. */
  readonly name: string;
  /** Semantic version of the strategy's behavior. */
  readonly version: string;
  /** One-line human-readable description. */
  readonly description: string;
  /** Content types this strategy can handle. */
  readonly supportedContentTypes: readonly ContentType[];
  /**
   * True when the transform does not change the meaning of the content in its
   * declared format. Not a byte-for-byte guarantee.
   */
  readonly lossless: boolean;
  /** True when the original bytes can be reconstructed from the output. */
  readonly reversible: boolean;
  /** Specific guarantees, complementary to `lossless`/`reversible`. */
  readonly qualities: readonly StrategyQuality[];
  /**
   * True when the strategy must retain original content to stay safe. The
   * engine skips such a strategy, with a `storage-unavailable` reason, when no
   * store is configured rather than letting it discard information.
   */
  readonly requiresStorage?: boolean;
}

/**
 * Why a strategy did not change content.
 *
 * The engine produces `strategy-filtered`, `content-type-unsupported`,
 * `invalid-content`, `no-change`, and `strategy-error`; strategies produce
 * `invalid-content` or `no-optimization-benefit` for the content they inspect.
 */
export type SkipReasonCode =
  | "content-type-unsupported"
  | "invalid-content"
  | "no-optimization-benefit"
  | "no-change"
  | "strategy-filtered"
  | "storage-unavailable"
  | "strategy-error";

/** Record of a strategy that ran but did not change the content. */
export interface SkippedStrategy {
  readonly name: string;
  readonly reason: SkipReasonCode;
  readonly message: string;
}

/** Metadata recorded for a strategy that changed the content. */
export interface AppliedStrategy {
  readonly name: string;
  readonly version: string;
  /** Strategy-authored notes about what it did. */
  readonly notes: readonly string[];
}

/** A structured, non-fatal problem encountered during optimization. */
export interface OptimizationWarning {
  /** Stable code suitable for programmatic handling. */
  readonly code: StrategyWarningCode;
  readonly message: string;
  /** Strategy that produced the warning, when applicable. */
  readonly strategy?: string;
}

/**
 * Warning codes. Extend this union when new warning sources are introduced.
 */
export type StrategyWarningCode =
  | "strategy-error"
  | "invalid-output"
  | "unknown-strategy"
  | "token-estimator-error"
  | "storage-unavailable"
  | "retention-error";

/** Per-strategy timing within a single call. */
export interface StrategyTiming {
  readonly name: string;
  readonly durationMs: number;
}

/**
 * A reference to content retained in the configured store.
 *
 * Retention makes an otherwise lossy step reversible: the removed information
 * can be retrieved later through `reference`.
 */
export interface RetentionRecord {
  /** Opaque reference to pass to `retrieveOriginal`. */
  readonly reference: ContentReference;
  /** UTF-8 byte length of the retained content. */
  readonly bytes: number;
  /**
   * What was retained. `original` is the exact input content; `stage` is the
   * input to a specific strategy, before that strategy transformed it.
   */
  readonly scope: "original" | "stage";
  /** Strategy that required this retention, when `scope` is `stage`. */
  readonly strategy?: string;
}

/**
 * Measurements for a single optimization call.
 *
 * Byte counts are UTF-8 byte lengths. They are computed by the engine from the
 * actual strings, not taken from a strategy, so they cannot drift.
 */
export interface ExecutionStatistics {
  readonly originalBytes: number;
  readonly optimizedBytes: number;
  readonly originalCharacters: number;
  readonly optimizedCharacters: number;
  readonly bytesSaved: number;
  /** Fraction saved in [0, 1]; 0 when nothing was saved. */
  readonly byteReductionRatio: number;
  /** Wall-clock duration of the whole call. */
  readonly durationMs: number;
  readonly strategyTimings: readonly StrategyTiming[];
}

/** Result of a completed optimization call. */
export interface OptimizationResult {
  /** Echo of `OptimizationInput.id`. */
  readonly id?: string;
  /** Echo of `OptimizationInput.contentType`. */
  readonly contentType: ContentType;
  /** The content to send onward. Equals the input when nothing applied. */
  readonly optimizedContent: string;
  /** Whether `optimizedContent` differs from the input. */
  readonly changed: boolean;
  readonly statistics: ExecutionStatistics;
  readonly appliedStrategies: readonly AppliedStrategy[];
  readonly skippedStrategies: readonly SkippedStrategy[];
  readonly warnings: readonly OptimizationWarning[];
  /** Present only when `OptimizationOptions.tokenEstimator` was supplied. */
  readonly tokenEstimate?: TokenEstimateResult;
  /**
   * Whether the exact original input is retrievable from the configured store
   * after this call. True when `options.retainOriginal` was set, or when a
   * strategy retained the original stage to stay safe.
   */
  readonly originalRetained: boolean;
  /** Reference for the exact original input, when it was retained. */
  readonly originalReference?: ContentReference;
  /** Every content retention performed during this call, in order. */
  readonly retainedOriginals: readonly RetentionRecord[];
}

/**
 * Raised when the caller misuses the engine: malformed input, unsupported
 * content type, or an empty strategy selection. Strategy failures never throw;
 * they surface as warnings and skipped-strategy records.
 */
export class OptimizationInputError extends Error {
  override readonly name = "OptimizationInputError";

  /** Stable code identifying the specific misuse. */
  readonly code: "invalid-content" | "unsupported-content-type" | "no-strategies";

  constructor(code: OptimizationInputError["code"], message: string) {
    super(message);
    this.code = code;
  }
}
