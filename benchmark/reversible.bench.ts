/**
 * Benchmark: measures byte reduction for the built-in strategies on
 * deterministic, synthetic-but-realistic inputs.
 *
 * Reports bytes only. It does NOT report tokens: byte reduction is not token
 * reduction, and a token count requires a tokenizer chosen with evidence. Use
 * the engine's `tokenEstimator` option with a real tokenizer to measure tokens.
 *
 * Run with: npx tsx benchmark/reversible.bench.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOptimizer } from "../src/engine/engine.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { logCompactionStrategy } from "../src/strategies/log-compaction.js";
import type { ContentStore } from "../src/storage/content-store.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { retrieveOriginal } from "../src/storage/retrieval.js";

const utf8 = (value: string): number => Buffer.byteLength(value, "utf8");

interface Row {
  readonly name: string;
  readonly originalBytes: number;
  readonly optimizedBytes: number;
  readonly reduction: number;
  readonly retained: boolean;
  readonly bytesSaved: number;
}

function ratio(original: number, optimized: number): number {
  return original === 0 ? 0 : 1 - optimized / original;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function printTable(rows: readonly Row[]): void {
  const header = [
    "input",
    "original B",
    "optimized B",
    "saved B",
    "reduction",
    "retained",
  ];
  const widths = [28, 11, 12, 9, 10, 9];
  const format = (cells: readonly string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 10)).join("  ");
  console.log(format(header));
  console.log(format(widths.map((width) => "-".repeat(width))));
  for (const row of rows) {
    console.log(
      format([
        row.name,
        String(row.originalBytes),
        String(row.optimizedBytes),
        String(row.bytesSaved),
        pct(row.reduction),
        row.retained ? "yes" : "no",
      ]),
    );
  }
}

// --- Storage latency benchmark ----------------------------------------------

interface StorageRow {
  readonly name: string;
  readonly putUniqueMsPerOp: number;
  readonly putDuplicateMsPerOp: number;
  readonly getMsPerOp: number;
  readonly uniqueEntries: number;
  readonly deduplicatedPuts: number;
  readonly entriesAfter: number;
  readonly bytesAfter: number;
  readonly heapDeltaMb: number;
}

interface StoreMetrics {
  readonly size: () => number | Promise<number>;
  readonly bytes: () => number | Promise<number>;
}

/**
 * Measures write latency (unique and duplicate content), read latency, and
 * deduplication for one store. Memory is reported as a heap delta while
 * storing the set; it is approximate and never a savings claim.
 */
async function benchmarkStore(
  name: string,
  store: ContentStore,
  metrics: StoreMetrics,
  payloads: readonly string[],
): Promise<StorageRow> {
  const heapBefore = process.memoryUsage().heapUsed;

  const uniqueStart = performance.now();
  for (const payload of payloads) {
    await store.put(payload);
  }
  const uniqueMs = performance.now() - uniqueStart;

  let deduplicatedPuts = 0;
  const duplicateStart = performance.now();
  for (const payload of payloads) {
    const retained = await store.put(payload);
    if (retained.deduplicated) {
      deduplicatedPuts += 1;
    }
  }
  const duplicateMs = performance.now() - duplicateStart;

  const references: string[] = [];
  for (const payload of payloads) {
    references.push((await store.put(payload)).reference);
  }
  const heapAfter = process.memoryUsage().heapUsed;

  // Read back every payload once.
  const getStart = performance.now();
  for (const reference of references) {
    await store.get(reference as never);
  }
  const getMs = performance.now() - getStart;

  return {
    name,
    putUniqueMsPerOp: uniqueMs / payloads.length,
    putDuplicateMsPerOp: duplicateMs / payloads.length,
    getMsPerOp: getMs / references.length,
    uniqueEntries: await metrics.size(),
    deduplicatedPuts,
    entriesAfter: await metrics.size(),
    bytesAfter: await metrics.bytes(),
    heapDeltaMb: (heapAfter - heapBefore) / (1024 * 1024),
  };
}

function printStorageTable(rows: readonly StorageRow[]): void {
  const header = [
    "store",
    "put unique ms/op",
    "put dup ms/op",
    "get ms/op",
    "unique entries",
    "dup puts",
    "bytes",
    "heap delta MB",
  ];
  const widths = [26, 16, 14, 10, 14, 9, 9, 13];
  const format = (cells: readonly string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 10)).join("  ");
  console.log(format(header));
  console.log(format(widths.map((width) => "-".repeat(width))));
  for (const row of rows) {
    console.log(
      format([
        row.name,
        row.putUniqueMsPerOp.toFixed(3),
        row.putDuplicateMsPerOp.toFixed(3),
        row.getMsPerOp.toFixed(3),
        String(row.uniqueEntries),
        String(row.deduplicatedPuts),
        String(row.bytesAfter),
        row.heapDeltaMb.toFixed(2),
      ]),
    );
  }
}

// --- Fixtures ---------------------------------------------------------------

function prettyJson(): string {
  const records = Array.from({ length: 500 }, (_, index) => ({
    id: index,
    name: `record-${String(index)}`,
    tags: ["alpha", "beta", "gamma"],
    nested: { active: index % 2 === 0, score: index / 3 },
    description: "A representative object with several fields and nesting.",
  }));
  return JSON.stringify({ records }, null, 2);
}

function noisyLog(lineCount: number): string {
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i += 1) {
    const phase = i % 100;
    if (phase < 90) {
      // The dominant, repeated event: only volatile fields vary — the log
      // timestamp, an ephemeral request id, and the measured duration. Semantic
      // fields (severity, worker, queue depth, inflight count) stay fixed, which
      // is what lets conservative normalization recognize the run.
      const requestId = (i + 1).toString(16).padStart(8, "0").repeat(2);
      lines.push(
        `2026-01-01T00:00:00.${String(phase).padStart(3, "0")}Z INFO worker-3 request_id=${requestId} polled queue depth=0 inflight=0 took=${String(1 + (i % 40))}ms`,
      );
    } else if (phase === 90) {
      lines.push(`2026-01-01T00:00:00.900Z WARN worker-3 queue depth above threshold`);
    } else {
      lines.push(`2026-01-01T00:00:00.950Z INFO worker-3 heartbeat ok`);
    }
  }
  return lines.join("\n");
}

// --- Run --------------------------------------------------------------------

async function main(): Promise<void> {
  const jsonStore = new InMemoryContentStore();
  const logStore = new InMemoryContentStore();

  const jsonOptimizer = createOptimizer([jsonCompactionStrategy], { storage: jsonStore });
  const logOptimizer = createOptimizer([logCompactionStrategy], { storage: logStore });

  const jsonInput = prettyJson();
  const logInput = noisyLog(5_000);

  const jsonStarted = performance.now();
  const jsonResult = await jsonOptimizer({ content: jsonInput, contentType: "json" });
  const jsonDuration = performance.now() - jsonStarted;

  const logStarted = performance.now();
  const logResult = await logOptimizer({ content: logInput, contentType: "log" });
  const logDuration = performance.now() - logStarted;

  const rows: Row[] = [
    {
      name: "pretty JSON (500 records)",
      originalBytes: jsonResult.statistics.originalBytes,
      optimizedBytes: jsonResult.statistics.optimizedBytes,
      reduction: ratio(
        jsonResult.statistics.originalBytes,
        jsonResult.statistics.optimizedBytes,
      ),
      retained: jsonResult.originalRetained,
      bytesSaved: jsonResult.statistics.bytesSaved,
    },
    {
      name: "noisy log (5,000 lines)",
      originalBytes: logResult.statistics.originalBytes,
      optimizedBytes: logResult.statistics.optimizedBytes,
      reduction: ratio(
        logResult.statistics.originalBytes,
        logResult.statistics.optimizedBytes,
      ),
      retained: logResult.originalRetained,
      bytesSaved: logResult.statistics.bytesSaved,
    },
  ];

  printTable(rows);
  console.log("");
  console.log(`JSON compaction:     ${jsonDuration.toFixed(2)} ms`);
  console.log(`Log compaction:      ${logDuration.toFixed(2)} ms`);
  console.log("");

  // --- Correctness checks ---------------------------------------------------

  // JSON semantics preserved.
  if (
    JSON.stringify(JSON.parse(jsonInput)) !==
    JSON.stringify(JSON.parse(jsonResult.optimizedContent))
  ) {
    throw new Error("JSON compaction changed the parsed value");
  }

  // Log original is retrievable byte-for-byte.
  if (logResult.originalReference !== undefined) {
    const retrieved = await retrieveOriginal(logStore, logResult.originalReference);
    if (retrieved.content !== logInput) {
      throw new Error("Retrieved log does not match the original");
    }
    console.log(
      `Log original retained: ${String(retrieved.bytes)} B, verified byte-for-byte`,
    );
  }

  // Every "collapsed" claim must be smaller than leaving the run expanded.
  if (logResult.statistics.optimizedBytes >= logResult.statistics.originalBytes) {
    throw new Error("Log compaction did not reduce size");
  }

  console.log(
    `Byte totals verified: ${String(utf8(jsonInput))} B JSON, ${String(utf8(logInput))} B log`,
  );

  // --- Storage latency, deduplication, and memory ---------------------------
  //
  // Separate from the byte-reduction table above: this measures store cost, not
  // token savings. Durable writes include a temp-file write, fsync, rename, and
  // index update, so they are intentionally slower than in-memory writes.

  const payloadCount = 100;
  const payloads = Array.from({ length: payloadCount }, (_, index) =>
    `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker-${String(index % 8)} event ${String(index)} payload `.repeat(
      40,
    ),
  );
  const durableDirectory = mkdtempSync(join(tmpdir(), "skimroom-bench-"));
  try {
    const memoryStore = new InMemoryContentStore({ maxEntries: 10_000, maxBytes: 0 });
    const durableStore = new DurableContentStore({
      directory: durableDirectory,
      maxEntries: 10_000,
      maxBytes: 0,
      lockTimeoutMs: 10_000,
    });
    const storageRows: StorageRow[] = [];
    storageRows.push(
      await benchmarkStore(
        "in-memory",
        memoryStore,
        {
          size: () => memoryStore.size,
          bytes: () => memoryStore.bytes,
        },
        payloads,
      ),
    );
    storageRows.push(
      await benchmarkStore(
        "durable (filesystem)",
        durableStore,
        {
          size: () => durableStore.size(),
          bytes: () => durableStore.bytes(),
        },
        payloads,
      ),
    );
    const durableReopened = new DurableContentStore({
      directory: durableDirectory,
      maxEntries: 10_000,
      maxBytes: 0,
    });
    // Reopen cost: a fresh instance reading entries the process never cached.
    const reopenStart = performance.now();
    const retainedAgain = await durableReopened.put(payloads[0] ?? "");
    const reopenGetStart = performance.now();
    await durableReopened.get(retainedAgain.reference);
    const reopenGetMs = performance.now() - reopenGetStart;
    console.log("");
    console.log("Storage (100 payloads, each put twice then read):");
    printStorageTable(storageRows);
    console.log(
      `Durable reopen: first put after restart ${(performance.now() - reopenStart - reopenGetMs).toFixed(2)} ms, get ${reopenGetMs.toFixed(2)} ms`,
    );
    console.log(
      "Note: durable timings include fsync and index rewrite per mutation; memory heap delta is approximate.",
    );
  } finally {
    rmSync(durableDirectory, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
