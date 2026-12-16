import { describe, expect, it } from "vitest";

import { createOptimizer } from "../src/engine/engine.js";
import {
  createLogCompactionStrategy,
  logCompactionStrategy,
} from "../src/strategies/log-compaction.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { retrieveOriginal } from "../src/storage/retrieval.js";

function sampleLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    lines.push(
      `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker polled queue depth=0`,
    );
  }
  return lines.join("\n");
}

describe("log-compaction: behaviour", () => {
  it("collapses a run of identical lines and retains the original", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = sampleLog();
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    expect(result.optimizedContent.length).toBeLessThan(content.length);
    expect(result.optimizedContent).toContain("identical lines omitted");
    expect(result.originalRetained).toBe(true);

    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });

  it("keeps the first and last lines of a run", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    // Realistic line length so collapsing still saves bytes and the result is
    // actually optimized, making the boundary assertions meaningful.
    const lines = Array.from(
      { length: 10 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker steady queue-depth=0 inflight=0 retries=0`,
    );
    const result = await optimize({ content: lines.join("\n"), contentType: "log" });
    expect(result.changed).toBe(true);
    expect(result.optimizedContent.startsWith(lines[0] ?? "")).toBe(true);
    expect(result.optimizedContent).toContain(lines[9] ?? "");
  });

  it("does not substitute the reference into input text", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const placeholder = `skimroom://v1/${"0".repeat(64)}`;
    const steady =
      "2026-01-01T00:00:00Z worker steady queue-depth=0 inflight=0 retries=0";
    const content = [
      ...Array.from({ length: 20 }, () => steady),
      `note ${placeholder}`,
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    // The input already contains the placeholder-shaped value; it must survive
    // verbatim, and only the footer may name the real reference.
    expect(result.optimizedContent).toContain(`note ${placeholder}`);
    expect(result.optimizedContent).toContain(
      `full original retained at ${result.originalReference ?? ""}`,
    );
  });

  it("never collapses lines that hint at diagnostics", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from({ length: 6 }, () => "ERROR something went wrong").join(
      "\n",
    );
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("does not reorder or merge non-adjacent lines", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = ["a", "b", "a", "b", "a"].join("\n");
    const result = await optimize({ content, contentType: "log" });
    // Runs are too short (min 3) and non-adjacent, so nothing collapses.
    expect(result.changed).toBe(false);
  });

  it("leaves content with no runs unchanged and retains nothing", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = ["start", "middle", "end"].join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.originalRetained).toBe(false);
    expect(store.size).toBe(0);
  });

  it("is skipped without a store", async () => {
    const optimize = createOptimizer([logCompactionStrategy]);
    const result = await optimize({ content: sampleLog(), contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "log-compaction", reason: "storage-unavailable" }),
    );
  });

  it("honours a custom minimum run length", async () => {
    const store = new InMemoryContentStore();
    const strategy = createLogCompactionStrategy({ minRun: 2 });
    const optimize = createOptimizer([strategy], { storage: store });
    // Realistic line length so the marker and reference are still a net saving.
    const line =
      "2026-01-01T00:00:00Z worker heartbeats healthy queue-depth=0 inflight=0 retries=0";
    const content = Array.from({ length: 5 }, () => line).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);
  });

  it("composes with JSON compaction without interfering", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([jsonCompactionStrategy, logCompactionStrategy], {
      storage: store,
    });
    const result = await optimize({ content: sampleLog(), contentType: "log" });
    // JSON compaction does not support logs, log compaction does.
    expect(result.skippedStrategies).toContainEqual(
      expect.objectContaining({ name: "json-compaction" }),
    );
    expect(result.appliedStrategies.map((entry) => entry.name)).toContain(
      "log-compaction",
    );
  });

  it("always keeps the output smaller than the input", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const result = await optimize({ content: sampleLog(), contentType: "log" });
    expect(result.statistics.optimizedBytes).toBeLessThan(
      result.statistics.originalBytes,
    );
    expect(result.statistics.bytesSaved).toBe(
      result.statistics.originalBytes - result.statistics.optimizedBytes,
    );
  });
});

describe("log-compaction: structural masking", () => {
  it("collapses lines that differ only by volatile numbers", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from(
      { length: 20 },
      (_, i) =>
        `req id=${String(i)} method=GET path=/api/latency status=200 latency=${String(10 + i)}ms bytes=1024`,
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(true);
  });

  it("keeps distinct structural lines separate", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const steady =
      "2026-01-01T00:00:00Z connect keepalive ping acknowledged by upstream peer";
    const content = [
      ...Array.from({ length: 20 }, () => steady),
      "2026-01-01T00:00:05Z write failed on socket because the receiver closed it",
      "2026-01-01T00:00:06Z shutdown requested",
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);
    expect(result.optimizedContent).toContain(
      "write failed on socket because the receiver closed it",
    );
  });
});
