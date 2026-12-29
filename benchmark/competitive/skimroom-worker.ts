/**
 * Runs request sequences through the real provider transformers in a process of
 * its own, so that peak memory describes Skimroom and not the whole harness.
 *
 * argv: input file, output file.
 */
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAnthropicToolResultTransformer } from "../../src/providers/anthropic-transform.js";
import { createGeminiFunctionResponseTransformer } from "../../src/providers/gemini-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../../src/providers/openai-transform.js";
import { resolveToolResultConfig } from "../../src/proxy/transformation.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";
import type { WorkerInput, WorkerOutput } from "./runners.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (inputPath === undefined || outputPath === undefined)
  throw new Error("usage: skimroom-worker <input> <output>");
const input = JSON.parse(readFileSync(inputPath, "utf8")) as WorkerInput;
const directory = mkdtempSync(join(tmpdir(), "skimroom-competitive-"));

function directoryBytes(path: string): number {
  return readdirSync(path, { recursive: true, withFileTypes: true }).reduce(
    (sum, entry) =>
      entry.isFile() ? sum + statSync(join(entry.parentPath, entry.name)).size : sum,
    0,
  );
}

try {
  const storage = new DurableContentStore({ directory });
  await storage.initialize();
  const baselineRssBytes = process.memoryUsage().rss;
  const config = resolveToolResultConfig({
    ...input.options,
    enabled: true,
    strategies: input.strategies,
    storage,
  } as Parameters<typeof resolveToolResultConfig>[0]);
  const transformers = {
    anthropic: createAnthropicToolResultTransformer(config),
    openai: createOpenAiFunctionOutputTransformer(config),
    gemini: createGeminiFunctionResponseTransformer(config),
  };
  const sequences: WorkerOutput["sequences"] = [];
  for (const sequence of input.sequences) {
    const steps: WorkerOutput["sequences"][number]["steps"] = [];
    for (const body of sequence.bodies) {
      const buffer = Buffer.from(body, "utf8");
      const started = performance.now();
      const outcome = await transformers[sequence.provider].transform(buffer, {
        requestId: "benchmark",
        requestBytes: buffer.length,
        signal: new AbortController().signal,
      });
      const ms = performance.now() - started;
      steps.push({
        body: outcome.kind === "transformed" ? outcome.body.toString("utf8") : body,
        ms,
        note: outcome.record.outcomes
          .map((entry) => `${entry.strategy ?? "none"}:${entry.status}`)
          .join(","),
        strategies: outcome.record.outcomes.flatMap((entry) =>
          entry.status === "optimized" ? [entry.strategy ?? "none"] : [],
        ),
      });
    }
    sequences.push({ id: sequence.id, steps });
  }
  const output: WorkerOutput = {
    sequences,
    peakRssBytes: process.resourceUsage().maxRSS * 1024,
    baselineRssBytes,
    storedBytes: directoryBytes(directory),
    acceptedOptions: Object.keys(config).filter((key) => key !== "storage"),
  };
  writeFileSync(outputPath, JSON.stringify(output));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
