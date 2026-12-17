/**
 * Durable storage scalability benchmark.
 *
 * Measures how the single-index `DurableContentStore` behaves as the number of
 * entries grows. Every mutation (and every read that refreshes recency)
 * rewrites the whole `index.json`, so this benchmark quantifies whether that
 * rewrite is an actual bottleneck at realistic entry counts.
 *
 * Per entry-count level it reports:
 * - unique write latency (every entry is written once to build the store);
 * - duplicate write latency (re-writing existing entries, sampled evenly);
 * - read latency (`get`, including integrity check and recency rewrite) and
 *   presence latency (`has`, an index read only);
 * - reopen time (`initialize()` on a fresh store plus its first `get`);
 * - index size, blob storage size, total directory size, and heap/RSS delta.
 *
 * Usage:
 *   npx tsx benchmark/storage-scalability.bench.ts [--levels 100,1000,10000]
 *     [--payload-bytes 2400] [--samples 100]
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { DurableContentStore } from "../src/storage/durable-content-store.js";
import type { ContentReference } from "../src/storage/content-store.js";

const { values } = parseArgs({
  options: {
    levels: { type: "string" },
    "payload-bytes": { type: "string" },
    samples: { type: "string" },
  },
  strict: true,
});

const DEFAULT_LEVELS = [100, 1_000, 10_000];
const DEFAULT_PAYLOAD_BYTES = 2_400;
const DEFAULT_SAMPLES = 100;
/** Generous lock timeout so a slow filesystem does not look like contention. */
const LOCK_TIMEOUT_MS = 60_000;
const PAYLOAD_TAG = "skimroom-bench";

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  label: string,
): number {
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function parseLevels(raw: string | undefined): number[] {
  if (raw === undefined) {
    return DEFAULT_LEVELS;
  }
  const levels: number[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Invalid level entry "${trimmed}": expected a positive integer`);
    }
    levels.push(value);
  }
  if (levels.length === 0) {
    throw new Error("--levels requires at least one entry count");
  }
  return [...new Set(levels)].sort((a, b) => a - b);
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

/**
 * Deterministic, incompressible-looking payload of exactly `bytes` UTF-8 bytes.
 * The decimal counter is unique per entry and plain text, so no two payloads
 * collide and each entry has a distinct SHA-256 digest.
 */
function buildPayload(counter: number, bytes: number): string {
  const prefix = `${PAYLOAD_TAG}#${String(counter).padStart(6, "0")}#`;
  const bodyLength = bytes - prefix.length;
  if (bodyLength < 0) {
    throw new Error(`--payload-bytes must be at least ${String(prefix.length)}`);
  }
  const random = mulberry32(0x9e3779b9 ^ counter);
  const chunks: string[] = [];
  let written = 0;
  while (written < bodyLength) {
    chunks.push(
      Math.floor(random() * 0x1_0000_0000)
        .toString(16)
        .padStart(8, "0"),
    );
    written += 8;
  }
  return prefix + chunks.join("").slice(0, bodyLength);
}

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Index ${String(index)} is out of range`);
  }
  return item;
}

/** Up to `limit` positions spread evenly across `total` entries. */
function samplePositions(total: number, limit: number): number[] {
  const count = Math.min(total, limit);
  const positions: number[] = [];
  for (let i = 0; i < count; i += 1) {
    positions.push(Math.floor(((i + 0.5) * total) / count));
  }
  return positions;
}

interface DirectoryUsage {
  readonly files: number;
  readonly bytes: number;
}

function countFiles(directory: string): DirectoryUsage {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = countFiles(path);
      files += nested.files;
      bytes += nested.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(path).size;
    }
  }
  return { files, bytes };
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

interface LevelResult {
  readonly entries: number;
  readonly uniquePutTotalMs: number;
  readonly uniquePutMsPerOp: number;
  readonly duplicatePutMsPerOp: number;
  readonly getMsPerOp: number;
  readonly hasMsPerOp: number;
  readonly sampledDuplicates: number;
  readonly sampledReads: number;
  readonly indexBytes: number;
  readonly indexBytesPerEntry: number;
  readonly blobBytes: number;
  readonly blobFiles: number;
  readonly storageBytes: number;
  readonly heapDeltaMb: number;
  readonly rssDeltaMb: number;
  readonly openMs: number;
  readonly reopenGetMs: number;
}

async function measureLevel(
  levelEntries: number,
  payloadBytes: number,
  sampleLimit: number,
  rootDirectory: string,
): Promise<LevelResult> {
  const directory = join(rootDirectory, `entries-${String(levelEntries)}`);
  const payloads = Array.from({ length: levelEntries }, (_, index) =>
    buildPayload(index, payloadBytes),
  );
  if (Buffer.byteLength(itemAt(payloads, 0), "utf8") !== payloadBytes) {
    throw new Error("payload builder produced an unexpected byte length");
  }

  const memoryBefore = process.memoryUsage();
  const store = new DurableContentStore({
    directory,
    maxEntries: levelEntries,
    maxBytes: 0,
    lockTimeoutMs: LOCK_TIMEOUT_MS,
  });
  const references: ContentReference[] = [];

  // Unique writes: every entry is written once, forming the store itself.
  const uniqueStarted = performance.now();
  for (const payload of payloads) {
    const retained = await store.put(payload);
    if (retained.deduplicated) {
      throw new Error("a unique payload was reported as deduplicated");
    }
    references.push(retained.reference);
  }
  const uniquePutTotalMs = performance.now() - uniqueStarted;
  if ((await store.size()) !== levelEntries) {
    throw new Error("store size does not match the number of written entries");
  }

  const positions = samplePositions(levelEntries, sampleLimit);

  // Duplicate writes: re-putting existing content refreshes recency and
  // rewrites the index without touching the blob.
  const duplicateStarted = performance.now();
  for (const position of positions) {
    const retained = await store.put(itemAt(payloads, position));
    if (!retained.deduplicated) {
      throw new Error("a duplicate write was not deduplicated");
    }
    if (retained.reference !== itemAt(references, position)) {
      throw new Error("a duplicate write returned a different reference");
    }
  }
  const duplicatePutTotalMs = performance.now() - duplicateStarted;

  // Reads: index parse, blob read, SHA-256 verification, recency rewrite.
  const getStarted = performance.now();
  for (const position of positions) {
    const stored = await store.get(itemAt(references, position));
    if (stored.content !== itemAt(payloads, position)) {
      throw new Error("get returned content that differs from what was stored");
    }
  }
  const getTotalMs = performance.now() - getStarted;

  // Presence checks: index parse and blob stat only.
  const hasStarted = performance.now();
  for (const position of positions) {
    if (!(await store.has(itemAt(references, position)))) {
      throw new Error("has returned false for a stored entry");
    }
  }
  const hasTotalMs = performance.now() - hasStarted;

  const memoryAfter = process.memoryUsage();
  const indexBytes = fileBytes(join(directory, "index.json"));
  const blobs = countFiles(join(directory, "blobs"));
  const total = countFiles(directory);

  // Reopen: a fresh instance with no cached state.
  const reopened = new DurableContentStore({
    directory,
    maxEntries: levelEntries,
    maxBytes: 0,
    lockTimeoutMs: LOCK_TIMEOUT_MS,
  });
  const openStarted = performance.now();
  await reopened.initialize();
  const openMs = performance.now() - openStarted;
  if ((await reopened.size()) !== levelEntries) {
    throw new Error("reopened store reports an unexpected entry count");
  }
  const sampleReference = itemAt(references, itemAt(positions, 0));
  const samplePayload = itemAt(payloads, itemAt(positions, 0));
  const reopenGetStarted = performance.now();
  const reopenedContent = await reopened.get(sampleReference);
  const reopenGetMs = performance.now() - reopenGetStarted;
  if (reopenedContent.content !== samplePayload) {
    throw new Error("reopened store returned content that differs from what was stored");
  }

  return {
    entries: levelEntries,
    uniquePutTotalMs,
    uniquePutMsPerOp: uniquePutTotalMs / levelEntries,
    duplicatePutMsPerOp: duplicatePutTotalMs / positions.length,
    getMsPerOp: getTotalMs / positions.length,
    hasMsPerOp: hasTotalMs / positions.length,
    sampledDuplicates: positions.length,
    sampledReads: positions.length,
    indexBytes,
    indexBytesPerEntry: indexBytes / levelEntries,
    blobBytes: blobs.bytes,
    blobFiles: blobs.files,
    storageBytes: total.bytes,
    heapDeltaMb: (memoryAfter.heapUsed - memoryBefore.heapUsed) / (1024 * 1024),
    rssDeltaMb: (memoryAfter.rss - memoryBefore.rss) / (1024 * 1024),
    openMs,
    reopenGetMs,
  };
}

/** Warms filesystem and module code paths on a throwaway store. */
async function warmup(rootDirectory: string): Promise<void> {
  const directory = join(rootDirectory, "warmup");
  const store = new DurableContentStore({
    directory,
    maxEntries: 16,
    maxBytes: 0,
    lockTimeoutMs: LOCK_TIMEOUT_MS,
  });
  for (let i = 0; i < 4; i += 1) {
    const retained = await store.put(buildPayload(900_000 + i, 512));
    await store.get(retained.reference);
    await store.has(retained.reference);
  }
  rmSync(directory, { recursive: true, force: true });
}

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

const LATENCY_COLUMNS: readonly Column<LevelResult>[] = [
  { header: "entries", align: "right", width: 8, cell: (r) => String(r.entries) },
  {
    header: "unique put ms/op",
    align: "right",
    width: 17,
    cell: (r) => r.uniquePutMsPerOp.toFixed(3),
  },
  {
    header: "dup put ms/op",
    align: "right",
    width: 14,
    cell: (r) => r.duplicatePutMsPerOp.toFixed(3),
  },
  {
    header: "get ms/op",
    align: "right",
    width: 10,
    cell: (r) => r.getMsPerOp.toFixed(3),
  },
  {
    header: "has ms/op",
    align: "right",
    width: 10,
    cell: (r) => r.hasMsPerOp.toFixed(3),
  },
  { header: "open ms", align: "right", width: 9, cell: (r) => r.openMs.toFixed(3) },
  {
    header: "reopen get ms",
    align: "right",
    width: 14,
    cell: (r) => r.reopenGetMs.toFixed(3),
  },
];

const FOOTPRINT_COLUMNS: readonly Column<LevelResult>[] = [
  { header: "entries", align: "right", width: 8, cell: (r) => String(r.entries) },
  {
    header: "index KB",
    align: "right",
    width: 10,
    cell: (r) => (r.indexBytes / 1024).toFixed(1),
  },
  {
    header: "index B/entry",
    align: "right",
    width: 14,
    cell: (r) => r.indexBytesPerEntry.toFixed(1),
  },
  {
    header: "blob files",
    align: "right",
    width: 10,
    cell: (r) => String(r.blobFiles),
  },
  {
    header: "blobs KB",
    align: "right",
    width: 10,
    cell: (r) => (r.blobBytes / 1024).toFixed(1),
  },
  {
    header: "storage KB",
    align: "right",
    width: 11,
    cell: (r) => (r.storageBytes / 1024).toFixed(1),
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

async function main(): Promise<void> {
  const levels = parseLevels(values.levels);
  const payloadBytes = parsePositiveInt(
    values["payload-bytes"],
    DEFAULT_PAYLOAD_BYTES,
    "--payload-bytes",
  );
  const sampleLimit = parsePositiveInt(values.samples, DEFAULT_SAMPLES, "--samples");

  console.log("Skimroom durable storage scalability benchmark");
  console.log(`  node:        ${process.version} (${process.platform}/${process.arch})`);
  console.log(
    `  payload:     ${String(payloadBytes)} UTF-8 bytes per entry (unique, deterministic)`,
  );
  console.log(
    `  sampled ops: up to ${String(sampleLimit)} duplicate puts and reads per level; every entry is written once`,
  );
  console.log(
    "  durability:  store defaults (temp write + fsync + rename + lock per mutation)",
  );
  console.log("");

  const root = mkdtempSync(join(tmpdir(), "skimroom-scalability-"));
  try {
    await warmup(root);
    const results: LevelResult[] = [];
    for (const level of levels) {
      console.log(`measuring ${String(level)} entries...`);
      const result = await measureLevel(level, payloadBytes, sampleLimit, root);
      results.push(result);
      rmSync(join(root, `entries-${String(level)}`), { recursive: true, force: true });
    }

    console.log("");
    console.log("Latency (per operation):");
    printTable(results, LATENCY_COLUMNS);
    console.log("");
    console.log("Footprint:");
    printTable(results, FOOTPRINT_COLUMNS);
    console.log("");
    console.log("Notes:");
    console.log(
      "  - Every mutation and every recency-refreshing get rewrites the whole index.json (write + fsync + rename).",
    );
    console.log(
      "  - get includes an index parse, blob read, SHA-256 verification, and (normally) a recency rewrite; has reads the index only.",
    );
    console.log(
      "  - open is initialize() on a fresh store (layout check + one full index parse); reopen get is the first get on it.",
    );
    console.log(
      "  - heap/RSS deltas run from just before the store is created through all reads, excluding the payload fixture array; they are approximate.",
    );
    console.log(
      `  - All store integrity checks passed across ${String(results.length)} levels.`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
