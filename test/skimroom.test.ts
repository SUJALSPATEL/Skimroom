import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { createSkimroom } from "../src/skimroom.js";
import { createOpenAITokenEstimator } from "../src/tokenizers/openai.js";

function sampleLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    lines.push(
      `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker polled queue depth=0`,
    );
  }
  return lines.join("\n");
}

describe("Skimroom SDK", () => {
  it("optimizes and retrieves the original in one object", async () => {
    const skim = createSkimroom({ storage: new InMemoryContentStore() });
    const content = sampleLog();
    const result = await skim.optimize({ content, contentType: "log" });

    expect(result.originalRetained).toBe(true);
    const reference = result.originalReference ?? "";
    expect(await skim.hasOriginal(reference)).toBe(true);
    expect((await skim.retrieveOriginal(reference)).content).toBe(content);
  });

  it("exposes its store and strategies", () => {
    const store = new InMemoryContentStore();
    const skim = createSkimroom({ storage: store });
    expect(skim.storage).toBe(store);
    expect(skim.strategies.map((s) => s.metadata.name)).toContain("json-compaction");
  });

  it("fails to retrieve when no store is configured", async () => {
    const skim = createSkimroom();
    expect(skim.storage).toBeUndefined();
    await expect(skim.retrieveOriginal("skimroom://v1/x")).rejects.toThrow(
      /no content store/,
    );
    expect(await skim.hasOriginal("skimroom://v1/x")).toBe(false);
  });

  it("accepts a custom strategy list", async () => {
    const skim = createSkimroom({ strategies: [jsonCompactionStrategy] });
    const result = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(result.changed).toBe(true);
    expect(skim.strategies.map((s) => s.metadata.name)).toEqual(["json-compaction"]);
  });

  it("supports retainOriginal through the SDK", async () => {
    const skim = createSkimroom({ storage: new InMemoryContentStore() });
    const result = await skim.optimize(
      { content: '{ "a": 1 }', contentType: "json" },
      { retainOriginal: true },
    );
    expect(result.originalRetained).toBe(true);
    const reference = result.originalReference ?? "";
    expect(await skim.hasOriginal(reference)).toBe(true);
  });

  it("skips reversible strategies with no store and still optimizes JSON", async () => {
    const skim = createSkimroom();
    const result = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(false);
  });

  it("persists originals with an explicitly configured durable store", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-sdk-"));
    try {
      const content = sampleLog();
      let reference: string;
      let optimized: string | undefined;
      {
        const skim = createSkimroom({
          storage: new DurableContentStore({ directory }),
        });
        const result = await skim.optimize({ content, contentType: "log" });
        expect(result.originalRetained).toBe(true);
        reference = result.originalReference ?? "";
        optimized = result.optimizedContent;
        expect((await skim.retrieveOriginal(reference)).content).toBe(content);
      }
      // A new SDK instance on the same directory still resolves the reference.
      const restarted = createSkimroom({
        storage: new DurableContentStore({ directory }),
      });
      const retrieved = await restarted.retrieveOriginal(reference);
      expect(retrieved.content).toBe(content);
      expect(await restarted.hasOriginal(reference)).toBe(true);
      // The optimized output embeds a reference to the durable original.
      expect(optimized).toContain(reference.replace("skimroom://v1/", ""));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not persist content unless a durable store is configured", async () => {
    // No storage option: the SDK has no store and writes nothing anywhere.
    const skim = createSkimroom();
    expect(skim.storage).toBeUndefined();
    const result = await skim.optimize({ content: sampleLog(), contentType: "log" });
    expect(result.originalRetained).toBe(false);
    expect(result.appliedStrategies.map((s) => s.name)).not.toContain("log-compaction");
  });

  it("accepts a durable storage configuration object", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-sdk-durable-"));
    try {
      const content = sampleLog();
      let reference: string;
      {
        const skim = createSkimroom({ storage: { durable: { directory } } });
        expect(skim.storage).toBeInstanceOf(DurableContentStore);
        const result = await skim.optimize({ content, contentType: "log" });
        expect(result.originalRetained).toBe(true);
        reference = result.originalReference ?? "";
      }
      const restarted = createSkimroom({ storage: { durable: { directory } } });
      expect((await restarted.retrieveOriginal(reference)).content).toBe(content);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("accepts a configured token estimator and reuses it across calls", async () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    const skim = createSkimroom({
      strategies: [jsonCompactionStrategy],
      tokenEstimator: estimator,
    });
    expect(skim.tokenEstimator).toBe(estimator);
    const first = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    const second = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(first.tokenEstimate).toMatchObject({
      estimator: "openai:gpt-4o",
      model: "gpt-4o",
      encoding: "o200k_base",
      tokenizer: "gpt-tokenizer",
      scope: "plain-text",
    });
    expect(second.tokenEstimate).toEqual(first.tokenEstimate);
  });

  it("lets a per-call estimator override the configured one", async () => {
    const skim = createSkimroom({
      strategies: [jsonCompactionStrategy],
      tokenEstimator: createOpenAITokenEstimator({ model: "gpt-4o" }),
    });
    const result = await skim.optimize(
      { content: '{ "a": 1 }', contentType: "json" },
      { tokenEstimator: { name: "custom", estimate: () => 7 } },
    );
    expect(result.tokenEstimate?.estimator).toBe("custom");
    expect(result.tokenEstimate?.originalTokens).toBe(7);
  });

  it("has no token estimator by default", async () => {
    const skim = createSkimroom();
    expect(skim.tokenEstimator).toBeUndefined();
    const result = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(result).not.toHaveProperty("tokenEstimate");
  });
});
