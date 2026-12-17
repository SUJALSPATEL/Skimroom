import { describe, expect, it } from "vitest";

import { createBenchmarkFixtures } from "../benchmark/fixtures.js";
import { BenchmarkCorrectnessError, runBenchmarkCase } from "../benchmark/harness.js";
import { createOpenAITokenEstimator } from "../src/tokenizers/openai.js";

const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });

describe("benchmark harness", () => {
  it("runs every fixture and passes all correctness checks", async () => {
    const fixtures = createBenchmarkFixtures();
    expect(fixtures.length).toBe(23);
    expect(new Set(fixtures.map((fixture) => fixture.name)).size).toBe(fixtures.length);

    for (const fixture of fixtures) {
      const result = await runBenchmarkCase(fixture, {
        estimator,
        repetitions: 1,
        retrievalRepetitions: 1,
      });
      expect(result.correctness, fixture.name).toBe("pass");
      expect(result.originalBytes, fixture.name).toBeGreaterThan(0);
      expect(result.optimizedBytes, fixture.name).toBeGreaterThan(0);
      expect(result.originalTokens, fixture.name).toBeGreaterThan(0);
      expect(result.originalTokens, fixture.name).toBe(
        estimator.estimate(fixture.content),
      );
      expect(result.tokensSaved, fixture.name).toBe(
        result.originalTokens - result.optimizedTokens,
      );
      expect(result.optimizationMs, fixture.name).toBeGreaterThanOrEqual(0);
      if (fixture.expect === "unchanged") {
        expect(result.changed, fixture.name).toBe(false);
        expect(result.originalRetained, fixture.name).toBe(false);
        expect(result.bytesSaved, fixture.name).toBe(0);
        expect(result.tokensSaved, fixture.name).toBe(0);
      } else {
        expect(result.changed, fixture.name).toBe(true);
        expect(result.bytesSaved, fixture.name).toBeGreaterThan(0);
        expect(result.optimizedTokens, fixture.name).toBeLessThan(result.originalTokens);
      }
    }
  });

  it("reports a retrieval time only for fixtures that retained an original", async () => {
    const fixtures = createBenchmarkFixtures();
    for (const name of [
      "log/highly-repetitive",
      "json/large-array",
      "log/structured-json",
    ]) {
      const fixture = fixtures.find((entry) => entry.name === name);
      expect(fixture).toBeDefined();
      if (fixture === undefined) continue;
      const result = await runBenchmarkCase(fixture, {
        estimator,
        repetitions: 1,
        retrievalRepetitions: 1,
      });
      if (name === "log/highly-repetitive") {
        expect(result.originalRetained).toBe(true);
        expect(result.retrievalVerified).toBe(true);
        expect(result.retrievalMs).toBeGreaterThanOrEqual(0);
        expect(result.originalReference).toMatch(/^skimroom:\/\/v1\//);
      } else {
        expect(result.originalRetained).toBe(false);
        expect(result.retrievalMs).toBeUndefined();
        expect(result.originalReference).toBeUndefined();
      }
    }
  });

  it("fails loudly when a fixture's declared expectation is wrong", async () => {
    const [first] = createBenchmarkFixtures();
    expect(first).toBeDefined();
    if (first === undefined) return;
    const mislabeled = { ...first, expect: "unchanged" as const };
    await expect(
      runBenchmarkCase(mislabeled, { estimator, repetitions: 1 }),
    ).rejects.toBeInstanceOf(BenchmarkCorrectnessError);
  });

  it("fails loudly when an estimator is misconfigured", async () => {
    const fixture = createBenchmarkFixtures().find(
      (entry) => entry.name === "json/repeated-keys",
    );
    expect(fixture).toBeDefined();
    if (fixture === undefined) return;
    const broken = {
      ...estimator,
      estimate: () => Number.NaN,
    };
    await expect(
      runBenchmarkCase(fixture, { estimator: broken, repetitions: 1 }),
    ).rejects.toBeInstanceOf(BenchmarkCorrectnessError);
  });
});
