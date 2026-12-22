/**
 * Benchmark: live custom_tool_call_output optimization (Codex Code-Mode).
 *
 * Runs each representative fixture through the real OpenAI transformer
 * (createOpenAiFunctionOutputTransformer) exactly as the proxy would, and
 * reports per-block byte measurements. Reports bytes only; no token-savings
 * claim is made.
 *
 * Run with: npx tsx benchmark/custom-tool-output.bench.ts
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCustomToolOutputFixtures } from "./custom-tool-output-fixtures.js";
import { createOpenAiFunctionOutputTransformer } from "../src/providers/openai-transform.js";
import { resolveToolResultConfig } from "../src/proxy/transformation.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-custom-tool-output-bench-"));
  try {
    const store = new DurableContentStore({ directory });
    await store.initialize();
    const config = resolveToolResultConfig({ enabled: true, storage: store });
    const transformer = createOpenAiFunctionOutputTransformer(config);
    const fixtures = createCustomToolOutputFixtures();

    const header = [
      "fixture",
      "blocks",
      "orig B",
      "deliv B",
      "saved B",
      "ratio",
      "optimized",
    ];
    const widths = [30, 7, 8, 9, 8, 7, 10];
    const format = (cells: readonly string[]): string =>
      cells.map((cell, index) => cell.padEnd(widths[index] ?? 10)).join("  ");
    console.log(
      `defaults: minInputBytes=${String(config.minInputBytes)} minSavingsBytes=${String(config.minSavingsBytes)} minSavingsRatio=${String(config.minSavingsRatio)}`,
    );
    console.log(format(header));
    console.log(format(widths.map((width) => "-".repeat(width))));

    for (const fixture of fixtures) {
      const body = Buffer.from(
        JSON.stringify({
          model: "gpt-5",
          input: [
            {
              type: "custom_tool_call_output",
              call_id: `call_${fixture.name}`,
              output: fixture.blocks.map((text) => ({ type: "input_text", text })),
            },
          ],
        }),
        "utf8",
      );
      const originalBytes = fixture.blocks.reduce(
        (sum, text) => sum + utf8Bytes(text),
        0,
      );
      const outcome = await transformer.transform(body, {
        requestId: "bench",
        requestBytes: body.length,
        signal: new AbortController().signal,
      });
      const optimized = outcome.record.optimizedCustomToolOutputs ?? 0;
      const savedBytes = outcome.record.bytesSaved ?? 0;
      const deliveredBytes = originalBytes - savedBytes;
      console.log(
        format([
          fixture.name,
          String(fixture.blocks.length),
          String(originalBytes),
          String(deliveredBytes),
          String(savedBytes),
          pct(originalBytes === 0 ? 0 : savedBytes / originalBytes),
          optimized > 0 ? `yes (${String(optimized)})` : "no",
        ]),
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

await main();
