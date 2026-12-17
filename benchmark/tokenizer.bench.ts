/**
 * Tokenizer performance benchmark.
 *
 * Measures the optional OpenAI-compatible token estimator's real costs:
 * - cold initialization in a fresh process for every supported encoding
 *   (module import, first encoder load, cached estimator creation, memory);
 * - warm tokenization throughput on representative text, JSON, logs, code,
 *   and multilingual content;
 * - large-input tokenization from 10 KiB to 4 MiB;
 * - per-encoding tokenization speed on one mixed sample;
 * - token-estimation overhead inside the optimizer compared with running the
 *   same optimization without an estimator.
 *
 * Every count comes from a single encoding for that row. Counts from different
 * encodings are not interchangeable and are never compared here.
 *
 * Usage:
 *   npx tsx benchmark/tokenizer.bench.ts [--passes 10]
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { createOptimizer } from "../src/engine/engine.js";
import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { logCompactionStrategy } from "../src/strategies/log-compaction.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import {
  SUPPORTED_ENCODINGS,
  createOpenAITokenEstimator,
  type OpenAITokenEstimator,
  type SupportedEncoding,
} from "../src/tokenizers/openai.js";
import { createBenchmarkFixtures, type BenchmarkFixture } from "./fixtures.js";

const { values } = parseArgs({
  options: {
    passes: { type: "string" },
  },
  strict: true,
});

const DEFAULT_PASSES = 10;
const ROOT_DIRECTORY = fileURLToPath(new URL("..", import.meta.url));
const ROOT_ENTRY_URL = pathToFileURL(
  fileURLToPath(new URL("../src/index.ts", import.meta.url)),
).href;
const TOKENIZER_ENTRY_URL = pathToFileURL(
  fileURLToPath(new URL("../src/tokenizers/openai.ts", import.meta.url)),
).href;

function parsePasses(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PASSES;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("--passes must be a positive integer");
  }
  return value;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  if (upper === undefined) {
    return 0;
  }
  const lower = sorted[middle - 1];
  return sorted.length % 2 === 1 || lower === undefined ? upper : (lower + upper) / 2;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function hexId(seed: number): string {
  const random = mulberry32(seed);
  return Math.floor(random() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, "0")
    .repeat(2);
}

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Index ${String(index)} is out of range`);
  }
  return item;
}

function repeatToBytes(block: string, targetBytes: number): string {
  const parts: string[] = [];
  let bytes = 0;
  const blockBytes = Buffer.byteLength(block, "utf8");
  if (blockBytes === 0) {
    throw new Error("Cannot repeat an empty block");
  }
  while (bytes < targetBytes) {
    parts.push(block);
    bytes += blockBytes;
  }
  return parts.join("");
}

// --- Representative content ------------------------------------------------

const SUBJECTS = [
  "The scheduler",
  "A worker",
  "The gateway",
  "Each replica",
  "The indexer",
  "A background job",
  "The cache layer",
  "An upstream client",
];
const VERBS = [
  "processed",
  "flushed",
  "validated",
  "retried",
  "archived",
  "reconciled",
  "compacted",
  "forwarded",
];
const OBJECTS = [
  "a batch of messages",
  "the pending queue",
  "the snapshot manifest",
  "a handful of records",
  "the session state",
  "the retry buffer",
  "the merged result",
  "the incoming payload",
];
const QUALIFIERS = [
  "before the next health check",
  "while the leader lock was held",
  "after the backfill finished",
  "without dropping a single entry",
  "once the threshold was crossed",
  "under the configured timeout",
];

function proseParagraph(sentenceCount: number, seedOffset: number): string {
  const sentences: string[] = [];
  for (let i = 0; i < sentenceCount; i += 1) {
    const index = seedOffset + i;
    const subject = SUBJECTS[index % SUBJECTS.length] ?? "The service";
    const verb = VERBS[(index * 3) % VERBS.length] ?? "processed";
    const object = OBJECTS[(index * 5) % OBJECTS.length] ?? "the payload";
    const qualifier = QUALIFIERS[(index * 7) % QUALIFIERS.length] ?? "safely";
    sentences.push(`${subject} ${verb} ${object} ${qualifier}.`);
  }
  return sentences.join(" ") + "\n\n";
}

const STATUSES = ["pending", "paid", "shipped", "cancelled", "refunded"];

function jsonRecords(count: number): string {
  const records = Array.from({ length: count }, (_, i) => ({
    id: i,
    orderId: `order-${String(10_000 + i)}`,
    status: STATUSES[i % STATUSES.length] ?? "pending",
    customer: {
      id: `cust-${String(100 + (i % 40))}`,
      tier: i % 4 === 0 ? "gold" : "standard",
    },
    items: [
      {
        sku: `SKU-${String(1000 + (i % 25))}`,
        quantity: 1 + (i % 5),
        price: Number((12.5 + (i % 17) * 0.75).toFixed(2)),
      },
      {
        sku: `SKU-${String(2000 + (i % 11))}`,
        quantity: 1 + (i % 2),
        price: Number((4.99 + (i % 9) * 0.5).toFixed(2)),
      },
    ],
    tags: ["warehouse", i % 2 === 0 ? "priority" : "standard", `batch-${String(i % 6)}`],
    meta: {
      createdAt: `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T08:${String(i % 60).padStart(2, "0")}:00Z`,
      retries: i % 3,
      note: "Synthetic order record for tokenizer throughput measurement.",
    },
  }));
  return JSON.stringify({ records }, null, 2);
}

const SERVICES = ["gateway", "orders", "billing", "search", "notifications", "reports"];
const ROUTES = [
  "/api/v1/orders",
  "/api/v1/cart",
  "/api/v1/users/me",
  "/api/v1/payments",
  "/api/v1/search",
  "/healthz",
];
const METHODS = ["GET", "POST", "PUT", "DELETE"];
const LEVELS = ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"];

function logLines(count: number): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const level = LEVELS[(i * 5) % LEVELS.length] ?? "INFO";
    const service = SERVICES[i % SERVICES.length] ?? "gateway";
    const method = METHODS[(i * 3) % METHODS.length] ?? "GET";
    const path = ROUTES[(i * 7) % ROUTES.length] ?? "/api/v1/orders";
    const status = [200, 200, 200, 201, 204, 400, 404, 500][i % 8] ?? 200;
    const latency = 3 + ((i * 13) % 250);
    lines.push(
      `2026-03-14T09:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${String((i * 37) % 1000).padStart(3, "0")}Z ${level} ${service} request_id=${hexId(0x51_0000 + i)} method=${method} path=${path} status=${String(status)} latency=${String(latency)}ms bytes=${String(120 + ((i * 29) % 4000))}`,
    );
  }
  return lines.join("\n");
}

function codeBlock(functions: number): string {
  const parts: string[] = [];
  for (let i = 0; i < functions; i += 1) {
    parts.push(
      `export interface Record${String(i)} {\n  readonly id: string;\n  readonly count: number;\n  readonly tags: readonly string[];\n}\n\n` +
        `export function summarize${String(i)}(items: readonly Record${String(i)}[]): number {\n` +
        `  let total = 0;\n  for (const item of items) {\n` +
        `    if (item.count > ${String(i)}) {\n      total += item.count;\n    }\n  }\n` +
        `  return total;\n}\n\n`,
    );
  }
  return parts.join("");
}

const UNICODE_LINES = [
  "こんにちは世界 — ログを確認してください。",
  "Привет, мир! Проверьте журнал событий.",
  "مرحبا بالعالم — يرجى مراجعة السجل.",
  "안녕하세요 세계 — 로그를 확인하세요.",
  "Γειά σου Κόσμε — ελέγξτε το αρχείο καταγραφής.",
  "héllo wörld — résumé naïve café 🌍👩‍👩‍👧‍👦🏳️‍🌈🚀",
];

function unicodeBlock(lines: number): string {
  return Array.from(
    { length: lines },
    (_, i) =>
      `${String(i).padStart(4, "0")} ${itemAt(UNICODE_LINES, i % UNICODE_LINES.length)}`,
  ).join("\n");
}

interface Sample {
  readonly name: string;
  readonly content: string;
}

function createSamples(): readonly Sample[] {
  return [
    {
      name: "english-prose",
      content: repeatToBytes(proseParagraph(40, 0), 100_000),
    },
    {
      name: "json-records",
      content: repeatToBytes(jsonRecords(12), 200_000),
    },
    {
      name: "structured-logs",
      content: repeatToBytes(logLines(60), 150_000),
    },
    {
      name: "typescript-code",
      content: repeatToBytes(codeBlock(8), 100_000),
    },
    {
      name: "multilingual-unicode",
      content: repeatToBytes(unicodeBlock(24), 100_000),
    },
  ];
}

function mixedBlock(): string {
  return (
    proseParagraph(12, 5) +
    "\n" +
    logLines(25) +
    "\n" +
    JSON.stringify({ records: JSON.parse(jsonRecords(4)) as unknown }) +
    "\n" +
    codeBlock(2)
  );
}

// --- Cold initialization ---------------------------------------------------

function runChild(script: string): Record<string, unknown> {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { cwd: ROOT_DIRECTORY, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(
      `Cold-start child exited with status ${String(result.status)}: ${result.stderr}`,
    );
  }
  const stdout = result.stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`Cold-start child printed unparsable output: ${stdout}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Cold-start child returned a non-object result");
  }
  return parsed as Record<string, unknown>;
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Cold-start child returned invalid "${key}"`);
  }
  return value;
}

interface RootColdResult {
  readonly importMs: number;
  readonly tokenizerModulesLoaded: number;
}

function measureRootImport(): RootColdResult {
  // A fresh child process so the import cost is not served from a cache.
  const script = `
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const started = performance.now();
    const mod = await import(${JSON.stringify(ROOT_ENTRY_URL)});
    const importMs = performance.now() - started;
    const tokenizerModulesLoaded = Object.keys(require.cache).filter((key) => key.includes("gpt-tokenizer")).length;
    process.stdout.write(JSON.stringify({ importMs, tokenizerModulesLoaded, exports: Object.keys(mod).length }));
  `;
  const outcome = runChild(script);
  if (numberField(outcome, "exports") === 0) {
    throw new Error("Root entry imported no exports");
  }
  return {
    importMs: numberField(outcome, "importMs"),
    tokenizerModulesLoaded: numberField(outcome, "tokenizerModulesLoaded"),
  };
}

interface ColdRow {
  readonly encoding: SupportedEncoding;
  readonly importMs: number;
  readonly firstCreateMs: number;
  readonly cachedCreateMs: number;
  readonly heapDeltaMb: number;
  readonly rssDeltaMb: number;
}

interface ColdOutcome {
  readonly row: ColdRow;
  readonly tokenizerVersion: string;
}

function measureColdEncoding(encoding: SupportedEncoding): ColdOutcome {
  const script = `
    const tokenizerUrl = ${JSON.stringify(TOKENIZER_ENTRY_URL)};
    const encoding = ${JSON.stringify(encoding)};
    const memoryBefore = process.memoryUsage();
    const before = performance.now();
    const mod = await import(tokenizerUrl);
    const importMs = performance.now() - before;

    const firstStarted = performance.now();
    const estimator = mod.createOpenAITokenEstimator({ encoding });
    const firstCount = estimator.estimate("hello world");
    const firstCreateMs = performance.now() - firstStarted;
    const memoryAfterLoad = process.memoryUsage();

    const cachedStarted = performance.now();
    const again = mod.createOpenAITokenEstimator({ encoding });
    const cachedCount = again.estimate("hello world");
    const cachedCreateMs = performance.now() - cachedStarted;

    process.stdout.write(JSON.stringify({
      importMs,
      firstCreateMs,
      cachedCreateMs,
      firstCount,
      cachedCount,
      heapBefore: memoryBefore.heapUsed,
      rssBefore: memoryBefore.rss,
      heapAfterLoad: memoryAfterLoad.heapUsed,
      rssAfterLoad: memoryAfterLoad.rss,
      tokenizerVersion: estimator.metadata.tokenizerVersion,
    }));
  `;
  const outcome = runChild(script);
  const firstCount = numberField(outcome, "firstCount");
  const cachedCount = numberField(outcome, "cachedCount");
  if (firstCount <= 0 || firstCount !== cachedCount) {
    throw new Error(
      `Cold-start counts are inconsistent for ${encoding}: ${String(firstCount)} vs ${String(cachedCount)}`,
    );
  }
  const version = outcome["tokenizerVersion"];
  if (typeof version !== "string" || version.length === 0) {
    throw new Error(`Cold-start child returned no tokenizer version for ${encoding}`);
  }
  const heapBefore = numberField(outcome, "heapBefore");
  const rssBefore = numberField(outcome, "rssBefore");
  return {
    tokenizerVersion: version,
    row: {
      encoding,
      importMs: numberField(outcome, "importMs"),
      firstCreateMs: numberField(outcome, "firstCreateMs"),
      cachedCreateMs: numberField(outcome, "cachedCreateMs"),
      heapDeltaMb: (numberField(outcome, "heapAfterLoad") - heapBefore) / (1024 * 1024),
      rssDeltaMb: (numberField(outcome, "rssAfterLoad") - rssBefore) / (1024 * 1024),
    },
  };
}

// --- Warm in-process measurements -------------------------------------------

interface ThroughputRow {
  readonly name: string;
  readonly bytes: number;
  readonly tokens: number;
  readonly medianMs: number;
  readonly mibPerSec: number;
  readonly tokensPerSec: number;
  readonly tokensPerByte: number;
}

function measureSamples(
  estimator: OpenAITokenEstimator,
  samples: readonly Sample[],
  passes: number,
): ThroughputRow[] {
  const rows: ThroughputRow[] = [];
  for (const sample of samples) {
    const bytes = Buffer.byteLength(sample.content, "utf8");
    let tokens = estimator.estimate(sample.content);
    const timings: number[] = [];
    for (let i = 0; i < passes; i += 1) {
      const started = performance.now();
      tokens = estimator.estimate(sample.content);
      timings.push(performance.now() - started);
    }
    const medianMs = median(timings);
    rows.push({
      name: sample.name,
      bytes,
      tokens,
      medianMs,
      mibPerSec: bytes / (1024 * 1024) / (medianMs / 1000),
      tokensPerSec: tokens / (medianMs / 1000),
      tokensPerByte: tokens / bytes,
    });
  }
  return rows;
}

interface LargeRow {
  readonly label: string;
  readonly bytes: number;
  readonly tokens: number;
  readonly medianMs: number;
  readonly mibPerSec: number;
  readonly usPerKb: number;
  readonly tokensPerKb: number;
}

const LARGE_INPUT_PASS_CAP = 3;
const LARGE_INPUT_THRESHOLD_BYTES = 1024 * 1024;

function timedPassesForSize(size: number, passes: number): number {
  return size >= LARGE_INPUT_THRESHOLD_BYTES
    ? Math.min(passes, LARGE_INPUT_PASS_CAP)
    : passes;
}

function measureLargeInputs(estimator: OpenAITokenEstimator, passes: number): LargeRow[] {
  const block = mixedBlock();
  const sizes = [10 * 1024, 100 * 1024, 1024 * 1024, 4 * 1024 * 1024];
  const rows: LargeRow[] = [];
  let previousTokens = 0;
  for (const size of sizes) {
    const content = repeatToBytes(block, size);
    const bytes = Buffer.byteLength(content, "utf8");
    const repetitions = timedPassesForSize(size, passes);
    let tokens = estimator.estimate(content);
    const timings: number[] = [];
    for (let i = 0; i < repetitions; i += 1) {
      const started = performance.now();
      tokens = estimator.estimate(content);
      timings.push(performance.now() - started);
    }
    if (tokens <= previousTokens) {
      throw new Error(
        `Token count did not grow with input size at ${String(bytes)} bytes`,
      );
    }
    previousTokens = tokens;
    const medianMs = median(timings);
    rows.push({
      label: `${String(Math.round(size / 1024))} KiB`,
      bytes,
      tokens,
      medianMs,
      mibPerSec: bytes / (1024 * 1024) / (medianMs / 1000),
      usPerKb: (medianMs * 1000) / (bytes / 1024),
      tokensPerKb: tokens / (bytes / 1024),
    });
  }
  return rows;
}

interface EncodingRow {
  readonly encoding: SupportedEncoding;
  readonly tokens: number;
  readonly medianMs: number;
  readonly mibPerSec: number;
  readonly tokensPerSec: number;
}

function measureEncodings(content: string, passes: number): EncodingRow[] {
  const bytes = Buffer.byteLength(content, "utf8");
  const rows: EncodingRow[] = [];
  for (const encoding of SUPPORTED_ENCODINGS) {
    const estimator = createOpenAITokenEstimator({ encoding });
    let tokens = estimator.estimate(content);
    const timings: number[] = [];
    for (let i = 0; i < passes; i += 1) {
      const started = performance.now();
      tokens = estimator.estimate(content);
      timings.push(performance.now() - started);
    }
    const medianMs = median(timings);
    rows.push({
      encoding,
      tokens,
      medianMs,
      mibPerSec: bytes / (1024 * 1024) / (medianMs / 1000),
      tokensPerSec: tokens / (medianMs / 1000),
    });
  }
  return rows;
}

interface OptimizationMeasure {
  readonly medianMs: number;
  readonly optimizedContent: string;
  readonly originalTokens?: number;
  readonly optimizedTokens?: number;
}

async function measureOptimization(
  fixture: BenchmarkFixture,
  estimator: OpenAITokenEstimator | undefined,
  passes: number,
): Promise<OptimizationMeasure> {
  const strategies =
    fixture.contentType === "json" ? [jsonCompactionStrategy] : [logCompactionStrategy];

  const runOnce = async (): Promise<{
    durationMs: number;
    optimizedContent: string;
    originalTokens?: number;
    optimizedTokens?: number;
  }> => {
    const store = new InMemoryContentStore();
    const optimizer = createOptimizer(strategies, {
      storage: store,
      ...(estimator === undefined ? {} : { tokenEstimator: estimator }),
    });
    const started = performance.now();
    const result = await optimizer({
      content: fixture.content,
      contentType: fixture.contentType,
    });
    const durationMs = performance.now() - started;
    if (estimator !== undefined) {
      const estimate = result.tokenEstimate;
      if (estimate === undefined) {
        throw new Error(`No token estimate produced for ${fixture.name}`);
      }
      return {
        durationMs,
        optimizedContent: result.optimizedContent,
        originalTokens: estimate.originalTokens,
        optimizedTokens: estimate.optimizedTokens,
      };
    }
    return { durationMs, optimizedContent: result.optimizedContent };
  };

  // One untimed warm-up pass.
  const warmup = await runOnce();
  const timings: number[] = [];
  let last = warmup;
  for (let i = 0; i < passes; i += 1) {
    last = await runOnce();
    timings.push(last.durationMs);
    if (last.optimizedContent !== warmup.optimizedContent) {
      throw new Error(`Non-deterministic optimization output for ${fixture.name}`);
    }
  }
  return {
    medianMs: median(timings),
    optimizedContent: last.optimizedContent,
    ...(last.originalTokens === undefined ? {} : { originalTokens: last.originalTokens }),
    ...(last.optimizedTokens === undefined
      ? {}
      : { optimizedTokens: last.optimizedTokens }),
  };
}

interface OverheadRow {
  readonly fixture: string;
  readonly originalTokens: number;
  readonly optimizedTokens: number;
  readonly plainMs: number;
  readonly estimatedMs: number;
  readonly overheadMs: number;
  readonly directEstimateMs: number;
}

async function measureOverhead(
  estimator: OpenAITokenEstimator,
  passes: number,
): Promise<OverheadRow[]> {
  const fixtures = createBenchmarkFixtures();
  const names = [
    "json/pretty-nested",
    "json/large-array",
    "log/low-repetition",
    "log/structured-json",
    "log/stack-traces",
    "log/highly-repetitive",
    "log/large-tool-output",
  ];
  const rows: OverheadRow[] = [];
  for (const name of names) {
    const fixture = fixtures.find((entry) => entry.name === name);
    if (fixture === undefined) {
      throw new Error(`Missing fixture "${name}"`);
    }
    const plain = await measureOptimization(fixture, undefined, passes);
    const estimated = await measureOptimization(fixture, estimator, passes);
    if (plain.optimizedContent !== estimated.optimizedContent) {
      throw new Error(`Estimator changed optimization output for ${name}`);
    }
    const originalTokens = estimator.estimate(fixture.content);
    const optimizedTokens = estimator.estimate(estimated.optimizedContent);
    if (
      estimated.originalTokens !== originalTokens ||
      estimated.optimizedTokens !== optimizedTokens
    ) {
      throw new Error(`Token estimate does not match direct estimation for ${name}`);
    }
    const directSamples: number[] = [];
    for (let i = 0; i < passes; i += 1) {
      const started = performance.now();
      estimator.estimate(fixture.content);
      estimator.estimate(estimated.optimizedContent);
      directSamples.push(performance.now() - started);
    }
    rows.push({
      fixture: name,
      originalTokens,
      optimizedTokens,
      plainMs: plain.medianMs,
      estimatedMs: estimated.medianMs,
      overheadMs: estimated.medianMs - plain.medianMs,
      directEstimateMs: median(directSamples),
    });
  }
  return rows;
}

// --- Output -----------------------------------------------------------------

interface Column<T> {
  readonly header: string;
  readonly align: "left" | "right";
  readonly width: number;
  readonly cell: (row: T) => string;
}

function printTable<T>(rows: readonly T[], columns: readonly Column<T>[]): void {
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

const COLD_COLUMNS: readonly Column<ColdRow>[] = [
  { header: "encoding", align: "left", width: 15, cell: (r) => r.encoding },
  {
    header: "module import ms",
    align: "right",
    width: 16,
    cell: (r) => r.importMs.toFixed(1),
  },
  {
    header: "first encoder ms",
    align: "right",
    width: 17,
    cell: (r) => r.firstCreateMs.toFixed(1),
  },
  {
    header: "cached create ms",
    align: "right",
    width: 16,
    cell: (r) => r.cachedCreateMs.toFixed(3),
  },
  {
    header: "heap Δ MB",
    align: "right",
    width: 10,
    cell: (r) => r.heapDeltaMb.toFixed(2),
  },
  {
    header: "rss Δ MB",
    align: "right",
    width: 10,
    cell: (r) => r.rssDeltaMb.toFixed(2),
  },
];

const THROUGHPUT_COLUMNS: readonly Column<ThroughputRow>[] = [
  { header: "sample", align: "left", width: 22, cell: (r) => r.name },
  { header: "bytes", align: "right", width: 8, cell: (r) => String(r.bytes) },
  { header: "tokens", align: "right", width: 9, cell: (r) => String(r.tokens) },
  {
    header: "median ms",
    align: "right",
    width: 10,
    cell: (r) => r.medianMs.toFixed(2),
  },
  {
    header: "MiB/s",
    align: "right",
    width: 9,
    cell: (r) => r.mibPerSec.toFixed(1),
  },
  {
    header: "tokens/s",
    align: "right",
    width: 12,
    cell: (r) => Math.round(r.tokensPerSec).toLocaleString("en-US"),
  },
  {
    header: "tok/byte",
    align: "right",
    width: 8,
    cell: (r) => r.tokensPerByte.toFixed(3),
  },
];

const LARGE_COLUMNS: readonly Column<LargeRow>[] = [
  { header: "size", align: "left", width: 8, cell: (r) => r.label },
  { header: "bytes", align: "right", width: 10, cell: (r) => String(r.bytes) },
  { header: "tokens", align: "right", width: 10, cell: (r) => String(r.tokens) },
  {
    header: "median ms",
    align: "right",
    width: 10,
    cell: (r) => r.medianMs.toFixed(1),
  },
  {
    header: "MiB/s",
    align: "right",
    width: 9,
    cell: (r) => r.mibPerSec.toFixed(1),
  },
  {
    header: "µs/KiB",
    align: "right",
    width: 9,
    cell: (r) => r.usPerKb.toFixed(1),
  },
  {
    header: "tok/KiB",
    align: "right",
    width: 9,
    cell: (r) => r.tokensPerKb.toFixed(1),
  },
];

const ENCODING_COLUMNS: readonly Column<EncodingRow>[] = [
  { header: "encoding", align: "left", width: 15, cell: (r) => r.encoding },
  { header: "tokens", align: "right", width: 9, cell: (r) => String(r.tokens) },
  {
    header: "median ms",
    align: "right",
    width: 10,
    cell: (r) => r.medianMs.toFixed(2),
  },
  {
    header: "MiB/s",
    align: "right",
    width: 9,
    cell: (r) => r.mibPerSec.toFixed(1),
  },
  {
    header: "tokens/s",
    align: "right",
    width: 12,
    cell: (r) => Math.round(r.tokensPerSec).toLocaleString("en-US"),
  },
];

const OVERHEAD_COLUMNS: readonly Column<OverheadRow>[] = [
  { header: "fixture", align: "left", width: 24, cell: (r) => r.fixture },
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
  {
    header: "opt only ms",
    align: "right",
    width: 12,
    cell: (r) => r.plainMs.toFixed(2),
  },
  {
    header: "+ estimator ms",
    align: "right",
    width: 15,
    cell: (r) => r.estimatedMs.toFixed(2),
  },
  {
    header: "overhead ms",
    align: "right",
    width: 12,
    cell: (r) => r.overheadMs.toFixed(2),
  },
  {
    header: "2x estimate ms",
    align: "right",
    width: 15,
    cell: (r) => r.directEstimateMs.toFixed(2),
  },
];

async function main(): Promise<void> {
  const passes = parsePasses(values.passes);
  console.log("Skimroom tokenizer performance benchmark");
  console.log(`  node:   ${process.version} (${process.platform}/${process.arch})`);
  const largeInputPasses = timedPassesForSize(LARGE_INPUT_THRESHOLD_BYTES, passes);
  console.log(
    `  source: src/tokenizers/openai.ts via tsx; ${String(passes)} timed passes per measurement (median), ` +
      `except 1 MiB and 4 MiB large inputs (${String(largeInputPasses)} timed passes)`,
  );
  console.log("");

  // --- Cold initialization -------------------------------------------------
  console.log("measuring cold initialization (fresh child process per encoding)...");
  const rootImport = measureRootImport();
  if (rootImport.tokenizerModulesLoaded !== 0) {
    throw new Error("Root entry point loaded tokenizer modules");
  }
  const coldRows: ColdRow[] = [];
  let tokenizerVersion = "";
  for (const encoding of SUPPORTED_ENCODINGS) {
    const outcome = measureColdEncoding(encoding);
    if (tokenizerVersion.length === 0) {
      tokenizerVersion = outcome.tokenizerVersion;
    } else if (tokenizerVersion !== outcome.tokenizerVersion) {
      throw new Error("Tokenizer version differs across child processes");
    }
    coldRows.push(outcome.row);
  }

  // --- Warm estimator reuse -------------------------------------------------
  const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
  if (estimator.metadata.tokenizerVersion !== tokenizerVersion) {
    throw new Error("Parent and child tokenizer versions differ");
  }
  estimator.estimate("warmup");
  const reuseIterations = 1_000;
  const createStarted = performance.now();
  for (let i = 0; i < reuseIterations; i += 1) {
    createOpenAITokenEstimator({ model: "gpt-4o" });
  }
  const createTotalMs = performance.now() - createStarted;
  const reuseEstimateStarted = performance.now();
  let reuseCount = 0;
  for (let i = 0; i < reuseIterations; i += 1) {
    reuseCount = estimator.estimate("hello world");
  }
  const reuseEstimateMs = performance.now() - reuseEstimateStarted;
  if (reuseCount !== 2) {
    throw new Error(`Unexpected cached estimate result: ${String(reuseCount)}`);
  }

  console.log(
    `measuring warm throughput, large inputs, encodings, and optimizer overhead...`,
  );
  const samples = createSamples();
  const throughputRows = measureSamples(estimator, samples, passes);
  const largeRows = measureLargeInputs(estimator, passes);
  const mixed = repeatToBytes(mixedBlock(), 100 * 1024);
  const encodingRows = measureEncodings(mixed, passes);
  const overheadRows = await measureOverhead(estimator, passes);

  console.log("");
  console.log(`Tokenizer: gpt-tokenizer@${tokenizerVersion} (plain-text scope)`);
  console.log(
    `Root entry import: ${rootImport.importMs.toFixed(1)} ms, tokenizer modules loaded: ${String(rootImport.tokenizerModulesLoaded)}`,
  );
  console.log("");
  console.log("Cold initialization (fresh process per encoding):");
  printTable(coldRows, COLD_COLUMNS);
  console.log("");
  console.log(
    `Estimator reuse (warm process): ${String(reuseIterations)} createOpenAITokenEstimator calls in ` +
      `${createTotalMs.toFixed(2)} ms (${((createTotalMs * 1000) / reuseIterations).toFixed(2)} µs/call, cached encoder); ` +
      `${String(reuseIterations)} estimate("hello world") calls in ${reuseEstimateMs.toFixed(2)} ms ` +
      `(${((reuseEstimateMs * 1000) / reuseIterations).toFixed(2)} µs/call)`,
  );
  console.log("");
  console.log(
    `Warm tokenization (model gpt-4o, encoding o200k_base, ${String(passes)} timed passes):`,
  );
  printTable(throughputRows, THROUGHPUT_COLUMNS);
  console.log("");
  console.log(
    `Large inputs (mixed prose, logs, JSON, code; o200k_base; 1 MiB and 4 MiB use ${String(largeInputPasses)} timed passes):`,
  );
  printTable(largeRows, LARGE_COLUMNS);
  console.log("");
  console.log(
    `Per-encoding speed on one ${String(Math.round(mixed.length / 1024))} KB mixed sample (each row is a different encoding; token counts are encoding-specific and not comparable across rows):`,
  );
  printTable(encodingRows, ENCODING_COLUMNS);
  console.log("");
  console.log(
    "Optimizer token-estimation overhead (warm estimator, InMemoryContentStore, one untimed warm-up pass):",
  );
  printTable(overheadRows, OVERHEAD_COLUMNS);
  console.log("");
  const freeMemoryBefore = process.memoryUsage();
  console.log(
    `Process memory now: heapUsed ${(freeMemoryBefore.heapUsed / (1024 * 1024)).toFixed(1)} MB, rss ${(freeMemoryBefore.rss / (1024 * 1024)).toFixed(1)} MB`,
  );
  console.log(
    "Notes: cold-start children measure under tsx; production ESM imports a compiled module and pays the same first-encoder load cost.",
  );
  console.log(
    "Overhead is the median difference between optimizer runs with and without the estimator; 2x estimate is the direct cost of counting original and optimized text.",
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
