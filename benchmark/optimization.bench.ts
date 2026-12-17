/**
 * Token-aware optimization benchmark.
 *
 * Runs the deterministic fixture set through the built-in strategies with a
 * real token estimator and reports bytes, tokens, latency, and retrieval cost
 * for every case. Correctness failures abort the run with a non-zero exit.
 *
 * Usage:
 *   npx tsx benchmark/optimization.bench.ts [--model gpt-4o | --encoding o200k_base]
 *
 * Defaults to `--model gpt-4o` (o200k_base). Token counts come from one
 * tokenizer; counts from different tokenizers are never compared here.
 */
import { parseArgs } from "node:util";

import { createOpenAITokenEstimator } from "../src/tokenizers/openai.js";
import { createBenchmarkFixtures } from "./fixtures.js";
import { runBenchmarkSuite, type BenchmarkCaseResult } from "./harness.js";

const { values } = parseArgs({
  options: {
    model: { type: "string" },
    encoding: { type: "string" },
    repetitions: { type: "string" },
  },
  strict: true,
});

function resolveEstimator(): ReturnType<typeof createOpenAITokenEstimator> {
  if (values.model !== undefined && values.encoding !== undefined) {
    throw new Error("Pass either --model or --encoding, not both");
  }
  if (values.encoding !== undefined) {
    return createOpenAITokenEstimator({ encoding: values.encoding });
  }
  return createOpenAITokenEstimator({ model: values.model ?? "gpt-4o" });
}

function describeEncoding(encoding: string | undefined): string {
  return encoding ?? "(unspecified)";
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

interface Column {
  readonly header: string;
  readonly align: "left" | "right";
  readonly width: number;
  readonly cell: (row: BenchmarkCaseResult) => string;
}

function printTable(rows: readonly BenchmarkCaseResult[]): void {
  const columns: readonly Column[] = [
    { header: "case", align: "left", width: 28, cell: (r) => r.fixture.name },
    { header: "orig B", align: "right", width: 9, cell: (r) => String(r.originalBytes) },
    { header: "opt B", align: "right", width: 9, cell: (r) => String(r.optimizedBytes) },
    { header: "saved B", align: "right", width: 9, cell: (r) => String(r.bytesSaved) },
    { header: "B %", align: "right", width: 7, cell: (r) => pct(r.byteReductionRatio) },
    {
      header: "orig tok",
      align: "right",
      width: 9,
      cell: (r) => String(r.originalTokens),
    },
    {
      header: "opt tok",
      align: "right",
      width: 9,
      cell: (r) => String(r.optimizedTokens),
    },
    { header: "tok Δ", align: "right", width: 8, cell: (r) => String(r.tokensSaved) },
    {
      header: "tok %",
      align: "right",
      width: 7,
      cell: (r) => pct(r.tokenReductionRatio),
    },
    {
      header: "opt ms",
      align: "right",
      width: 8,
      cell: (r) => r.optimizationMs.toFixed(2),
    },
    {
      header: "retr ms",
      align: "right",
      width: 8,
      cell: (r) => (r.retrievalMs === undefined ? "-" : r.retrievalMs.toFixed(3)),
    },
    {
      header: "retained",
      align: "left",
      width: 8,
      cell: (r) => (r.originalRetained ? "yes" : "no"),
    },
    { header: "check", align: "left", width: 5, cell: (r) => r.correctness },
  ];

  const format = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => {
        const column = columns[index];
        const width = column?.width ?? 10;
        return column?.align === "right" ? cell.padStart(width) : cell.padEnd(width);
      })
      .join("  ");

  console.log(format(columns.map((column) => column.header)));
  console.log(format(columns.map((column) => "-".repeat(column.width))));
  for (const row of rows) {
    console.log(format(columns.map((column) => column.cell(row))));
  }
}

async function main(): Promise<void> {
  const estimator = resolveEstimator();
  const repetitions = values.repetitions === undefined ? 5 : Number(values.repetitions);
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    throw new Error("--repetitions must be a positive integer");
  }

  const sampleLine =
    "2026-01-15T08:00:00.000Z INFO worker-3 request_id=0f1e2d3c4b5a6978 polled queue depth=0 took=4ms";
  const sampleLog = Array.from({ length: 400 }, () => sampleLine).join("\n");
  const throughputStarted = performance.now();
  let throughputTokens = 0;
  for (let i = 0; i < 10; i += 1) {
    throughputTokens = estimator.estimate(sampleLog);
  }
  const throughputMs = performance.now() - throughputStarted;
  const throughputBytes = Buffer.byteLength(sampleLog, "utf8");

  const fixtures = createBenchmarkFixtures();
  const started = performance.now();
  const rows = await runBenchmarkSuite(fixtures, { estimator, repetitions });
  const wallMs = performance.now() - started;

  console.log("Skimroom optimization benchmark");
  console.log(
    `  node:             ${process.version} (${process.platform}/${process.arch})`,
  );
  console.log(`  estimator:        ${estimator.name}`);
  console.log(
    `  tokenizer:        ${estimator.metadata.tokenizer}@${estimator.metadata.tokenizerVersion}`,
  );
  console.log(
    `  model:            ${estimator.metadata.model ?? "(none; explicit encoding)"}`,
  );
  console.log(`  encoding:         ${describeEncoding(estimator.metadata.encoding)}`);
  console.log(
    `  counting scope:   ${estimator.metadata.scope} (text tokens only; not full request usage)`,
  );
  console.log(`  fixtures:         ${String(fixtures.length)}`);
  console.log(`  timed passes:     ${String(repetitions)} per fixture (median reported)`);
  console.log(
    `  tokenizer warm:   ${((throughputBytes * 10) / 1024 / (throughputMs / 1000)).toFixed(1)} KiB/s, ` +
      `${String(throughputTokens)} tokens per pass in ${throughputMs.toFixed(1)} ms for 10 passes of ${String(throughputBytes)} B`,
  );
  console.log("");

  printTable(rows);

  const changed = rows.filter((row) => row.changed);
  const unchanged = rows.filter((row) => !row.changed);
  const totals = changed.reduce(
    (acc, row) => ({
      originalBytes: acc.originalBytes + row.originalBytes,
      optimizedBytes: acc.optimizedBytes + row.optimizedBytes,
      originalTokens: acc.originalTokens + row.originalTokens,
      optimizedTokens: acc.optimizedTokens + row.optimizedTokens,
    }),
    { originalBytes: 0, optimizedBytes: 0, originalTokens: 0, optimizedTokens: 0 },
  );

  console.log("");
  console.log(
    `Changed fixtures:   ${String(changed.length)} (${changed.map((r) => r.fixture.name).join(", ")})`,
  );
  console.log(
    `Unchanged fixtures: ${String(unchanged.length)} (retained: ${String(unchanged.filter((r) => r.originalRetained).length)}, expected 0)`,
  );
  console.log(
    `Changed totals:     bytes ${String(totals.originalBytes)} -> ${String(totals.optimizedBytes)} (${pct(1 - totals.optimizedBytes / totals.originalBytes)}), ` +
      `tokens ${String(totals.originalTokens)} -> ${String(totals.optimizedTokens)} (${pct(1 - totals.optimizedTokens / totals.originalTokens)})`,
  );
  console.log(
    `All ${String(rows.length)} correctness checks passed. Wall time ${wallMs.toFixed(0)} ms.`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
