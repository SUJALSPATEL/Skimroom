import { describe, expect, it } from "vitest";

import { createOptimizer } from "../src/engine/engine.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import type { OptimizationStrategy } from "../src/strategies/strategy.js";
import { defineStrategy } from "../src/strategies/strategy.js";
import {
  OptimizationInputError,
  type OptimizationResult,
  type TokenEstimator,
} from "../src/types.js";

const padded = (content: string) => JSON.stringify(JSON.parse(content), null, 2);

function jsonStrategy(
  name: string,
  transform: (content: string) => string,
): OptimizationStrategy {
  return {
    metadata: defineStrategy({
      name,
      version: "0.0.1",
      description: "test strategy",
      supportedContentTypes: ["json"],
      lossless: true,
      reversible: false,
    }),
    apply: (content) => {
      const next = transform(content);
      return next === content
        ? { status: "unchanged", reason: "no-optimization-benefit", message: "no change" }
        : { status: "optimized", content: next, notes: [`${name} ran`] };
    },
  };
}

describe("engine: input validation", () => {
  it("rejects empty content", async () => {
    const optimize = createOptimizer([jsonStrategy("s", padded)]);
    await expect(optimize({ content: "", contentType: "json" })).rejects.toBeInstanceOf(
      OptimizationInputError,
    );
  });

  it("rejects unsupported content types at runtime", async () => {
    const optimize = createOptimizer([jsonStrategy("s", padded)]);
    const input = { content: "x", contentType: "html" } as unknown as Parameters<
      typeof optimize
    >[0];
    await expect(optimize(input)).rejects.toBeInstanceOf(OptimizationInputError);
    await expect(optimize(input)).rejects.toMatchObject({
      code: "unsupported-content-type",
    });
  });

  it("rejects an empty strategies selection", async () => {
    const optimize = createOptimizer([jsonStrategy("s", padded)]);
    await expect(
      optimize({ content: "{}", contentType: "json" }, { strategies: [] }),
    ).rejects.toThrow(/must not be empty/);
  });

  it("rejects duplicate strategy names at construction", () => {
    expect(() =>
      createOptimizer([jsonStrategy("dup", padded), jsonStrategy("dup", padded)]),
    ).toThrow(/Duplicate strategy name/);
  });
});

describe("engine: strategy selection", () => {
  it("warns about unknown strategy names but still runs the rest", async () => {
    const optimize = createOptimizer([jsonStrategy("a", padded)]);
    const result = await optimize(
      { content: '{"x":1}', contentType: "json" },
      { strategies: ["missing", "a"] },
    );
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "unknown-strategy", strategy: "missing" }),
    );
    expect(result.changed).toBe(true);
  });

  it("records strategies excluded by the allowlist as filtered", async () => {
    const optimize = createOptimizer([
      jsonStrategy("a", padded),
      jsonStrategy("b", padded),
    ]);
    const result = await optimize(
      { content: '{"x":1}', contentType: "json" },
      { strategies: ["a"] },
    );
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "b", reason: "strategy-filtered" }),
    );
  });

  it("skips strategies that do not support the content type", async () => {
    const noTypes = {
      metadata: defineStrategy({
        name: "no-types",
        version: "0.0.1",
        description: "supports nothing",
        supportedContentTypes: [],
        lossless: true,
        reversible: false,
      }),
      apply: () => ({ status: "optimized" as const, content: "changed", notes: [] }),
    };
    const result = await createOptimizer([noTypes])({
      content: '{"a":1}',
      contentType: "json",
    });
    expect(result.changed).toBe(false);
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "no-types", reason: "content-type-unsupported" }),
    );
  });

  it("composes strategies in order", async () => {
    const first = jsonStrategy("first", (content) => content.replace(/"a"/g, '"A"'));
    const second = jsonStrategy("second", (content) => content.replace(/"A"/g, '"AA"'));
    const optimize = createOptimizer([first, second]);
    const result = await optimize({ content: '{"a":1}', contentType: "json" });
    expect(result.optimizedContent).toBe('{"AA":1}');
    expect(result.appliedStrategies.map((entry) => entry.name)).toEqual([
      "first",
      "second",
    ]);
  });

  it("supports asynchronous strategies", async () => {
    const async = {
      metadata: defineStrategy({
        name: "async",
        version: "0.0.1",
        description: "awaits",
        supportedContentTypes: ["json"],
        lossless: true,
        reversible: false,
      }),
      apply: async (content: string) => {
        await Promise.resolve();
        return {
          status: "optimized" as const,
          content: `${content}!`,
          notes: ["awaited"],
        };
      },
    };
    const result = await createOptimizer([async])({
      content: '{"a":1}',
      contentType: "json",
    });
    expect(result.optimizedContent).toBe('{"a":1}!');
    expect(result.appliedStrategies[0]?.name).toBe("async");
  });

  it("does not run later strategies on content an earlier one rejected", async () => {
    const throwing = jsonStrategy("boom", () => {
      throw new Error("kaboom");
    });
    const optimize = createOptimizer([throwing]);
    const result = await optimize({ content: '{"a": 1}', contentType: "json" });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "strategy-error", strategy: "boom" }),
    );
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "boom", reason: "strategy-error" }),
    );
  });

  it("contains rejected promises from async strategies", async () => {
    const async = {
      metadata: defineStrategy({
        name: "async-boom",
        version: "0.0.1",
        description: "rejects",
        supportedContentTypes: ["json"],
        lossless: true,
        reversible: false,
      }),
      apply: () => Promise.reject(new Error("async kaboom")),
    };
    const result = await createOptimizer([async])({
      content: '{"a":1}',
      contentType: "json",
    });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "strategy-error", strategy: "async-boom" }),
    );
  });

  it("classifies a strategy that throws undefined as a strategy error", async () => {
    const rejection: unknown = undefined;
    const rejecting = {
      metadata: defineStrategy({
        name: "undefined-rejection",
        version: "0.0.1",
        description: "rejects with undefined",
        supportedContentTypes: ["json"],
        lossless: true,
        reversible: false,
      }),
      apply: () => {
        throw rejection;
      },
    };
    const result = await createOptimizer([rejecting])({
      content: '{"a":1}',
      contentType: "json",
    });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: "strategy-error",
        strategy: "undefined-rejection",
      }),
    );
    expect(result.warnings).not.toContainEqual(
      expect.objectContaining({ code: "invalid-output" }),
    );
  });

  it("treats malformed strategy output as a warning, not a crash", async () => {
    const bad = {
      metadata: defineStrategy({
        name: "bad",
        version: "0.0.1",
        description: "returns junk",
        supportedContentTypes: ["json"],
        lossless: true,
        reversible: false,
      }),
      apply: () =>
        ({ status: "optimized", content: 42 }) as unknown as ReturnType<
          OptimizationStrategy["apply"]
        >,
    };
    const optimize = createOptimizer([bad]);
    const result = await optimize({ content: '{"a": 1}', contentType: "json" });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "invalid-output", strategy: "bad" }),
    );
  });
});

describe("engine: statistics", () => {
  it("records timing for each strategy that ran", async () => {
    const optimize = createOptimizer([jsonStrategy("a", padded)]);
    const result = await optimize({ content: '{\n"x": 1\n}', contentType: "json" });
    expect(result.statistics.strategyTimings).toHaveLength(1);
    expect(result.statistics.strategyTimings[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.statistics.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports zero ratios for unchanged content", async () => {
    const result = await createOptimizer([jsonStrategy("noop", (c) => c)])(
      { content: '{"a":1}', contentType: "json" },
      {},
    );
    expect(result.statistics.bytesSaved).toBe(0);
    expect(result.statistics.byteReductionRatio).toBe(0);
    expect(result.statistics.optimizedBytes).toBe(result.statistics.originalBytes);
  });

  it("echoes the caller id", async () => {
    const result = await createOptimizer([])({
      content: "{}",
      contentType: "json",
      id: "req-1",
    });
    expect(result.id).toBe("req-1");
  });

  it("omits id when not supplied", async () => {
    const result = await createOptimizer([])({ content: "{}", contentType: "json" });
    expect("id" in result).toBe(false);
  });
});

describe("engine: token estimation", () => {
  const chars: TokenEstimator = {
    name: "chars",
    estimate: (content) => content.length,
  };

  it("reports token counts when an estimator is supplied", async () => {
    const optimize = createOptimizer([jsonStrategy("a", padded)]);
    const input = '{"x":1}';
    const optimized = padded(input);
    const result = await optimize(
      { content: input, contentType: "json" },
      { tokenEstimator: chars },
    );
    const originalTokens = input.length;
    const optimizedTokens = optimized.length;
    expect(result.tokenEstimate).toEqual({
      estimator: "chars",
      originalTokens,
      optimizedTokens,
      tokensSaved: originalTokens - optimizedTokens,
      tokenReductionRatio: (originalTokens - optimizedTokens) / originalTokens,
    });
  });

  it("has no token estimate by default", async () => {
    const result = await createOptimizer([])({ content: "{}", contentType: "json" });
    expect(result).not.toHaveProperty("tokenEstimate");
  });

  it("uses the estimator configured on the optimizer", async () => {
    const optimize = createOptimizer([], { tokenEstimator: chars });
    const result = await optimize({ content: "abcd", contentType: "json" });
    expect(result.tokenEstimate).toEqual({
      estimator: "chars",
      originalTokens: 4,
      optimizedTokens: 4,
      tokensSaved: 0,
      tokenReductionRatio: 0,
    });
  });

  it("lets a per-call estimator override the configured one", async () => {
    const other: TokenEstimator = { name: "other", estimate: () => 1 };
    const optimize = createOptimizer([], { tokenEstimator: chars });
    const result = await optimize(
      { content: "abcd", contentType: "json" },
      { tokenEstimator: other },
    );
    expect(result.tokenEstimate?.estimator).toBe("other");
  });

  it("reports negative savings unclamped when optimization adds tokens", async () => {
    // json-compaction removes whitespace: the original has spaces, the
    // optimized form does not. This estimator therefore counts *more* tokens
    // for the optimized content, and the signed delta must stay negative.
    const spacesAreCheap: TokenEstimator = {
      name: "spaces-are-cheap",
      estimate: (content) => (content.includes(" ") ? 10 : 20),
    };
    const result = await createOptimizer([jsonCompactionStrategy])(
      { content: '{"a": 1, "b": 2}', contentType: "json" },
      { tokenEstimator: spacesAreCheap },
    );
    expect(result.changed).toBe(true);
    expect(result.tokenEstimate).toMatchObject({
      originalTokens: 10,
      optimizedTokens: 20,
      tokensSaved: -10,
      tokenReductionRatio: -1,
    });
  });

  it("rejects fractional, negative, non-finite, and unsafe-integer counts", async () => {
    const invalidCounts = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "3",
      undefined,
    ];
    for (const count of invalidCounts) {
      const estimator = {
        name: "invalid",
        estimate: () => count as number,
      };
      const result = await createOptimizer([])(
        { content: "{}", contentType: "json" },
        { tokenEstimator: estimator },
      );
      expect(result).not.toHaveProperty("tokenEstimate");
      expect(result.warnings).toContainEqual(
        expect.objectContaining({ code: "token-estimator-error" }),
      );
      // The optimization itself still succeeds.
      expect(result.optimizedContent).toBe("{}");
    }
  });

  it("accepts zero token counts without dividing by zero", async () => {
    const zero: TokenEstimator = { name: "zero", estimate: () => 0 };
    const result = await createOptimizer([])(
      { content: "{}", contentType: "json" },
      { tokenEstimator: zero },
    );
    expect(result.tokenEstimate).toEqual({
      estimator: "zero",
      originalTokens: 0,
      optimizedTokens: 0,
      tokensSaved: 0,
      tokenReductionRatio: 0,
    });
  });

  it("copies validated identity metadata into the estimate", async () => {
    const identified = {
      name: "identified",
      estimate: (content: string) => content.length,
      metadata: {
        tokenizer: "example-tokenizer",
        tokenizerVersion: "1.2.3",
        encoding: "example_encoding",
        model: "example-model",
        scope: "plain-text" as const,
      },
    };
    const result = await createOptimizer([])(
      { content: "abcd", contentType: "json" },
      { tokenEstimator: identified },
    );
    expect(result.tokenEstimate).toEqual({
      estimator: "identified",
      tokenizer: "example-tokenizer",
      tokenizerVersion: "1.2.3",
      encoding: "example_encoding",
      model: "example-model",
      scope: "plain-text",
      originalTokens: 4,
      optimizedTokens: 4,
      tokensSaved: 0,
      tokenReductionRatio: 0,
    });
  });

  it("ignores malformed estimator metadata instead of trusting it", async () => {
    const malformed = {
      name: "malformed",
      estimate: (content: string) => content.length,
      metadata: { tokenizer: 42, scope: "full-request" },
    };
    const result = await createOptimizer([])(
      { content: "abcd", contentType: "json" },
      { tokenEstimator: malformed },
    );
    expect(result.tokenEstimate).toEqual({
      estimator: "malformed",
      originalTokens: 4,
      optimizedTokens: 4,
      tokensSaved: 0,
      tokenReductionRatio: 0,
    });
  });

  it("warns and omits the estimate when the estimator fails", async () => {
    const broken: TokenEstimator = {
      name: "broken",
      estimate: () => Number.NaN,
    };
    const result = await createOptimizer([])(
      { content: "{}", contentType: "json" },
      { tokenEstimator: broken },
    );
    expect(result).not.toHaveProperty("tokenEstimate");
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "token-estimator-error" }),
    );
  });

  it("contains estimator exceptions", async () => {
    const throwing: TokenEstimator = {
      name: "throwing",
      estimate: () => {
        throw new Error("nope");
      },
    };
    const result: OptimizationResult = await createOptimizer([])(
      { content: "{}", contentType: "json" },
      { tokenEstimator: throwing },
    );
    expect(result.warnings[0]?.message).toContain("nope");
    expect(result.warnings[0]?.code).toBe("token-estimator-error");
  });

  it("contains invalid token counts whose string coercion throws", async () => {
    const hostile = {
      toString: () => {
        throw new Error("cannot stringify");
      },
    };
    let optimizedCalls = 0;
    const cases: TokenEstimator[] = [
      { name: "hostile-original", estimate: () => hostile as unknown as number },
      {
        name: "hostile-optimized",
        estimate: () => {
          optimizedCalls += 1;
          return (optimizedCalls === 1 ? 4 : hostile) as unknown as number;
        },
      },
    ];
    for (const estimator of cases) {
      const result = await createOptimizer([])(
        { content: "{}", contentType: "json" },
        { tokenEstimator: estimator },
      );
      expect(result, estimator.name).not.toHaveProperty("tokenEstimate");
      expect(result.optimizedContent, estimator.name).toBe("{}");
      expect(result.warnings, estimator.name).toContainEqual(
        expect.objectContaining({ code: "token-estimator-error" }),
      );
    }
  });

  it("omits metadata when reading or copying estimator metadata throws", async () => {
    let flakyReads = 0;
    const estimators = [
      {
        name: "throwing-metadata",
        estimate: (content: string) => content.length,
        get metadata(): never {
          throw new Error("metadata exploded");
        },
      },
      {
        name: "throwing-field",
        estimate: (content: string) => content.length,
        metadata: {
          tokenizer: "example-tokenizer",
          get tokenizerVersion(): string {
            throw new Error("field exploded");
          },
          scope: "plain-text" as const,
        },
      },
      {
        name: "flaky-field",
        estimate: (content: string) => content.length,
        metadata: {
          tokenizer: "example-tokenizer",
          get tokenizerVersion(): string {
            flakyReads += 1;
            if (flakyReads > 1) {
              throw new Error("second read exploded");
            }
            return "1.2.3";
          },
          scope: "plain-text" as const,
        },
      },
    ];
    for (const estimator of estimators) {
      const result = await createOptimizer([])(
        { content: "abcd", contentType: "json" },
        { tokenEstimator: estimator },
      );
      expect(result.tokenEstimate, estimator.name).toEqual({
        estimator: estimator.name,
        originalTokens: 4,
        optimizedTokens: 4,
        tokensSaved: 0,
        tokenReductionRatio: 0,
      });
    }
  });
});
