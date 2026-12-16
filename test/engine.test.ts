import { describe, expect, it } from "vitest";

import { createOptimizer } from "../src/engine/engine.js";
import { defineStrategy, type OptimizationStrategy } from "../src/strategies/strategy.js";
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
  it("rejects empty content", () => {
    const optimize = createOptimizer([jsonStrategy("s", padded)]);
    expect(() => optimize({ content: "", contentType: "json" })).toThrow(
      OptimizationInputError,
    );
  });

  it("rejects unsupported content types at runtime", () => {
    const optimize = createOptimizer([jsonStrategy("s", padded)]);
    const input = { content: "x", contentType: "html" } as unknown as Parameters<
      typeof optimize
    >[0];
    expect(() => optimize(input)).toThrow(OptimizationInputError);
    try {
      optimize(input);
    } catch (error) {
      expect(error).toBeInstanceOf(OptimizationInputError);
      expect((error as OptimizationInputError).code).toBe("unsupported-content-type");
    }
  });

  it("rejects an empty strategies selection", () => {
    const optimize = createOptimizer([jsonStrategy("s", padded)]);
    expect(() =>
      optimize({ content: "{}", contentType: "json" }, { strategies: [] }),
    ).toThrow(/must not be empty/);
  });

  it("rejects duplicate strategy names at construction", () => {
    expect(() =>
      createOptimizer([jsonStrategy("dup", padded), jsonStrategy("dup", padded)]),
    ).toThrow(/Duplicate strategy name/);
  });
});

describe("engine: strategy selection", () => {
  it("warns about unknown strategy names but still runs the rest", () => {
    const optimize = createOptimizer([jsonStrategy("a", padded)]);
    const result = optimize(
      { content: '{"x":1}', contentType: "json" },
      { strategies: ["missing", "a"] },
    );
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "unknown-strategy", strategy: "missing" }),
    );
    expect(result.changed).toBe(true);
  });

  it("records strategies excluded by the allowlist as filtered", () => {
    const optimize = createOptimizer([
      jsonStrategy("a", padded),
      jsonStrategy("b", padded),
    ]);
    const result = optimize(
      { content: '{"x":1}', contentType: "json" },
      { strategies: ["a"] },
    );
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "b", reason: "strategy-filtered" }),
    );
  });

  it("skips strategies that do not support the content type", () => {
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
    const result = createOptimizer([noTypes])({
      content: '{"a":1}',
      contentType: "json",
    });
    expect(result.changed).toBe(false);
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "no-types", reason: "content-type-unsupported" }),
    );
  });

  it("composes strategies in order", () => {
    const first = jsonStrategy("first", (content) => content.replace(/"a"/g, '"A"'));
    const second = jsonStrategy("second", (content) => content.replace(/"A"/g, '"AA"'));
    const optimize = createOptimizer([first, second]);
    const result = optimize({ content: '{"a":1}', contentType: "json" });
    expect(result.optimizedContent).toBe('{"AA":1}');
    expect(result.appliedStrategies.map((entry) => entry.name)).toEqual([
      "first",
      "second",
    ]);
  });

  it("does not run later strategies on content an earlier one rejected", () => {
    const throwing = jsonStrategy("boom", () => {
      throw new Error("kaboom");
    });
    const optimize = createOptimizer([throwing]);
    const result = optimize({ content: '{"a": 1}', contentType: "json" });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "strategy-error", strategy: "boom" }),
    );
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "boom", reason: "strategy-error" }),
    );
  });

  it("treats malformed strategy output as a warning, not a crash", () => {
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
    const result = optimize({ content: '{"a": 1}', contentType: "json" });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "invalid-output", strategy: "bad" }),
    );
  });
});

describe("engine: statistics", () => {
  it("records timing for each strategy that ran", () => {
    const optimize = createOptimizer([jsonStrategy("a", padded)]);
    const result = optimize({ content: '{\n"x": 1\n}', contentType: "json" });
    expect(result.statistics.strategyTimings).toHaveLength(1);
    expect(result.statistics.strategyTimings[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.statistics.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports zero ratios for unchanged content", () => {
    const result = createOptimizer([jsonStrategy("noop", (c) => c)])(
      { content: '{"a":1}', contentType: "json" },
      {},
    );
    expect(result.statistics.bytesSaved).toBe(0);
    expect(result.statistics.byteReductionRatio).toBe(0);
    expect(result.statistics.optimizedBytes).toBe(result.statistics.originalBytes);
  });

  it("echoes the caller id", () => {
    const result = createOptimizer([])({
      content: "{}",
      contentType: "json",
      id: "req-1",
    });
    expect(result.id).toBe("req-1");
  });

  it("omits id when not supplied", () => {
    const result = createOptimizer([])({ content: "{}", contentType: "json" });
    expect("id" in result).toBe(false);
  });
});

describe("engine: token estimation", () => {
  const chars: TokenEstimator = {
    name: "chars",
    estimate: (content) => content.length,
  };

  it("reports token counts when an estimator is supplied", () => {
    const optimize = createOptimizer([jsonStrategy("a", padded)]);
    const input = '{"x":1}';
    const optimized = padded(input);
    const result = optimize(
      { content: input, contentType: "json" },
      { tokenEstimator: chars },
    );
    expect(result.tokenEstimate).toEqual({
      estimator: "chars",
      originalTokens: input.length,
      optimizedTokens: optimized.length,
      tokensSaved: input.length - optimized.length,
    });
  });

  it("has no token estimate by default", () => {
    const result = createOptimizer([])({ content: "{}", contentType: "json" });
    expect(result).not.toHaveProperty("tokenEstimate");
  });

  it("warns and omits the estimate when the estimator fails", () => {
    const broken: TokenEstimator = {
      name: "broken",
      estimate: () => Number.NaN,
    };
    const result = createOptimizer([])(
      { content: "{}", contentType: "json" },
      { tokenEstimator: broken },
    );
    expect(result).not.toHaveProperty("tokenEstimate");
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "token-estimator-error" }),
    );
  });

  it("contains estimator exceptions", () => {
    const throwing: TokenEstimator = {
      name: "throwing",
      estimate: () => {
        throw new Error("nope");
      },
    };
    const result: OptimizationResult = createOptimizer([])(
      { content: "{}", contentType: "json" },
      { tokenEstimator: throwing },
    );
    expect(result.warnings[0]?.message).toContain("nope");
  });
});
