/**
 * Repeatable optimization benchmark harness.
 *
 * Runs each {@link BenchmarkFixture} through the real optimizer with a real
 * token estimator and content store, validates the strategy guarantee the
 * fixture declares, and measures bytes, tokens, latency, and retrieval cost.
 *
 * Correctness is not advisory: any failed check throws
 * {@link BenchmarkCorrectnessError} so the benchmark exits non-zero instead of
 * printing performance numbers for an invalid result.
 */
import { createOptimizer } from "../src/engine/engine.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { logCompactionStrategy } from "../src/strategies/log-compaction.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { retrieveOriginal } from "../src/storage/retrieval.js";
import type { TokenEstimatorWithMetadata } from "../src/types.js";
import type { BenchmarkFixture } from "./fixtures.js";

/** Raised when a benchmark result violates a declared guarantee. */
export class BenchmarkCorrectnessError extends Error {
  override readonly name = "BenchmarkCorrectnessError";

  constructor(
    readonly fixture: string,
    message: string,
  ) {
    super(`Correctness check failed for ${fixture}: ${message}`);
  }
}

export interface BenchmarkCaseResult {
  readonly fixture: BenchmarkFixture;
  readonly changed: boolean;
  readonly appliedStrategies: readonly string[];
  readonly skippedReasons: readonly string[];
  readonly originalBytes: number;
  readonly optimizedBytes: number;
  readonly bytesSaved: number;
  readonly byteReductionRatio: number;
  readonly originalTokens: number;
  readonly optimizedTokens: number;
  readonly tokensSaved: number;
  readonly tokenReductionRatio: number;
  readonly originalRetained: boolean;
  readonly originalReference?: string;
  /** Median wall-clock optimization time over the timed repetitions. */
  readonly optimizationMs: number;
  /** Median retrieval time for a retained original, when one was retained. */
  readonly retrievalMs?: number;
  /** Whether retrieval returned the exact original bytes. */
  readonly retrievalVerified: boolean;
  readonly correctness: "pass";
  readonly warnings: readonly string[];
}

export interface BenchmarkOptions {
  readonly estimator: TokenEstimatorWithMetadata;
  /** Number of timed optimization passes per fixture. Defaults to 5. */
  readonly repetitions?: number;
  /** Number of timed retrieval passes per fixture. Defaults to 5. */
  readonly retrievalRepetitions?: number;
}

const JSON_STRATEGIES = [jsonCompactionStrategy];
const LOG_STRATEGIES = [logCompactionStrategy];

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  if (upper === undefined) {
    return 0;
  }
  const lower = sorted[middle - 1];
  return sorted.length % 2 === 1 || lower === undefined ? upper : (lower + upper) / 2;
}

function fail(fixture: BenchmarkFixture, message: string): never {
  throw new BenchmarkCorrectnessError(fixture.name, message);
}

function assertJsonSemantics(fixture: BenchmarkFixture, optimized: string): void {
  let originalValue: unknown;
  let optimizedValue: unknown;
  try {
    originalValue = JSON.parse(fixture.content);
  } catch (error) {
    fail(fixture, `fixture is not valid JSON: ${String(error)}`);
  }
  try {
    optimizedValue = JSON.parse(optimized);
  } catch (error) {
    fail(fixture, `optimized content is not valid JSON: ${String(error)}`);
  }
  if (JSON.stringify(originalValue) !== JSON.stringify(optimizedValue)) {
    fail(fixture, "parsed JSON value changed");
  }
}

function assertUnchangedContract(
  fixture: BenchmarkFixture,
  result: {
    changed: boolean;
    optimizedContent: string;
    originalRetained: boolean;
    originalReference?: string;
    retainedOriginals: readonly unknown[];
    skippedStrategies: readonly { name: string; reason: string }[];
    statistics: { bytesSaved: number; byteReductionRatio: number };
  },
): void {
  if (result.changed || result.optimizedContent !== fixture.content) {
    fail(fixture, "expected unchanged content but output differs from the input");
  }
  if (result.originalRetained || result.originalReference !== undefined) {
    fail(fixture, "unchanged input was retained");
  }
  if (result.retainedOriginals.length > 0) {
    fail(fixture, "unchanged input produced retention records");
  }
  if (result.statistics.bytesSaved !== 0 || result.statistics.byteReductionRatio !== 0) {
    fail(fixture, "unchanged input reported byte savings");
  }
  if (fixture.expectedSkipReason !== undefined) {
    const reasons = result.skippedStrategies.map((entry) => entry.reason);
    if (!reasons.includes(fixture.expectedSkipReason)) {
      fail(
        fixture,
        `expected skip reason "${fixture.expectedSkipReason}", got [${reasons.join(", ")}]`,
      );
    }
  }
}

/**
 * Runs one fixture through the real optimizer and validates every declared
 * guarantee. Throws {@link BenchmarkCorrectnessError} on the first failure.
 */
export async function runBenchmarkCase(
  fixture: BenchmarkFixture,
  options: BenchmarkOptions,
): Promise<BenchmarkCaseResult> {
  const repetitions = options.repetitions ?? 5;
  const retrievalRepetitions = options.retrievalRepetitions ?? 5;
  const strategies = fixture.contentType === "json" ? JSON_STRATEGIES : LOG_STRATEGIES;

  const store = new InMemoryContentStore();
  const optimizer = createOptimizer(strategies, {
    storage: store,
    tokenEstimator: options.estimator,
  });

  const result = await optimizer({
    content: fixture.content,
    contentType: fixture.contentType,
  });

  // --- Correctness: warnings and token estimate ----------------------------
  if (result.warnings.length > 0) {
    fail(
      fixture,
      `unexpected warnings: ${result.warnings.map((w) => `${w.code}: ${w.message}`).join("; ")}`,
    );
  }
  const estimate = result.tokenEstimate;
  if (estimate === undefined) {
    fail(fixture, "optimizer returned no token estimate");
  }
  const expectedOriginalTokens = options.estimator.estimate(fixture.content);
  const expectedOptimizedTokens = options.estimator.estimate(result.optimizedContent);
  if (estimate.originalTokens !== expectedOriginalTokens) {
    fail(fixture, "original token count does not match the estimator");
  }
  if (estimate.optimizedTokens !== expectedOptimizedTokens) {
    fail(fixture, "optimized token count does not match the estimator");
  }
  if (estimate.tokensSaved !== estimate.originalTokens - estimate.optimizedTokens) {
    fail(fixture, "tokensSaved is not the signed original-minus-optimized difference");
  }
  if (estimate.estimator !== options.estimator.name) {
    fail(fixture, "token estimate reports a different estimator");
  }
  if (estimate.scope !== "plain-text") {
    fail(fixture, "token estimate does not declare plain-text scope");
  }

  // --- Correctness: byte accounting ----------------------------------------
  const originalBytes = Buffer.byteLength(fixture.content, "utf8");
  const optimizedBytes = Buffer.byteLength(result.optimizedContent, "utf8");
  if (result.statistics.originalBytes !== originalBytes) {
    fail(fixture, "statistics.originalBytes does not match the input");
  }
  if (result.statistics.optimizedBytes !== optimizedBytes) {
    fail(fixture, "statistics.optimizedBytes does not match the output");
  }
  if (result.statistics.bytesSaved !== Math.max(0, originalBytes - optimizedBytes)) {
    fail(fixture, "statistics.bytesSaved is inconsistent with byte lengths");
  }

  // --- Correctness: strategy guarantee --------------------------------------
  let retrievalVerified = false;
  if (fixture.expect === "unchanged") {
    assertUnchangedContract(fixture, result);
    if (
      estimate.originalTokens !== estimate.optimizedTokens ||
      estimate.tokensSaved !== 0
    ) {
      fail(fixture, "unchanged input reported token savings");
    }
  } else {
    if (!result.changed) {
      fail(fixture, "expected optimization to change the content");
    }
    if (fixture.contentType === "json") {
      assertJsonSemantics(fixture, result.optimizedContent);
      if (optimizedBytes >= originalBytes) {
        fail(fixture, "JSON compaction did not reduce size");
      }
      if (result.originalRetained || result.originalReference !== undefined) {
        fail(fixture, "lossless JSON compaction unexpectedly retained the original");
      }
    } else {
      // Log compaction is lossy and reversible: it must retain the exact
      // original before returning, and retrieval must reproduce it byte for
      // byte.
      if (!result.originalRetained || result.originalReference === undefined) {
        fail(fixture, "log compaction did not retain the original");
      }
      if (optimizedBytes >= originalBytes) {
        fail(fixture, "log compaction did not reduce size");
      }
      const retrieved = await retrieveOriginal(store, result.originalReference);
      if (retrieved.content !== fixture.content) {
        fail(fixture, "retrieved original does not match the input byte for byte");
      }
      if (retrieved.bytes !== originalBytes) {
        fail(fixture, "retrieved byte count does not match the input");
      }
      retrievalVerified = true;

      const optimizedLines = result.optimizedContent.split("\n");
      const originalLines = fixture.content.split(/\r?\n/);
      for (const pattern of fixture.preservedPatterns ?? []) {
        const matchedLines = originalLines.filter((line) => pattern.test(line));
        if (matchedLines.length === 0) {
          fail(fixture, `preserved pattern ${String(pattern)} matches no original line`);
        }
        const requiredCounts = new Map<string, number>();
        for (const line of matchedLines) {
          requiredCounts.set(line, (requiredCounts.get(line) ?? 0) + 1);
        }
        for (const [line, requiredCount] of requiredCounts) {
          const optimizedCount = optimizedLines.filter(
            (candidate) => candidate === line,
          ).length;
          if (optimizedCount !== requiredCount) {
            fail(
              fixture,
              `preserved line ${JSON.stringify(line)} appears ${String(optimizedCount)} time(s) in the output, expected ${String(requiredCount)}`,
            );
          }
        }
      }

      // Every omitted line must be accounted for by a marker: the reference
      // footer gives the only path back to it, and the marker must be present
      // whenever lines were removed.
      if (optimizedLines.length < originalLines.length) {
        if (!result.optimizedContent.includes("[skimroom:")) {
          fail(fixture, "lines were omitted without a skimroom marker");
        }
      }
    }
  }

  // --- Timing ---------------------------------------------------------------
  const optimizationSamples: number[] = [];
  for (let i = 0; i < repetitions; i += 1) {
    const timedStore = new InMemoryContentStore();
    const timedOptimizer = createOptimizer(strategies, {
      storage: timedStore,
      tokenEstimator: options.estimator,
    });
    const started = performance.now();
    const timedResult = await timedOptimizer({
      content: fixture.content,
      contentType: fixture.contentType,
    });
    optimizationSamples.push(performance.now() - started);
    if (
      timedResult.changed !== result.changed ||
      timedResult.optimizedContent !== result.optimizedContent
    ) {
      fail(fixture, "non-deterministic optimization outcome across runs");
    }
    if (
      timedResult.statistics.optimizedBytes !== result.statistics.optimizedBytes ||
      timedResult.tokenEstimate?.optimizedTokens !== estimate.optimizedTokens
    ) {
      fail(fixture, "non-deterministic measurement across runs");
    }
  }

  let retrievalMs: number | undefined;
  if (retrievalVerified && result.originalReference !== undefined) {
    const retrievalSamples: number[] = [];
    for (let i = 0; i < retrievalRepetitions; i += 1) {
      const started = performance.now();
      const retrieved = await retrieveOriginal(store, result.originalReference);
      retrievalSamples.push(performance.now() - started);
      if (retrieved.content !== fixture.content) {
        fail(fixture, "retrieval returned different content during timing");
      }
    }
    retrievalMs = median(retrievalSamples);
  }

  return {
    fixture,
    changed: result.changed,
    appliedStrategies: result.appliedStrategies.map((entry) => entry.name),
    skippedReasons: result.skippedStrategies.map((entry) => entry.reason),
    originalBytes,
    optimizedBytes,
    bytesSaved: originalBytes - optimizedBytes,
    byteReductionRatio:
      originalBytes === 0 ? 0 : (originalBytes - optimizedBytes) / originalBytes,
    originalTokens: estimate.originalTokens,
    optimizedTokens: estimate.optimizedTokens,
    tokensSaved: estimate.tokensSaved,
    tokenReductionRatio: estimate.tokenReductionRatio,
    originalRetained: result.originalRetained,
    ...(result.originalReference === undefined
      ? {}
      : { originalReference: result.originalReference }),
    optimizationMs: median(optimizationSamples),
    ...(retrievalMs === undefined ? {} : { retrievalMs }),
    retrievalVerified,
    correctness: "pass",
    warnings: result.warnings.map((warning) => `${warning.code}: ${warning.message}`),
  };
}

/** Runs all fixtures in order; throws on the first correctness failure. */
export async function runBenchmarkSuite(
  fixtures: readonly BenchmarkFixture[],
  options: BenchmarkOptions,
): Promise<readonly BenchmarkCaseResult[]> {
  const results: BenchmarkCaseResult[] = [];
  for (const fixture of fixtures) {
    results.push(await runBenchmarkCase(fixture, options));
  }
  return results;
}
