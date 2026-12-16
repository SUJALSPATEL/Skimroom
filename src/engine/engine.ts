import { byteLength, characterLength, reductionRatio } from "./statistics.js";
import type { OptimizationStrategy, StrategyOutcome } from "../strategies/strategy.js";
import {
  CONTENT_TYPES,
  OptimizationInputError,
  type AppliedStrategy,
  type ContentType,
  type ExecutionStatistics,
  type OptimizationInput,
  type OptimizationOptions,
  type OptimizationResult,
  type OptimizationWarning,
  type SkippedStrategy,
  type SkipReasonCode,
  type StrategyTiming,
  type TokenEstimateResult,
} from "../types.js";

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
}

function executeStrategy(
  strategy: OptimizationStrategy,
  content: string,
  contentType: ContentType,
): StrategyExecution {
  const start = performance.now();
  try {
    const outcome: unknown = strategy.apply(content, { contentType });
    return { outcome, durationMs: performance.now() - start };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      outcome: {
        status: "unchanged",
        reason: "strategy-error",
        message: `Strategy threw: ${message}`,
      },
      durationMs: performance.now() - start,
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

function computeTokenEstimate(
  options: OptimizationOptions,
  original: string,
  optimized: string,
  warnings: OptimizationWarning[],
): TokenEstimateResult | undefined {
  const estimator = options.tokenEstimator;
  if (estimator === undefined) {
    return undefined;
  }

  let originalTokens: number;
  let optimizedTokens: number;
  try {
    originalTokens = estimator.estimate(original);
    optimizedTokens = estimator.estimate(optimized);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push({
      code: "token-estimator-error",
      message: `Token estimator "${estimator.name}" threw: ${message}`,
    });
    return undefined;
  }

  if (!Number.isFinite(originalTokens) || !Number.isFinite(optimizedTokens)) {
    warnings.push({
      code: "token-estimator-error",
      message: `Token estimator "${estimator.name}" returned a non-finite value`,
    });
    return undefined;
  }

  return {
    estimator: estimator.name,
    originalTokens,
    optimizedTokens,
    tokensSaved: originalTokens - optimizedTokens,
  };
}

/**
 * Create an optimization engine bound to a fixed, ordered set of strategies.
 *
 * Strategies run in order, and each sees the output of the previous one, so
 * cheap deterministic transforms are registered first. The engine owns input
 * validation, outcome validation, measurement, and error containment;
 * strategies own only content transforms.
 */
export function createOptimizer(
  strategies: readonly OptimizationStrategy[],
): (input: OptimizationInput, options?: OptimizationOptions) => OptimizationResult {
  const registered = [...strategies];
  const byName = new Map<string, OptimizationStrategy>();
  for (const strategy of registered) {
    if (byName.has(strategy.metadata.name)) {
      throw new Error(`Duplicate strategy name: ${strategy.metadata.name}`);
    }
    byName.set(strategy.metadata.name, strategy);
  }

  return (input, options = {}) => {
    const started = performance.now();
    validateInput(input);

    const filter = options.strategies;
    if (filter !== undefined && filter.length === 0) {
      throw new OptimizationInputError(
        "no-strategies",
        "Optimization options.strategies must not be empty when provided",
      );
    }

    const warnings: OptimizationWarning[] = [];
    const appliedStrategies: AppliedStrategy[] = [];
    const skippedStrategies: SkippedStrategy[] = [];
    const strategyTimings: StrategyTiming[] = [];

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

      const { outcome: raw, durationMs } = executeStrategy(
        strategy,
        content,
        input.contentType,
      );
      strategyTimings.push({ name: metadata.name, durationMs });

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

    const tokenEstimate = computeTokenEstimate(options, input.content, content, warnings);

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
    };
  };
}
