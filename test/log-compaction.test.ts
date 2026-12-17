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

  it("reports its strategy identity and version", () => {
    expect(logCompactionStrategy.metadata).toMatchObject({
      name: "log-compaction",
      version: "1.2.0",
      reversible: true,
      requiresStorage: true,
      supportedContentTypes: ["log"],
    });
  });
});

const pad2 = (value: number): string => String(value).padStart(2, "0");
const isoSecond = (i: number): string => `2026-01-01T00:00:${pad2(i)}Z`;
const uuidFor = (i: number): string =>
  `550e8400-e29b-41d4-a716-44665544${pad2(i)}${pad2(i)}`;
const hexFor = (i: number): string => (100 + i).toString(16).padStart(8, "0");
function linesOf(count: number, build: (i: number) => string): string {
  return Array.from({ length: count }, (_, i) => build(i)).join("\n");
}

describe("log-compaction: structured JSON logs", () => {
  it("collapses repeated JSON records that differ only in volatile fields", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) =>
      JSON.stringify({
        ts: isoSecond(i),
        level: "info",
        status: 200,
        latency_ms: 10 + i,
        request_id: uuidFor(i),
        msg: "request completed ok",
      }),
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    expect(result.optimizedContent).toContain("identical lines omitted");
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });

  it("normalizes volatile fields inside nested JSON objects", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) =>
      JSON.stringify({
        ts: isoSecond(i),
        msg: "request ok",
        http: { method: "GET", path: "/api/v1/orders", status: 200 },
        meta: { request_id: uuidFor(i), took_ms: i },
      }),
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });

  it("never treats JSON records with different statuses as equivalent", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) =>
      JSON.stringify({
        ts: isoSecond(i),
        level: "info",
        status: i % 2 === 0 ? 200 : 201,
        latency_ms: 10 + i,
        request_id: uuidFor(i),
        msg: "request completed ok",
      }),
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it.each([500, 404, 429])(
    "never collapses repeated JSON records carrying status %i",
    async (status) => {
      const store = new InMemoryContentStore();
      const optimize = createOptimizer([logCompactionStrategy], { storage: store });
      const content = linesOf(20, (i) =>
        JSON.stringify({
          ts: isoSecond(i),
          level: "info",
          status,
          request_id: uuidFor(i),
          msg: "upstream returned an error",
        }),
      );
      const result = await optimize({ content, contentType: "log" });
      expect(result.changed).toBe(false);
      expect(result.optimizedContent).toBe(content);
    },
  );

  it("preserves JSON records with a string failure status", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) =>
      JSON.stringify({
        ts: isoSecond(i),
        level: "info",
        status: "503",
        request_id: uuidFor(i),
        msg: "upstream returned an error",
      }),
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("preserves JSON records with non-zero exit codes", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    for (const exitCode of [1, 10, 137]) {
      const content = linesOf(20, (i) =>
        JSON.stringify({
          ts: isoSecond(i),
          msg: "worker finished",
          request_id: uuidFor(i),
          exit_code: exitCode,
        }),
      );
      const result = await optimize({ content, contentType: "log" });
      expect(result.changed, `exit_code ${String(exitCode)}`).toBe(false);
      expect(result.optimizedContent).toBe(content);
    }
  });

  it("collapses JSON records whose exit code is zero", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) =>
      JSON.stringify({
        ts: isoSecond(i),
        msg: "worker finished",
        request_id: uuidFor(i),
        exit_code: 0,
      }),
    );
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);
  });

  it("never collapses JSON records that differ in meaningful numeric fields", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) =>
      JSON.stringify({
        ts: isoSecond(i),
        event: "batch.flushed",
        records: 10 + i,
        shard: 1 + (i % 3),
      }),
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });
});

describe("log-compaction: stack traces and diagnostics", () => {
  it("preserves repeated JavaScript stack frames", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = [
      "2026-01-01T00:00:00Z ERROR handler failed while rendering request",
      ...Array.from({ length: 12 }, () => "    at handler (/app/server.js:10:5)"),
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("preserves repeated Python tracebacks", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = Array.from(
      { length: 8 },
      (_, i) =>
        `2026-01-01T00:00:0${String(i)}Z ERROR billing failed to settle batch\n` +
        "Traceback (most recent call last):\n" +
        '  File "/srv/billing/settle.py", line 64, in <genexpr>\n' +
        "    return tx.amount\n" +
        "AttributeError: 'NoneType' object has no attribute 'amount'",
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("preserves repeated Go goroutine traces", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const trace = [
      "goroutine 24 [running]:",
      "main.handleRequest(0xc0001a2000)",
      "\t/srv/app/server.go:142 +0x1d",
      "net/http.HandlerFunc.ServeHTTP(0x0, 0x0)",
      "\t/usr/local/go/src/net/http/server.go:2136 +0x29",
    ];
    const content = Array.from({ length: 8 }, () => trace.join("\n")).join("\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("preserves repeated Ruby stack frames", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, () => "from /srv/app/lib/order.rb:12:in `run'");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it.each([
    "TypeError: cannot read properties of undefined",
    "ValueError: invalid literal for int()",
    "AssertionError: expected 1 to equal 2",
    "NullPointerException at com.example.App.run",
  ])("preserves repeated exception line %s", async (exception) => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) => `${isoSecond(i)} ${exception}`);
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it.each([
    "WARN queue depth above threshold depth=12",
    "ERROR request failed reason=timeout",
    "FATAL worker terminated unexpectedly",
    "CRITICAL database unavailable",
    "panic: runtime error: index out of range [4] with length 4",
    "Traceback (most recent call last):",
    "assertion failed: expected 1 to equal 2",
    "health probe failed for dependency database",
    "unhandled exception while handling the request",
  ])("never collapses repeated diagnostic line %s", async (line) => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) => `${isoSecond(i)} ${line}`);
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("never collapses repeated lines with non-zero exit codes", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const forms = [
      "worker finished with exit code 2 after draining the queue",
      "worker finished with exit code 10 after draining the queue",
      "worker finished with exit=2 after draining the queue",
      "worker finished with exit status 1 after draining the queue",
      "child process exit_status=137 while handling the job",
      "worker finished with exit code: 2 after draining the queue",
      "worker crashed with non-zero exit code 137",
    ];
    for (const form of forms) {
      const content = linesOf(20, (i) => `${isoSecond(i)} ${form}`);
      const result = await optimize({ content, contentType: "log" });
      expect(result.changed, form).toBe(false);
      expect(result.optimizedContent).toBe(content);
    }
  });

  it("collapses repeated lines with a zero exit code", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    for (const form of [
      "worker finished with exit code 0 after draining the queue",
      "worker finished with exit=0 after draining the queue",
      "worker finished with exit 0 after draining the queue",
    ]) {
      const content = linesOf(20, (i) => `${isoSecond(i)} ${form}`);
      const result = await optimize({ content, contentType: "log" });
      expect(result.changed, form).toBe(true);
    }
  });

  it.each([
    "upstream returned HTTP/1.1 502 from gateway",
    "upstream returned HTTP/2 503 from gateway",
    "upstream returned HTTP/1.0 404 from gateway",
    "upstream replied status=503 to the request",
    "upstream replied status_code=503 to the request",
    "upstream replied http_status: 429 to the request",
    'upstream replied "status":500 to the request',
  ])("never collapses repeated failure line %s", async (line) => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(20, (i) => `${isoSecond(i)} ${line}`);
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("breaks runs around diagnostic lines and keeps both sides compressed", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const steady = (i: number): string =>
      `${isoSecond(i)} worker heartbeat healthy queue-depth=0 inflight=0`;
    const content = [
      ...Array.from({ length: 6 }, (_, i) => steady(i)),
      "2026-01-01T00:00:10Z WARN queue depth above threshold",
      ...Array.from({ length: 6 }, (_, i) => steady(11 + i)),
    ].join("\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    const markers = result.optimizedContent
      .split("\n")
      .filter((line) => line.startsWith("[skimroom:") && line.includes("omitted"));
    expect(markers).toEqual([
      "[skimroom: 4 of 6 identical lines omitted]",
      "[skimroom: 4 of 6 identical lines omitted]",
    ]);
    expect(result.optimizedContent).toContain(
      "2026-01-01T00:00:10Z WARN queue depth above threshold",
    );
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });
});

describe("log-compaction: CRLF handling", () => {
  it("collapses CRLF logs into LF output and retains the exact CRLF original", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const lines = Array.from(
      { length: 20 },
      (_, i) => `${isoSecond(i)} worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    const content = lines.join("\r\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    expect(result.optimizedContent).not.toContain("\r");
    expect(result.optimizedContent.startsWith(lines[0] ?? "")).toBe(true);
    expect(result.optimizedContent).toContain(lines[19] ?? "");
    expect(result.optimizedContent).toContain(
      "[skimroom: 18 of 20 identical lines omitted]",
    );
    expect(result.statistics.optimizedBytes).toBeLessThan(
      result.statistics.originalBytes,
    );

    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
    expect(retrieved.content).toContain("\r\n");
  });

  it("handles mixed LF and CRLF line endings without losing the original", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const mixed = Array.from({ length: 20 }, (_, i) => {
      const line = `${isoSecond(i)} worker heartbeat healthy queue-depth=0 inflight=0`;
      return i % 2 === 0 ? `${line}\r\n` : `${line}\n`;
    }).join("");
    const result = await optimize({ content: mixed, contentType: "log" });

    expect(result.changed).toBe(true);
    expect(result.optimizedContent).not.toContain("\r");
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(mixed);
  });
});

describe("log-compaction: large log inputs", () => {
  it("collapses a single huge run and keeps the original retrievable", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const lineCount = 10_000;
    const content = linesOf(
      lineCount,
      (i) =>
        `2026-01-01T00:00:${pad2(i % 60)}Z worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    const outputLines = result.optimizedContent.split("\n");
    expect(outputLines).toHaveLength(4);
    expect(outputLines[1]).toBe(
      `[skimroom: ${String(lineCount - 2)} of ${String(lineCount)} identical lines omitted]`,
    );
    expect(outputLines[3]).toBe(
      `[skimroom: full original retained at ${result.originalReference ?? ""}]`,
    );
    expect(result.statistics.bytesSaved).toBeGreaterThan(
      result.statistics.originalBytes * 0.9,
    );
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });

  it("collapses many runs in a large log while preserving every diagnostic line", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const lines: string[] = [];
    const warnings: string[] = [];
    for (let block = 0; block < 50; block += 1) {
      for (let i = 0; i < 300; i += 1) {
        lines.push(
          `${isoSecond((block + i) % 60)} INFO worker-${String(block % 4)} request_id=${hexFor((block * 7 + i) % 90)} polled queue depth=0 took=${String(3 + (i % 5))}ms`,
        );
      }
      const warning = `${isoSecond(block % 60)} WARN worker-${String(block % 4)} batch ${String(block)} slower than expected`;
      warnings.push(warning);
      lines.push(warning);
    }
    const content = lines.join("\n");
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    const outputLines = result.optimizedContent.split("\n");
    const omittedMarkers = outputLines.filter(
      (line) => line.startsWith("[skimroom:") && line.includes("omitted"),
    );
    expect(omittedMarkers).toHaveLength(50);
    for (const warning of warnings) {
      expect(outputLines).toContain(warning);
    }
    expect(result.statistics.optimizedBytes).toBeLessThan(
      result.statistics.originalBytes * 0.5,
    );
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });
});

describe("log-compaction: volatile-field normalization", () => {
  it("masks epoch seconds and epoch milliseconds but not ambiguous digit lengths", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });

    const seconds = linesOf(
      20,
      (i) =>
        `ts=${String(1_700_000_000 + i)} worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    expect((await optimize({ content: seconds, contentType: "log" })).changed).toBe(true);

    const millis = linesOf(
      20,
      (i) =>
        `timestamp=${String(1_700_000_000_000 + i)} worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    expect((await optimize({ content: millis, contentType: "log" })).changed).toBe(true);

    // 11 and 12 digit values are left alone rather than guessed.
    const eleven = linesOf(
      20,
      (i) =>
        `ts=${String(17_000_000_000 + i)} worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    expect((await optimize({ content: eleven, contentType: "log" })).changed).toBe(false);

    const twelve = linesOf(
      20,
      (i) =>
        `ts=${String(170_000_000_000 + i)} worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    expect((await optimize({ content: twelve, contentType: "log" })).changed).toBe(false);
  });

  it("masks bracketed, time-only, and offset timestamp prefixes", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const variants = [
      (i: number) =>
        `[2026-01-01T00:00:${pad2(i)}Z] worker heartbeat healthy queue-depth=0 inflight=0`,
      (i: number) =>
        `12:00:${pad2(i)}.123 worker heartbeat healthy queue-depth=0 inflight=0`,
      (i: number) =>
        `2026-01-01 00:00:${pad2(i)}.123+02:00 worker heartbeat healthy queue-depth=0 inflight=0`,
      (i: number) =>
        `2026-01-01T00:00:${pad2(i)},456Z worker heartbeat healthy queue-depth=0 inflight=0`,
    ];
    for (const build of variants) {
      const result = await optimize({
        content: linesOf(20, build),
        contentType: "log",
      });
      expect(result.changed, build(0)).toBe(true);
    }
  });

  it("masks timing fields only when the value is a duration", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });

    const duration = linesOf(
      20,
      (i) =>
        `${isoSecond(i)} request done took=${String(i)}ms elapsed_ms=${String(i)}.5 response_time=${String(i)}s processing_time=${String(i)}ns cost_ms=${String(i)}`,
    );
    expect((await optimize({ content: duration, contentType: "log" })).changed).toBe(
      true,
    );

    const nonDuration = linesOf(
      20,
      (i) =>
        `${isoSecond(i)} request done took=unknown${String(i)} latency=fast${String(i)}`,
    );
    expect((await optimize({ content: nonDuration, contentType: "log" })).changed).toBe(
      false,
    );

    const unknownKey = linesOf(
      20,
      (i) =>
        `${isoSecond(i)} request done took_milliseconds=${String(i)}ms wait=${String(i)}ms`,
    );
    expect((await optimize({ content: unknownKey, contentType: "log" })).changed).toBe(
      false,
    );
  });

  it.each([
    "trace_id",
    "traceid",
    "trace.id",
    "request_id",
    "requestid",
    "request.id",
    "req_id",
    "reqid",
    "span_id",
    "spanid",
    "span.id",
    "session_id",
    "sessionid",
    "session.id",
    "correlation_id",
    "correlationid",
    "correlation.id",
  ])("masks UUID/hex values under ephemeral id key %s", async (key) => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(
      20,
      (i) => `${isoSecond(i)} ${key}=${uuidFor(i)} handled by the gateway`,
    );
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(true);

    const hex = linesOf(
      20,
      (i) => `${isoSecond(i)} ${key}=${hexFor(i)}${hexFor(i + 1)} handled by the gateway`,
    );
    expect((await optimize({ content: hex, contentType: "log" })).changed).toBe(true);
  });

  it("masks quoted and upper-cased ephemeral id fields", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });

    const quoted = linesOf(
      20,
      (i) => `${isoSecond(i)} request_id="${uuidFor(i)}" handled by the gateway`,
    );
    expect((await optimize({ content: quoted, contentType: "log" })).changed).toBe(true);

    const upper = linesOf(
      20,
      (i) => `${isoSecond(i)} TRACE_ID=${uuidFor(i)} handled by the gateway`,
    );
    expect((await optimize({ content: upper, contentType: "log" })).changed).toBe(true);
  });

  it("does not mask meaningful or unknown identifiers", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });

    const meaningful = linesOf(
      20,
      (i) =>
        `${isoSecond(i)} request_id=${uuidFor(i)} user_id=user-${String(i)} handled by the gateway`,
    );
    expect((await optimize({ content: meaningful, contentType: "log" })).changed).toBe(
      false,
    );

    const unknownKey = linesOf(
      20,
      (i) =>
        `${isoSecond(i)} order_id=${hexFor(i)}${hexFor(i + 1)} handled by the gateway`,
    );
    expect((await optimize({ content: unknownKey, contentType: "log" })).changed).toBe(
      false,
    );
  });

  it("masks hex memory addresses only under address keys", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });

    for (const key of ["addr", "address", "ptr", "pointer"]) {
      const content = linesOf(
        20,
        (i) =>
          `${isoSecond(i)} allocator freed block ${key}=0x${hexFor(i)}${hexFor(i + 1)} size=64`,
      );
      const result = await optimize({ content, contentType: "log" });
      expect(result.changed, key).toBe(true);
    }

    const nonHex = linesOf(
      20,
      (i) => `${isoSecond(i)} allocator freed block ptr=page${String(i)} size=64`,
    );
    expect((await optimize({ content: nonHex, contentType: "log" })).changed).toBe(false);
  });

  it("leaves bracket-suffixed timing values intact instead of masking a prefix", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(
      20,
      (i) => `${isoSecond(i)} request done latency=${String(10 + (i % 2) * 10)}[queued]`,
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("does not start a field match at a closing bracket inside a message value", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(
      20,
      (i) => `${isoSecond(i)} note=done]latency=${String(10 + i)}ms worker finished`,
    );
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });

  it("does not mask date-only or unrecognized timestamp values", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], { storage: store });
    const content = linesOf(
      20,
      (i) =>
        `date=2026-01-${pad2((i % 9) + 1)} worker heartbeat healthy queue-depth=0 inflight=0`,
    );
    const result = await optimize({ content, contentType: "log" });
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(content);
  });
});
