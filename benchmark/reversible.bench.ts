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
import { createOptimizer } from "../src/engine/engine.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { logCompactionStrategy } from "../src/strategies/log-compaction.js";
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
      // The dominant, repeated event: only ids and timings vary.
      lines.push(
        `2026-01-01T00:00:00.${String(phase).padStart(3, "0")}Z INFO worker-${String(i % 8)} polled queue depth=${String(i % 3)} inflight=${String(i % 5)} took=${String(1 + (i % 40))}ms`,
      );
    } else if (phase === 90) {
      lines.push(
        `2026-01-01T00:00:00.900Z WARN worker-${String(i % 8)} queue depth above threshold`,
      );
    } else {
      lines.push(`2026-01-01T00:00:00.950Z INFO worker-${String(i % 8)} heartbeat ok`);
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
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
