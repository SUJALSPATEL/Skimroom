import { describe, expect, it, vi } from "vitest";

import {
  classifyToolResult,
  evaluateToolResult,
  resolveToolResultConfig,
} from "../src/proxy/transformation.js";
import {
  DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
  OPT_IN_TOOL_RESULT_STRATEGY_NAMES,
  strategyRequiresStorage,
  TOOL_RESULT_STRATEGY_NAMES,
  type ToolResultStrategyName,
} from "../src/proxy/transformation-types.js";
import type { ContentStore } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

const BOTH = ["log-compaction", "search-grouping"] as const;

const IDLE_LINE = `worker idle, queue is empty, ${"next poll in 30 seconds, ".repeat(6)}`;

/** Search hits, optionally followed by a run of identical log lines. */
function mixedOutput(hits: number, repeatedLines: number): string {
  return [
    ...Array.from(
      { length: hits },
      (_, index) =>
        `src/services/inventory/reservation-manager.ts:${String(index * 3 + 1)}:const value${String(index)} = load();`,
    ),
    ...Array.from({ length: repeatedLines }, () => IDLE_LINE),
  ].join("\n");
}

async function evaluate(
  content: string,
  strategies: readonly ToolResultStrategyName[],
  storage?: ContentStore,
) {
  const classification = classifyToolResult(content);
  if ("kind" in classification) throw new Error("unexpected classification");
  return evaluateToolResult(
    content,
    classification,
    resolveToolResultConfig({
      enabled: true,
      strategies,
      ...(storage === undefined ? {} : { storage }),
    }),
  );
}

describe("choosing between strategies", () => {
  it("uses the lossless result when it is the smallest, and stores nothing", async () => {
    const storage = new InMemoryContentStore();
    const put = vi.spyOn(storage, "put");
    const result = await evaluate(mixedOutput(60, 12), BOTH, storage);
    expect(result).toMatchObject({ status: "optimized", strategy: "search-grouping" });
    expect(put).not.toHaveBeenCalled();
  });

  it("uses the reversible result when it is clearly smaller, and retains the original", async () => {
    const storage = new InMemoryContentStore();
    const content = mixedOutput(60, 50);
    const chosen = await evaluate(content, BOTH, storage);
    const grouped = await evaluate(content, ["search-grouping"], storage);
    if (chosen.status !== "optimized" || grouped.status !== "optimized") {
      throw new Error("expected both evaluations to optimize");
    }
    expect(chosen.strategy).toBe("log-compaction");
    expect(chosen.deliveredBytes).toBeLessThan(grouped.deliveredBytes * 0.95);
    if (chosen.reference === undefined) throw new Error("expected a reference");
    expect(storage.get(chosen.reference).content).toBe(content);
  });

  it("falls back to a lossless strategy when the original cannot be retained", async () => {
    const storage = new InMemoryContentStore();
    vi.spyOn(storage, "put").mockImplementation(() => {
      throw new Error("disk full");
    });
    const content = mixedOutput(60, 50);
    expect(await evaluate(content, BOTH, storage)).toMatchObject({
      status: "optimized",
      strategy: "search-grouping",
      originalRetained: false,
    });
    expect(await evaluate(content, ["log-compaction"], storage)).toMatchObject({
      status: "skipped",
      skipReason: "retention-failed",
    });
  });

  it("runs lossless strategies without a store", async () => {
    const content = mixedOutput(60, 50);
    expect(await evaluate(content, BOTH)).toMatchObject({ strategy: "search-grouping" });
    expect(await evaluate(content, ["log-compaction"])).toMatchObject({
      status: "skipped",
      skipReason: "storage-unavailable",
    });
  });

  it("gives the same result regardless of the configured order and on every run", async () => {
    const storage = new InMemoryContentStore();
    const content = mixedOutput(60, 50);
    const results = [
      await evaluate(content, BOTH, storage),
      await evaluate(content, [...BOTH].reverse(), storage),
      await evaluate(content, BOTH, storage),
    ].map((result) => result.status === "optimized" && result.deliveredContent);
    expect(new Set(results).size).toBe(1);
  });

  it("counts small line-number savings unless the user set a minimum", async () => {
    const listing = Array.from(
      { length: 100 },
      (_, index) =>
        `${String(index + 1)}\t  const value${String(index)} = compute(input);`,
    ).join("\n");
    const byDefault = await evaluate(listing, ["line-numbers"]);
    expect(byDefault).toMatchObject({ status: "optimized", strategy: "line-numbers" });
    expect(byDefault.status === "optimized" && byDefault.bytesSaved).toBeLessThan(128);

    const classification = classifyToolResult(listing);
    if ("kind" in classification) throw new Error("unexpected classification");
    const withMinimum = await evaluateToolResult(
      listing,
      classification,
      resolveToolResultConfig({
        enabled: true,
        strategies: ["line-numbers"],
        minSavingsBytes: 200,
      }),
    );
    expect(withMinimum).toMatchObject({ skipReason: "below-savings-threshold" });
  });

  it("keeps new strategies opt-in", () => {
    expect(DEFAULT_TOOL_RESULT_STRATEGY_NAMES).toEqual([
      "json-compaction",
      "log-compaction",
    ]);
    expect(
      [
        ...DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
        ...OPT_IN_TOOL_RESULT_STRATEGY_NAMES,
      ].sort(),
    ).toEqual([...TOOL_RESULT_STRATEGY_NAMES].sort());
    expect(strategyRequiresStorage("log-compaction")).toBe(true);
    expect(strategyRequiresStorage("search-grouping")).toBe(false);
  });
});
