import type { ContentReference, RetainOptions } from "../storage/content-store.js";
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
  /**
   * Whether `retain` can be used. False when the engine has no store
   * configured. Strategies that declare `requiresStorage: true` are never
   * invoked in that case, so they can assume this is true.
   */
  readonly canRetain: boolean;
  /**
   * Store content so it remains retrievable, and return an opaque reference.
   *
   * Use this before discarding information: the stored content is what makes
   * the optimization reversible. Retained content is deduplicated and is
   * exposed in `OptimizationResult.retainedOriginals`.
   *
   * @throws StorageUnavailableError when no store is configured.
   * @throws ContentStoreError when the store rejects or fails the write.
   */
  retain(content: string, options?: RetainOptions): Promise<ContentReference>;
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
 * A strategy transforms one string into another, or declares that no change is
 * warranted. It does not measure bytes, estimate tokens, or know about any
 * interface. The engine validates, measures, and error-contains its output.
 *
 * A strategy that discards information must either be reversible (encode the
 * original in the output) or declare `requiresStorage: true` and call
 * `context.retain` before returning. The engine enforces the declaration by
 * only invoking such strategies when a store is configured.
 *
 * `apply` may return a value or a promise. The engine awaits every call, so a
 * strategy can perform asynchronous storage work without changing call sites.
 */
export interface OptimizationStrategy {
  readonly metadata: StrategyMetadata;
  /** Apply the strategy, or explain why it does not apply. */
  apply(
    content: string,
    context: StrategyContext,
  ): StrategyOutcome | Promise<StrategyOutcome>;
}

/** Convenience constructor that preserves literal types and provides defaults. */
export function defineStrategy(metadata: {
  name: string;
  version: string;
  description: string;
  supportedContentTypes: readonly ContentType[];
  lossless: boolean;
  reversible: boolean;
  requiresStorage?: boolean;
  qualities?: readonly StrategyQuality[];
}): StrategyMetadata {
  return {
    ...metadata,
    requiresStorage: metadata.requiresStorage ?? false,
    qualities: metadata.qualities ?? [],
  };
}

/** Raised when a strategy asks to retain content but no store is configured. */
export class StorageUnavailableError extends Error {
  override readonly name = "StorageUnavailableError";

  constructor() {
    super(
      "Retention requires a content store. Configure one on the optimizer or pass options.storage.",
    );
  }
}

/**
 * Raised when retaining content fails.
 *
 * The engine wraps store failures in this error so a strategy that aborts
 * because its retention failed is reported as a retention problem, not as an
 * opaque strategy crash.
 */
export class RetentionError extends Error {
  override readonly name = "RetentionError";
  override readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message);
    this.cause = cause;
  }
}
