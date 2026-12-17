import { describe, expect, it } from "vitest";

import { createOptimizer } from "../src/engine/engine.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { defineStrategy, type OptimizationStrategy } from "../src/strategies/strategy.js";
import type { RetainOptions } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { retrieveOriginal } from "../src/storage/retrieval.js";

/** A strategy that discards information and relies on retention. */
function truncatingStrategy(name = "truncate"): OptimizationStrategy {
  return {
    metadata: defineStrategy({
      name,
      version: "1.0.0",
      description: "keeps only the first line",
      supportedContentTypes: ["log"],
      lossless: false,
      reversible: true,
      requiresStorage: true,
    }),
    apply: async (content, context) => {
      const first = content.split("\n")[0] ?? "";
      const reference = await context.retain(content);
      return {
        status: "optimized",
        content: `${first}\n[retained: ${reference}]`,
        notes: ["truncated"],
      };
    },
  };
}

/** A strategy that forwards explicit retain options through the context. */
function optionsRetainingStrategy(
  name: string,
  options: RetainOptions,
): OptimizationStrategy {
  return {
    metadata: defineStrategy({
      name,
      version: "1.0.0",
      description: "retains with explicit options",
      supportedContentTypes: ["log"],
      lossless: false,
      reversible: true,
      requiresStorage: true,
    }),
    apply: async (content, context) => {
      const reference = await context.retain(content, options);
      return {
        status: "optimized",
        content: content.slice(0, 1),
        notes: [reference],
      };
    },
  };
}

describe("retention: engine integration", () => {
  it("skips a storage-requiring strategy when no store is configured", async () => {
    const optimize = createOptimizer([truncatingStrategy()]);
    const result = await optimize({ content: "a\nb\nc", contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.originalRetained).toBe(false);
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "truncate", reason: "storage-unavailable" }),
    );
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "storage-unavailable", strategy: "truncate" }),
    );
  });

  it("runs the strategy and retains content when a store is configured", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([truncatingStrategy()], { storage: store });
    const content = "first\nsecond\nthird";
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(true);
    expect(result.retainedOriginals).toHaveLength(1);
    expect(result.retainedOriginals[0]?.scope).toBe("stage");
    expect(result.retainedOriginals[0]?.strategy).toBe("truncate");

    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });

  it("accepts a per-call store that overrides the default", async () => {
    const callStore = new InMemoryContentStore();
    const optimize = createOptimizer([truncatingStrategy()]);
    const result = await optimize(
      { content: "x\ny", contentType: "log" },
      { storage: callStore },
    );
    expect(result.originalRetained).toBe(true);
    const reference = result.retainedOriginals[0]?.reference ?? "";
    expect((await retrieveOriginal(callStore, reference)).content).toBe("x\ny");
  });

  it("reports retainedOriginals as empty when nothing retained", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([jsonCompactionStrategy], { storage: store });
    const result = await optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(result.originalRetained).toBe(false);
    expect(result.retainedOriginals).toEqual([]);
    expect("originalReference" in result).toBe(false);
  });

  it("retains the original on request even with no strategy requiring it", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([jsonCompactionStrategy], { storage: store });
    const content = '{ "a": 1 }';
    const result = await optimize(
      { content, contentType: "json" },
      { retainOriginal: true },
    );
    expect(result.originalRetained).toBe(true);
    expect(result.retainedOriginals[0]?.scope).toBe("original");
    expect((await retrieveOriginal(store, result.originalReference ?? "")).content).toBe(
      content,
    );
  });

  it("warns rather than failing when retainOriginal has no store", async () => {
    const optimize = createOptimizer([jsonCompactionStrategy]);
    const result = await optimize(
      { content: '{ "a": 1 }', contentType: "json" },
      { retainOriginal: true },
    );
    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "storage-unavailable" }),
    );
  });

  it("records the original once and each stage separately", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer(
      [truncatingStrategy(), truncatingStrategy("truncate-2")],
      { storage: store },
    );
    const content = "a\nb";
    const result = await optimize({ content, contentType: "log" });
    expect(result.originalRetained).toBe(true);
    expect(result.retainedOriginals).toHaveLength(2);
    // The first retains the exact input; the second retains the stage the
    // first produced, so the references differ.
    expect(result.retainedOriginals[0]?.reference).toBe(result.originalReference);
    expect(result.retainedOriginals[1]?.reference).not.toBe(result.originalReference);
  });

  it("reports history separately from current retrievability", async () => {
    const store = new InMemoryContentStore({ maxEntries: 1 });
    const optimize = createOptimizer(
      [truncatingStrategy(), truncatingStrategy("truncate-2")],
      { storage: store },
    );
    const result = await optimize({ content: "a\nb", contentType: "log" });

    // Both writes happened, but the second evicted the original.
    expect(result.retainedOriginals).toHaveLength(2);
    expect(result.originalReference).toBeDefined();
    expect(result.originalRetained).toBe(false);
  });

  it("reports originalRetained false after aggregate capacity eviction", async () => {
    // The second retained stage is 92 bytes and the original is 3 bytes, so a
    // 94-byte aggregate cap accepts the stage but evicts the least-recently
    // used original while staying within the configured limit.
    const store = new InMemoryContentStore({ maxBytes: 94 });
    const optimize = createOptimizer(
      [truncatingStrategy(), truncatingStrategy("truncate-2")],
      { storage: store },
    );
    const result = await optimize({ content: "a\nb", contentType: "log" });

    expect(result.retainedOriginals).toHaveLength(2);
    expect(result.originalReference).toBeDefined();
    expect(result.originalRetained).toBe(false);
    expect(store.bytes).toBeLessThanOrEqual(94);
    // Confirm the evicted reference is really gone from the store.
    const reference = result.originalReference;
    expect(reference).toBeDefined();
    if (reference !== undefined) {
      expect(store.has(reference)).toBe(false);
    }
  });

  it("keeps a failed store write from discarding content", async () => {
    const failingStore = new InMemoryContentStore();
    failingStore.put = () => {
      throw new Error("disk full");
    };
    const optimize = createOptimizer([truncatingStrategy()], { storage: failingStore });
    const content = "a\nb";
    const result = await optimize({ content, contentType: "log" });
    // The strategy threw while retaining; it did not apply, so content is intact.
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
    expect(result.retainedOriginals).toEqual([]);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "retention-error", strategy: "truncate" }),
    );
  });

  it("contains a rejected promise from a storage-requiring strategy", async () => {
    const store = new InMemoryContentStore();
    const strategy: OptimizationStrategy = {
      metadata: defineStrategy({
        name: "async-fail",
        version: "0.0.1",
        description: "rejects",
        supportedContentTypes: ["log"],
        lossless: false,
        reversible: true,
        requiresStorage: true,
      }),
      apply: () => Promise.reject(new Error("boom")),
    };
    const result = await createOptimizer([strategy], { storage: store })({
      content: "a",
      contentType: "log",
    });
    expect(result.changed).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "strategy-error", strategy: "async-fail" }),
    );
  });
});

describe("retention: retain options", () => {
  it("lets a zero TTL override a finite store default", async () => {
    let current = 1_000;
    const store = new InMemoryContentStore({
      defaultTtlMs: 50,
      now: () => current,
    });
    const optimize = createOptimizer(
      [optionsRetainingStrategy("zero-ttl", { ttlMs: 0 })],
      {
        storage: store,
      },
    );
    const result = await optimize({ content: "abc", contentType: "log" });
    const reference = result.retainedOriginals[0]?.reference;
    if (reference === undefined) throw new Error("expected a retention record");

    expect(result.originalRetained).toBe(true);
    current += 10_000;
    expect(store.has(reference)).toBe(true);
  });

  it("lets a finite TTL override a zero store default", async () => {
    let current = 1_000;
    const store = new InMemoryContentStore({ now: () => current });
    const optimize = createOptimizer(
      [optionsRetainingStrategy("short-ttl", { ttlMs: 100 })],
      { storage: store },
    );
    const result = await optimize({ content: "abc", contentType: "log" });
    const reference = result.retainedOriginals[0]?.reference;
    if (reference === undefined) throw new Error("expected a retention record");

    current += 99;
    expect(store.has(reference)).toBe(true);
    current += 1;
    expect(store.has(reference)).toBe(false);
  });
});
