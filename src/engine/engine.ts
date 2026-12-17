import { byteLength, characterLength, reductionRatio } from "./statistics.js";
import {
  RetentionError,
  StorageUnavailableError,
  type OptimizationStrategy,
  type StrategyContext,
  type StrategyOutcome,
} from "../strategies/strategy.js";
import {
  ContentStoreError,
  type ContentReference,
  type ContentStore,
  type RetainOptions,
} from "../storage/content-store.js";
import {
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
  type SkippedStrategy,
  type SkipReasonCode,
  type StrategyTiming,
  type TokenEstimateResult,
  type TokenEstimator,
  type TokenEstimatorMetadata,
} from "../types.js";

/** Static configuration for an optimizer. */
export interface OptimizerConfig {
  /**
   * Default store for retaining original content. A call can override it with
   * `OptimizationOptions.storage`. Without a store, strategies that require
   * retention are skipped rather than allowed to discard information.
   */
  readonly storage?: ContentStore;
  /**
   * Default token estimator. A call can override it with
   * `OptimizationOptions.tokenEstimator`. Estimators are reused across calls;
   * construct a model-aware estimator once rather than per request.
   */
  readonly tokenEstimator?: TokenEstimator;
}

function isContentType(value: unknown): value is ContentType {
  return (
    typeof value === "string" && (CONTENT_TYPES as readonly string[]).includes(value)
  );
}

function validateInput(input: unknown): asserts input is OptimizationInput {
  if (typeof input !== "object" || input === null) {
    throw new OptimizationInputError(
      "invalid-content",
      "Optimization input must be an object",
    );
  }
  const candidate = input as Partial<OptimizationInput>;
  if (typeof candidate.content !== "string" || candidate.content.length === 0) {
    throw new OptimizationInputError(
      "invalid-content",
      "Optimization input content must be a non-empty string",
    );
  }
  if (!isContentType(candidate.contentType)) {
    throw new OptimizationInputError(
      "unsupported-content-type",
      `Unsupported content type: ${String(candidate.contentType)}`,
    );
  }
}

interface StrategyExecution {
  readonly outcome: unknown;
  readonly durationMs: number;
  /**
   * Whether the strategy threw or rejected. Tracked separately from `error`
   * because a strategy may throw `undefined`, which still counts as failure.
   */
  readonly failed: boolean;
  /** Error thrown by the strategy for classification; may itself be `undefined`. */
  readonly error?: unknown;
}

async function executeStrategy(
  strategy: OptimizationStrategy,
  content: string,
  context: StrategyContext,
): Promise<StrategyExecution> {
  const start = performance.now();
  try {
    const outcome: unknown = await strategy.apply(content, context);
    return { outcome, durationMs: performance.now() - start, failed: false };
  } catch (error) {
    return {
      outcome: undefined,
      durationMs: performance.now() - start,
      failed: true,
      error,
    };
  }
}

/**
 * Validates an untrusted strategy outcome.
 *
 * Strategy errors must never break the caller's pipeline, but they also must
 * never be trusted. Anything that is not a well-formed outcome is rejected
 * here and surfaced as a warning.
 */
function validateOutcome(
  name: string,
  outcome: unknown,
): { ok: true; value: StrategyOutcome } | { ok: false; message: string } {
  if (typeof outcome !== "object" || outcome === null) {
    return { ok: false, message: "Strategy returned a non-object outcome" };
  }
  const record = outcome as Record<string, unknown>;

  if (record["status"] === "optimized") {
    if (typeof record["content"] !== "string") {
      return {
        ok: false,
        message: "Strategy returned optimized content that is not a string",
      };
    }
    const notes = record["notes"];
    if (
      !Array.isArray(notes) ||
      !notes.every((note): note is string => typeof note === "string")
    ) {
      return { ok: false, message: "Strategy returned malformed notes" };
    }
    return {
      ok: true,
      value: { status: "optimized", content: record["content"], notes },
    };
  }

  if (record["status"] === "unchanged") {
    if (typeof record["reason"] !== "string" || typeof record["message"] !== "string") {
      return { ok: false, message: "Strategy returned a malformed unchanged outcome" };
    }
    return {
      ok: true,
      value: {
        status: "unchanged",
        reason: record["reason"] as SkipReasonCode,
        message: record["message"],
      },
    };
  }

  return {
    ok: false,
    message: `Strategy returned an unknown status: ${String(record["status"])}`,
  };
}

/** Token counts must be finite, non-negative, safe integers. */
function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function recordTokenEstimatorFailure(
  estimator: TokenEstimator,
  message: string,
  warnings: OptimizationWarning[],
): void {
  warnings.push({
    code: "token-estimator-error",
    message: `Token estimator "${estimator.name}" ${message}`,
  });
}

/**
 * Formats an untrusted value for a warning message. Coercion itself can throw
 * (for example on objects with a hostile `toString`), so it is contained.
 */
function formatUntrustedValue(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "<unprintable value>";
  }
}

/**
 * Copies validated estimator metadata into a plain snapshot so later property
 * reads cannot throw. Any failure while reading, validating, or copying the
 * optional metadata omits it without failing the estimate.
 */
function copyEstimatorMetadata(
  estimator: TokenEstimator,
): TokenEstimatorMetadata | undefined {
  try {
    const metadata = readTokenEstimatorMetadata(estimator);
    if (metadata === undefined) {
      return undefined;
    }
    return {
      tokenizer: metadata.tokenizer,
      tokenizerVersion: metadata.tokenizerVersion,
      scope: metadata.scope,
      ...(metadata.encoding === undefined ? {} : { encoding: metadata.encoding }),
      ...(metadata.model === undefined ? {} : { model: metadata.model }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Computes token measurements when an estimator is configured.
 *
 * Estimator failures are contained: the call itself still succeeds, the
 * estimate is omitted, and a `token-estimator-error` warning explains why.
 * Savings are signed — a negative delta means optimization added tokens — and
 * are never clamped.
 */
function computeTokenEstimate(
  estimator: TokenEstimator | undefined,
  original: string,
  optimized: string,
  warnings: OptimizationWarning[],
): TokenEstimateResult | undefined {
  if (estimator === undefined) {
    return undefined;
  }

  let originalTokens: unknown;
  let optimizedTokens: unknown;
  try {
    originalTokens = estimator.estimate(original);
    optimizedTokens = estimator.estimate(optimized);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordTokenEstimatorFailure(estimator, `threw: ${message}`, warnings);
    return undefined;
  }

  if (!isValidTokenCount(originalTokens)) {
    recordTokenEstimatorFailure(
      estimator,
      `returned an invalid original token count (${formatUntrustedValue(originalTokens)}); expected a finite, non-negative integer`,
      warnings,
    );
    return undefined;
  }
  if (!isValidTokenCount(optimizedTokens)) {
    recordTokenEstimatorFailure(
      estimator,
      `returned an invalid optimized token count (${formatUntrustedValue(optimizedTokens)}); expected a finite, non-negative integer`,
      warnings,
    );
    return undefined;
  }

  const metadata = copyEstimatorMetadata(estimator);
  const tokensSaved = originalTokens - optimizedTokens;
  const tokenReductionRatio =
    originalTokens === 0 ? 0 : (originalTokens - optimizedTokens) / originalTokens;

  return {
    estimator: estimator.name,
    ...(metadata?.model === undefined ? {} : { model: metadata.model }),
    ...(metadata?.encoding === undefined ? {} : { encoding: metadata.encoding }),
    ...(metadata === undefined
      ? {}
      : { tokenizer: metadata.tokenizer, tokenizerVersion: metadata.tokenizerVersion }),
    ...(metadata === undefined ? {} : { scope: metadata.scope }),
    originalTokens,
    optimizedTokens,
    tokensSaved,
    tokenReductionRatio,
  };
}

/** Describes the failure to retain content as a stable warning code. */
function classifyFailure(error: unknown): {
  code: OptimizationWarning["code"];
  message: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof StorageUnavailableError) {
    return { code: "storage-unavailable", message };
  }
  if (error instanceof RetentionError) {
    return { code: "retention-error", message };
  }
  if (error instanceof ContentStoreError) {
    return { code: "retention-error", message };
  }
  return { code: "strategy-error", message: `Strategy threw: ${message}` };
}

/**
 * Create an optimization engine bound to a fixed, ordered set of strategies.
 *
 * Strategies run in order, and each sees the output of the previous one, so
 * cheap deterministic transforms are registered first. The engine owns input
 * validation, outcome validation, measurement, retention bookkeeping, and
 * error containment; strategies own only content transforms.
 *
 * @param strategies Ordered strategies. Names must be unique.
 * @param config Default storage for reversible strategies.
 */
export function createOptimizer(
  strategies: readonly OptimizationStrategy[],
  config: OptimizerConfig = {},
): (
  input: OptimizationInput,
  options?: OptimizationOptions,
) => Promise<OptimizationResult> {
  const registered = [...strategies];
  const configuredStore = config.storage;
  const configuredEstimator = config.tokenEstimator;
  const byName = new Map<string, OptimizationStrategy>();
  for (const strategy of registered) {
    if (byName.has(strategy.metadata.name)) {
      throw new Error(`Duplicate strategy name: ${strategy.metadata.name}`);
    }
    byName.set(strategy.metadata.name, strategy);
  }

  return async (input, options = {}) => {
    const started = performance.now();
    validateInput(input);

    const filter = options.strategies;
    if (filter !== undefined && filter.length === 0) {
      throw new OptimizationInputError(
        "no-strategies",
        "Optimization options.strategies must not be empty when provided",
      );
    }

    const store = options.storage ?? configuredStore;
    const warnings: OptimizationWarning[] = [];
    const appliedStrategies: AppliedStrategy[] = [];
    const skippedStrategies: SkippedStrategy[] = [];
    const strategyTimings: StrategyTiming[] = [];
    const retainedOriginals: RetentionRecord[] = [];
    let originalReference: ContentReference | undefined;

    const retain = async (
      content: string,
      scope: "original" | "stage",
      strategy?: string,
      retainOptions?: RetainOptions,
    ): Promise<ContentReference> => {
      if (store === undefined) {
        throw new StorageUnavailableError();
      }
      let retained: Awaited<ReturnType<ContentStore["put"]>>;
      try {
        retained = await store.put(content, retainOptions);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new RetentionError(`Content store rejected the write: ${message}`, error);
      }
      const record: RetentionRecord = {
        reference: retained.reference,
        bytes: retained.bytes,
        scope,
        ...(strategy === undefined ? {} : { strategy }),
      };
      retainedOriginals.push(record);
      // Content-addressed: any retention of the exact input makes the original
      // retrievable under the same reference.
      if (content === input.content && originalReference === undefined) {
        originalReference = retained.reference;
      }
      return retained.reference;
    };

    if (options.retainOriginal === true) {
      if (store === undefined) {
        warnings.push({
          code: "storage-unavailable",
          message: "options.retainOriginal requires a configured content store",
        });
      } else {
        try {
          await retain(input.content, "original");
        } catch (error) {
          // Fail open: the caller still gets a usable result, and
          // `originalRetained: false` plus this warning say the original is
          // not retrievable.
          const failure = classifyFailure(error);
          warnings.push({
            code: failure.code,
            message: `Could not retain the original content: ${failure.message}`,
          });
        }
      }
    }

    if (filter !== undefined) {
      for (const name of filter) {
        if (!byName.has(name)) {
          warnings.push({
            code: "unknown-strategy",
            message: `No strategy named "${name}" is registered`,
            strategy: name,
          });
        }
      }
    }

    let content = input.content;

    for (const strategy of registered) {
      const { metadata } = strategy;

      if (filter !== undefined && !filter.includes(metadata.name)) {
        skippedStrategies.push({
          name: metadata.name,
          reason: "strategy-filtered",
          message: "Strategy excluded by options.strategies",
        });
        continue;
      }

      if (!metadata.supportedContentTypes.includes(input.contentType)) {
        skippedStrategies.push({
          name: metadata.name,
          reason: "content-type-unsupported",
          message: `Strategy does not support content type "${input.contentType}"`,
        });
        continue;
      }

      if (metadata.requiresStorage === true && store === undefined) {
        skippedStrategies.push({
          name: metadata.name,
          reason: "storage-unavailable",
          message: "Strategy requires a content store to preserve original content",
        });
        warnings.push({
          code: "storage-unavailable",
          message: `Strategy "${metadata.name}" was skipped: no content store is configured`,
          strategy: metadata.name,
        });
        continue;
      }

      const context: StrategyContext = {
        contentType: input.contentType,
        canRetain: store !== undefined,
        retain: (retainedContent, retainOptions) =>
          retain(retainedContent, "stage", metadata.name, retainOptions),
      };

      const {
        outcome: raw,
        durationMs,
        failed,
        error,
      } = await executeStrategy(strategy, content, context);
      strategyTimings.push({ name: metadata.name, durationMs });

      if (failed) {
        const failure = classifyFailure(error);
        warnings.push({
          code: failure.code,
          message: failure.message,
          strategy: metadata.name,
        });
        skippedStrategies.push({
          name: metadata.name,
          reason:
            failure.code === "storage-unavailable"
              ? "storage-unavailable"
              : "strategy-error",
          message: failure.message,
        });
        continue;
      }

      const validation = validateOutcome(metadata.name, raw);
      if (!validation.ok) {
        warnings.push({
          code: "invalid-output",
          message: validation.message,
          strategy: metadata.name,
        });
        skippedStrategies.push({
          name: metadata.name,
          reason: "strategy-error",
          message: validation.message,
        });
        continue;
      }

      const outcome = validation.value;

      if (outcome.status === "unchanged") {
        if (outcome.reason === "strategy-error") {
          warnings.push({
            code: "strategy-error",
            message: outcome.message,
            strategy: metadata.name,
          });
        }
        skippedStrategies.push({
          name: metadata.name,
          reason: outcome.reason,
          message: outcome.message,
        });
        continue;
      }

      if (outcome.content === content) {
        skippedStrategies.push({
          name: metadata.name,
          reason: "no-change",
          message: "Strategy returned identical content",
        });
        continue;
      }

      content = outcome.content;
      appliedStrategies.push({
        name: metadata.name,
        version: metadata.version,
        notes: outcome.notes,
      });
    }

    const originalBytes = byteLength(input.content);
    const optimizedBytes = byteLength(content);

    // Availability, not write history: later retentions (or TTLs) may have
    // evicted the original, so ask the store after the final retention.
    let originalRetained = false;
    if (originalReference !== undefined && store !== undefined) {
      try {
        originalRetained = await store.has(originalReference);
      } catch {
        originalRetained = false;
      }
    }

    const statistics: ExecutionStatistics = {
      originalBytes,
      optimizedBytes,
      originalCharacters: characterLength(input.content),
      optimizedCharacters: characterLength(content),
      bytesSaved: Math.max(0, originalBytes - optimizedBytes),
      byteReductionRatio: reductionRatio(originalBytes, optimizedBytes),
      durationMs: performance.now() - started,
      strategyTimings,
    };

    const tokenEstimate = computeTokenEstimate(
      options.tokenEstimator ?? configuredEstimator,
      input.content,
      content,
      warnings,
    );

    return {
      ...(input.id === undefined ? {} : { id: input.id }),
      contentType: input.contentType,
      optimizedContent: content,
      changed: content !== input.content,
      statistics,
      appliedStrategies,
      skippedStrategies,
      warnings,
      ...(tokenEstimate === undefined ? {} : { tokenEstimate }),
      originalRetained,
      ...(originalReference === undefined ? {} : { originalReference }),
      retainedOriginals,
    };
  };
}
