import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "..");
const worker = join(repositoryRoot, "test", "helpers", "restart-worker.ts");
const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");

const directories: string[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-restart-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

interface WorkerResult {
  reference?: string;
  bytes?: number;
  deduplicated?: boolean;
  content?: string;
  ok?: boolean;
  error?: { name: string; code?: string; message: string };
  fatal?: { name: string; message: string };
  originalRetained?: boolean;
  optimizedContent?: string;
  bytesSaved?: number;
}

/** Runs one scenario in a fresh Node.js process and returns its JSON output. */
function runWorker(
  scenario: string,
  directory: string,
  ...args: string[]
): Promise<WorkerResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [tsxCli, worker, scenario, directory, ...args],
      { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let parsed: WorkerResult | undefined;
      try {
        parsed = JSON.parse(stdout) as WorkerResult;
      } catch {
        // Fall through to the error below.
      }
      if (code !== 0 && parsed === undefined) {
        reject(new Error(`worker exited ${String(code)}: ${stderr || stdout}`));
        return;
      }
      if (parsed === undefined) {
        reject(new Error(`worker produced no JSON: ${stdout} ${stderr}`));
        return;
      }
      if (parsed.fatal !== undefined) {
        reject(new Error(`worker failed: ${parsed.fatal.message}`));
        return;
      }
      resolvePromise(parsed);
    });
  });
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

describe("durable content store: cross-process restart", () => {
  it("retrieves an original written by a previous process", async () => {
    const directory = makeDirectory();
    const content = "original content that must survive process exit\n".repeat(20);

    const write = await runWorker("store", directory, content);
    expect(write.reference).toBe("skimroom://v1/" + sha256(content));
    expect(write.content).toBe(content);

    const read = await runWorker("retrieve", directory, write.reference ?? "");
    expect(read.ok).toBe(true);
    expect(read.content).toBe(content);
  }, 20_000);

  it("deduplicates content written by a different process", async () => {
    const directory = makeDirectory();
    const content = "shared original";
    const first = await runWorker("store", directory, content);
    expect(first.deduplicated).toBe(false);
    const second = await runWorker("store", directory, content);
    expect(second.reference).toBe(first.reference);
    expect(second.deduplicated).toBe(true);
  }, 20_000);

  it("reports a missing reference from a previous process with a typed error", async () => {
    const directory = makeDirectory();
    const bogus = "skimroom://v1/" + "d".repeat(64);
    const read = await runWorker("retrieve", directory, bogus);
    expect(read.ok).toBe(false);
    expect(read.error?.name).toBe("ContentNotFoundError");
    expect(read.error?.code).toBe("not-found");
  }, 20_000);

  it("keeps a reversible optimization retrievable by the next process through the SDK", async () => {
    const directory = makeDirectory();
    const optimized = await runWorker("optimize", directory);
    expect(optimized.originalRetained).toBe(true);
    expect(optimized.reference).toBeDefined();
    expect(optimized.optimizedContent).toContain(
      (optimized.reference ?? "").replace("skimroom://v1/", "").slice(0, 12),
    );
    expect(optimized.bytesSaved).toBeGreaterThan(0);

    const retrieved = await runWorker(
      "retrieve-sdk",
      directory,
      optimized.reference ?? "",
    );
    expect(retrieved.ok).toBe(true);
    expect(retrieved.content).toBeDefined();
    expect(sha256(retrieved.content ?? "")).toBe(
      (optimized.reference ?? "").replace("skimroom://v1/", ""),
    );
    expect(retrieved.content).toContain("ERROR payment gateway timeout");
  }, 20_000);
});
