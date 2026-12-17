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

describe("log-compaction: conservative normalization", () => {
  it("collapses lines that differ only in timestamps and timing fields", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from(
      { length: 20 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker polled queue depth=0 latency=${String(10 + i)}ms`,
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(true);
  });

  it("collapses lines that differ only in ephemeral request ids", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from(
      { length: 20 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, "0")}Z request_id=550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, "0")} handled by the gateway`,
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(true);
  });

  it("leaves unrecognized identifier shapes intact", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from(
      { length: 20 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, "0")}Z request_id=req-${String(i).padStart(4, "0")} handled by the gateway`,
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.originalRetained).toBe(false);
  });

  it("never treats different severity values as equivalent", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = [
      "2026-01-01T00:00:00Z INFO request finished path=/health",
      "2026-01-01T00:00:01Z DEBUG request finished path=/health",
      "2026-01-01T00:00:02Z INFO request finished path=/health",
      "2026-01-01T00:00:03Z INFO request finished path=/health",
      "2026-01-01T00:00:04Z INFO request finished path=/health",
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.optimizedContent).toContain("DEBUG request finished path=/health");
  });

  it("never treats different HTTP status codes as equivalent", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = [
      "GET /checkout status=200 latency=12ms",
      "GET /checkout status=500 latency=900ms",
      "GET /checkout status=200 latency=13ms",
      "GET /checkout status=200 latency=14ms",
      "GET /checkout status=200 latency=15ms",
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("never treats different counters as equivalent", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from(
      { length: 10 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker retries=${String(i)} depth=${String(i)}`,
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("never treats different exit codes as equivalent", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = [
      "2026-01-01T00:00:00Z child process exit code 0 finished",
      "2026-01-01T00:00:01Z child process exit code 2 finished",
      "2026-01-01T00:00:02Z child process exit code 0 finished",
      "2026-01-01T00:00:03Z child process exit code 0 finished",
      "2026-01-01T00:00:04Z child process exit code 0 finished",
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });
    // Exit code 2 is a non-zero exit, which is diagnostic and must survive.
    expect(result.optimizedContent).toContain("exit code 2 finished");
  });

  it("never collapses diagnostic or error lines", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = [
      ...Array.from(
        { length: 4 },
        (_, i) => `2026-01-01T00:00:0${String(i)}Z INFO request finished status=500`,
      ),
      ...Array.from(
        { length: 4 },
        (_, i) => `2026-01-01T00:00:0${String(i)}Z ERROR request failed reason=timeout`,
      ),
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("does not collapse differing stack frames", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = [
      "2026-01-01T00:00:00Z INFO request started",
      "    at handler (/app/server.js:10:5)",
      "    at handler (/app/server.js:11:5)",
      "    at handler (/app/server.js:12:5)",
      "    at handler (/app/server.js:13:5)",
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });
    // Stack frames are diagnostic and preserved verbatim.
    expect(result.optimizedContent).toContain("at handler (/app/server.js:10:5)");
    expect(result.optimizedContent).toContain("at handler (/app/server.js:13:5)");
  });

  it("keeps structurally distinct lines separate", async () => {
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
