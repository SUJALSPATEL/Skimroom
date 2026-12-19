/**
 * Benchmark: live tool-result optimization thresholds.
 *
 * Classifies each representative tool-result fixture the same way the
 * Anthropic transformer does, evaluates it through the shared engine with the
 * default configuration, and reports delivered byte savings. The results
 * justify the default thresholds in `src/proxy/transformation.ts`.
 *
 * Reports bytes only. No local Anthropic tokenizer exists, so token savings
 * are not claimed or estimated here.
 *
 * Run with: npx tsx benchmark/tool-result.bench.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createToolResultFixtures } from "./tool-result-fixtures.js";
import {
  classifyToolResult,
  containsSkimroomMarker,
  evaluateToolResult,
  resolveToolResultConfig,
} from "../src/proxy/transformation.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";

const utf8 = (value: string): number => Buffer.byteLength(value, "utf8");

interface Row {
  readonly name: string;
  readonly originalBytes: number;
  readonly deliveredBytes: number;
  readonly savedBytes: number;
  readonly reduction: number;
  readonly outcome: string;
  readonly expected: string;
  readonly pass: boolean;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-tool-result-bench-"));
  try {
    const store = new DurableContentStore({ directory });
    await store.initialize();
    const config = resolveToolResultConfig({ enabled: true, storage: store });
    const fixtures = createToolResultFixtures();
    const rows: Row[] = [];
    for (const fixture of fixtures) {
      const originalBytes = utf8(fixture.content);
      let outcome = "skipped";
      let deliveredBytes = originalBytes;
      let savedBytes = 0;
      if (originalBytes < config.minInputBytes) {
        outcome = "skipped(below-min-input)";
      } else if (containsSkimroomMarker(fixture.content)) {
        outcome = "skipped(already-optimized)";
      } else {
        const classification = classifyToolResult(fixture.content);
        if ("kind" in classification) {
          outcome = "skipped(unsupported)";
        } else {
          const evaluation = await evaluateToolResult(
            fixture.content,
            classification,
            config,
          );
          if (evaluation.status === "optimized") {
            outcome = `optimized(${evaluation.strategy})`;
            deliveredBytes = evaluation.deliveredBytes;
            savedBytes = evaluation.bytesSaved;
          } else {
            outcome = `skipped(${evaluation.skipReason})`;
          }
        }
      }
      const expected = fixture.expect;
      const isOptimized = outcome.startsWith("optimized");
      rows.push({
        name: fixture.name,
        originalBytes,
        deliveredBytes,
        savedBytes,
        reduction: originalBytes === 0 ? 0 : savedBytes / originalBytes,
        outcome,
        expected,
        pass: isOptimized === (expected === "optimized"),
      });
    }

    const header = ["input", "orig B", "deliv B", "saved B", "ratio", "outcome", "pass"];
    const widths = [34, 8, 9, 8, 7, 36, 5];
    const format = (cells: readonly string[]): string =>
      cells.map((cell, index) => cell.padEnd(widths[index] ?? 10)).join("  ");
    console.log(
      `defaults: minInputBytes=${String(config.minInputBytes)} minSavingsBytes=${String(config.minSavingsBytes)} minSavingsRatio=${String(config.minSavingsRatio)}`,
    );
    console.log(format(header));
    console.log(format(widths.map((width) => "-".repeat(width))));
    for (const row of rows) {
      console.log(
        format([
          row.name,
          String(row.originalBytes),
          String(row.deliveredBytes),
          String(row.savedBytes),
          pct(row.reduction),
          row.outcome,
          row.pass ? "yes" : "NO",
        ]),
      );
    }

    const optimized = rows.filter((row) => row.outcome.startsWith("optimized"));
    const skipped = rows.filter((row) => !row.outcome.startsWith("optimized"));
    console.log("");
    console.log(
      `fixtures: ${String(rows.length)}; optimized: ${String(optimized.length)}; skipped: ${String(skipped.length)}`,
    );
    if (optimized.length > 0) {
      const smallestSaving = optimized.reduce((min, row) =>
        row.savedBytes < min.savedBytes ? row : min,
      );
      const smallestRatio = optimized.reduce((min, row) =>
        row.reduction < min.reduction ? row : min,
      );
      const smallestInput = optimized.reduce((min, row) =>
        row.originalBytes < min.originalBytes ? row : min,
      );
      console.log(
        `smallest optimized savings: ${String(smallestSaving.savedBytes)} B (${smallestSaving.name})`,
      );
      console.log(
        `smallest optimized ratio: ${pct(smallestRatio.reduction)} (${smallestRatio.name})`,
      );
      console.log(
        `smallest optimized input: ${String(smallestInput.originalBytes)} B (${smallestInput.name})`,
      );
    }
    if (skipped.length > 0) {
      const largestSkippedInput = skipped.reduce((max, row) =>
        row.originalBytes > max.originalBytes ? row : max,
      );
      console.log(
        `largest skipped input: ${String(largestSkippedInput.originalBytes)} B (${largestSkippedInput.name})`,
      );
    }

    const failures = rows.filter((row) => !row.pass);
    if (failures.length > 0) {
      console.error(
        `threshold check failed for: ${failures.map((row) => `${row.name} (expected ${row.expected}, got ${row.outcome})`).join("; ")}`,
      );
      process.exitCode = 1;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

await main();
