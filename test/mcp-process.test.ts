import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

import {
  CONTENT_REFERENCE_PREFIX,
  parseContentReference,
} from "../src/storage/content-store.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const cliEntry = join(repositoryRoot, "src", "cli.ts");
const worker = join(repositoryRoot, "test", "helpers", "restart-worker.ts");
const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");

const directories: string[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-mcp-process-"));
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
  originalRetained?: boolean;
  optimizedContent?: string;
  bytesSaved?: number;
  fatal?: { name: string; message: string };
}

function runWorkerProcess(scenario: string, directory: string): Promise<WorkerResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [tsxCli, worker, scenario, directory], {
      cwd: repositoryRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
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
      if (code !== 0) {
        reject(new Error(`worker exited ${String(code)}: ${stderr || stdout}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as WorkerResult;
        if (parsed.fatal !== undefined) {
          reject(new Error(`worker failed: ${parsed.fatal.message}`));
          return;
        }
        resolvePromise(parsed);
      } catch {
        reject(new Error(`worker produced no JSON: ${stdout} ${stderr}`));
      }
    });
  });
}

function buildEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && key !== "SKIMROOM_STORAGE_DIR") {
      childEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}

interface ConnectedServer {
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly getStderr: () => string;
  readonly close: () => Promise<void>;
}

async function connectCliServer(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<ConnectedServer> {
  const childEnv = buildEnvironment(env);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, cliEntry, "mcp", "serve", ...args],
    cwd: repositoryRoot,
    env: childEnv,
    stderr: "pipe",
  });
  let stderrText = "";
  const stderrStream = transport.stderr as Readable | null;
  stderrStream?.setEncoding("utf8").on("data", (chunk: string) => {
    stderrText += chunk;
  });
  const client = new Client({ name: "skimroom-process-test", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    getStderr: () => stderrText,
    close: async () => {
      await client.close();
    },
  };
}

function textContent(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const blocks = result.content as unknown as readonly unknown[];
  return blocks
    .flatMap((block) => {
      if (typeof block !== "object" || block === null) {
        return [];
      }
      const record = block as Record<string, unknown>;
      return record.type === "text" && typeof record.text === "string"
        ? [record.text]
        : [];
    })
    .join("\n");
}

interface ChunkMetadata {
  reference: string;
  offsetBytes: number;
  returnedBytes: number;
  totalBytes: number;
  hasMore: boolean;
  nextOffsetBytes: number | null;
  contentNotice: string;
}

function chunkMetadata(result: Awaited<ReturnType<Client["callTool"]>>): ChunkMetadata {
  expect(result.structuredContent).toBeUndefined();
  const blocks = result.content as unknown as readonly { text?: string }[];
  return JSON.parse(blocks[0]?.text ?? "") as ChunkMetadata;
}

function chunkText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const blocks = result.content as unknown as readonly unknown[];
  const second = blocks[1] as { type?: unknown; text?: unknown } | undefined;
  if (second === undefined || typeof second.text !== "string") {
    throw new Error("retrieve_original did not return a raw content text block");
  }
  expect(second.type).toBe("text");
  return second.text;
}

async function retrieveFully(
  client: Client,
  reference: string,
  maxBytes: number,
): Promise<string> {
  let offset = 0;
  let reconstructed = "";
  let guard = 0;
  for (;;) {
    guard += 1;
    expect(guard).toBeLessThan(10_000);
    const result = await client.callTool({
      name: "retrieve_original",
      arguments: { reference, offsetBytes: offset, maxBytes },
    });
    expect(result.isError).not.toBe(true);
    const metadata = chunkMetadata(result);
    expect(metadata.offsetBytes).toBe(offset);
    expect(metadata.returnedBytes).toBeLessThanOrEqual(maxBytes);
    expect(metadata.offsetBytes + metadata.returnedBytes).toBeLessThanOrEqual(
      metadata.totalBytes,
    );
    reconstructed += chunkText(result);
    if (!metadata.hasMore) {
      expect(metadata.nextOffsetBytes).toBeNull();
      expect(metadata.offsetBytes + metadata.returnedBytes).toBe(metadata.totalBytes);
      return reconstructed;
    }
    expect(metadata.nextOffsetBytes).toBe(metadata.offsetBytes + metadata.returnedBytes);
    offset = metadata.nextOffsetBytes ?? -1;
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function parseRawLines(stdout: string): Record<string, unknown>[] {
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
  return lines.map((line) => {
    const parsed: unknown = JSON.parse(line);
    expect(typeof parsed).toBe("object");
    expect(parsed).not.toBeNull();
    return parsed as Record<string, unknown>;
  });
}

describe("Skimroom MCP process-level retrieval", () => {
  it("retrieves content optimized by a terminated process through a new MCP server process", async () => {
    const directory = makeDirectory();
    const optimized = await runWorkerProcess("optimize", directory);
    expect(optimized.originalRetained).toBe(true);
    const reference = optimized.reference ?? "";
    expect(parseContentReference(reference)).toBeDefined();
    expect(optimized.optimizedContent).toContain(
      reference.slice(CONTENT_REFERENCE_PREFIX.length).slice(0, 12),
    );

    const server = await connectCliServer(["--storage-dir", directory]);
    try {
      const tools = await server.client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
        "inspect_reference",
        "retrieve_original",
        "storage_statistics",
      ]);

      const inspect = await server.client.callTool({
        name: "inspect_reference",
        arguments: { reference },
      });
      expect(inspect.isError).not.toBe(true);
      expect(inspect.structuredContent).toMatchObject({ reference, available: true });

      const reconstructed = await retrieveFully(server.client, reference, 256);
      expect(sha256(reconstructed)).toBe(
        reference.slice(CONTENT_REFERENCE_PREFIX.length),
      );
      expect(reconstructed).toContain("ERROR payment gateway timeout");

      const stats = await server.client.callTool({
        name: "storage_statistics",
        arguments: {},
      });
      expect(stats.isError).not.toBe(true);
      expect(
        (stats.structuredContent as { entries?: unknown }).entries,
      ).toBeGreaterThanOrEqual(1);
      expect(textContent(stats)).toContain('"entries"');
    } finally {
      await server.close();
    }
    expect(server.getStderr()).not.toContain(reference);
    expect(server.getStderr()).not.toContain("ERROR payment gateway timeout");
  }, 30_000);

  it("reports missing references when the server uses a different storage directory", async () => {
    const sourceDirectory = makeDirectory();
    const otherDirectory = makeDirectory();
    const optimized = await runWorkerProcess("optimize", sourceDirectory);
    const reference = optimized.reference ?? "";
    expect(parseContentReference(reference)).toBeDefined();

    const server = await connectCliServer(["--storage-dir", otherDirectory]);
    try {
      const retrieve = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference },
      });
      expect(retrieve.isError).toBe(true);
      expect(textContent(retrieve)).toContain('"code":"not-found"');

      const inspect = await server.client.callTool({
        name: "inspect_reference",
        arguments: { reference },
      });
      expect(inspect.isError).not.toBe(true);
      expect(inspect.structuredContent).toMatchObject({ reference, available: false });
    } finally {
      await server.close();
    }
  }, 30_000);

  it("shares a live durable directory with concurrent store writers", async () => {
    const directory = makeDirectory();
    const server = await connectCliServer(["--storage-dir", directory]);
    try {
      const writable = new DurableContentStore({ directory });
      const content = "concurrent writer content — Aé中🌍\n".repeat(20);
      const retained = await writable.put(content);

      const retrieved = await retrieveFully(server.client, retained.reference, 32);
      expect(retrieved).toBe(content);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("honors SKIMROOM_STORAGE_DIR and rejects expired and corrupted originals", async () => {
    const directory = makeDirectory();
    const writable = new DurableContentStore({ directory });
    await writable.initialize();
    const live = await writable.put("live content available via environment");
    const expired = await writable.put("expired content", { ttlMs: 1 });
    const corrupted = await writable.put("content to corrupt later");

    // Make the expired entry definitely past its TTL.
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 20);
    });

    const server = await connectCliServer([], {
      SKIMROOM_STORAGE_DIR: directory,
    });
    try {
      const liveResult = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: live.reference },
      });
      expect(liveResult.isError).not.toBe(true);
      expect(chunkText(liveResult)).toBe("live content available via environment");

      // The TTL entry may have been pruned on read; either not-found or expired
      // is a valid typed failure, but it must never return the expired content.
      const expiredResult = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: expired.reference },
      });
      expect(expiredResult.isError).toBe(true);
      const expiredText = textContent(expiredResult);
      expect(expiredText).toMatch(/"code":"(expired|not-found)"/);
      expect(expiredText).not.toContain("expired content");

      const digest = corrupted.reference.slice(CONTENT_REFERENCE_PREFIX.length);
      writeFileSync(
        join(directory, "blobs", digest.slice(0, 2), digest),
        "corrupted bytes",
        "utf8",
      );
      const corruptedResult = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: corrupted.reference },
      });
      expect(corruptedResult.isError).toBe(true);
      expect(textContent(corruptedResult)).toContain('"code":"integrity"');
      expect(textContent(corruptedResult)).not.toContain("corrupted bytes");
      expect(textContent(corruptedResult)).not.toContain("content to corrupt later");
      expect(textContent(corruptedResult)).not.toContain(directory);
    } finally {
      await server.close();
    }
    expect(server.getStderr()).not.toContain(directory);
  }, 30_000);

  it("lets --storage-dir take precedence over SKIMROOM_STORAGE_DIR", async () => {
    const optionDirectory = makeDirectory();
    const envDirectory = makeDirectory();
    const writable = new DurableContentStore({ directory: optionDirectory });
    const retained = await writable.put("stored in option directory");

    const server = await connectCliServer(["--storage-dir", optionDirectory], {
      SKIMROOM_STORAGE_DIR: envDirectory,
    });
    try {
      const result = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: retained.reference },
      });
      expect(result.isError).not.toBe(true);
      expect(chunkText(result)).toBe("stored in option directory");
    } finally {
      await server.close();
    }
  }, 30_000);

  it("writes only JSON-RPC protocol messages to STDOUT while the CLI serves", async () => {
    const directory = makeDirectory();
    const writable = new DurableContentStore({ directory });
    const retained = await writable.put("raw stdout protocol fidelity content");

    const child = spawn(
      process.execPath,
      [tsxCli, cliEntry, "mcp", "serve", "--storage-dir", directory],
      {
        cwd: repositoryRoot,
        env: buildEnvironment({}),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let rawStdout = "";
    let rawStderr = "";
    let lineBuffer = "";
    const responses: Record<string, unknown>[] = [];
    const waiters: (() => void)[] = [];
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      rawStdout += chunk;
      lineBuffer += chunk;
      for (;;) {
        const newline = lineBuffer.indexOf("\n");
        if (newline === -1) {
          break;
        }
        const line = lineBuffer.slice(0, newline).replace(/\r$/, "");
        lineBuffer = lineBuffer.slice(newline + 1);
        if (line.length > 0) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      while (waiters.length > 0) {
        waiters.shift()?.();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      rawStderr += chunk;
    });

    const waitForResponse = async (id: number): Promise<Record<string, unknown>> => {
      for (;;) {
        const found = responses.find((message) => message.id === id);
        if (found !== undefined) {
          return found;
        }
        await new Promise<void>((resolvePromise) => {
          waiters.push(resolvePromise);
        });
      }
    };

    const exited = new Promise<number | null>((resolvePromise, reject) => {
      child.on("error", reject);
      child.on("close", (code) => {
        resolvePromise(code);
      });
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw-stdout-test", version: "1.0.0" },
        },
      })}\n`,
    );
    const initialized = await waitForResponse(1);
    expect(initialized.error).toBeUndefined();
    expect(initialized.result).toMatchObject({
      serverInfo: { name: "skimroom" },
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "retrieve_original",
          arguments: { reference: retained.reference },
        },
      })}\n`,
    );
    const callResponse = await waitForResponse(2);
    expect(callResponse.error).toBeUndefined();
    expect(JSON.stringify(callResponse.result)).toContain(
      "raw stdout protocol fidelity content",
    );

    child.stdin.end();
    const exitCode = await exited;
    expect(exitCode).toBe(0);
    // Every complete line was parsed as JSON-RPC; a trailing fragment would
    // have corrupted the protocol stream and failed the parse above.
    expect(lineBuffer.replace(/\r?\n/g, "")).toBe("");
    for (const response of responses) {
      expect(response.jsonrpc).toBe("2.0");
    }
    expect(rawStdout.length).toBeGreaterThan(0);
    expect(rawStderr).toContain("running on STDIO");
    expect(rawStderr).not.toContain(retained.reference);
    expect(rawStderr).not.toContain("raw stdout protocol fidelity content");
  }, 30_000);

  it("exits nonzero on startup configuration failure without writing to STDOUT", async () => {
    const directory = makeDirectory();
    const blocker = join(directory, "blocker");
    writeFileSync(blocker, "file", "utf8");
    const invalidDirectory = join(blocker, "storage");

    const child = spawn(
      process.execPath,
      [tsxCli, cliEntry, "mcp", "serve", "--storage-dir", invalidDirectory],
      {
        cwd: repositoryRoot,
        env: buildEnvironment({}),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.end();
    const code = await new Promise<number | null>((resolvePromise, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => {
        resolvePromise(exitCode);
      });
    });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("failed to initialize persistent storage");
    expect(stderr).not.toContain(invalidDirectory);

    const missingConfig = spawn(process.execPath, [tsxCli, cliEntry, "mcp", "serve"], {
      cwd: repositoryRoot,
      env: buildEnvironment({}),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let missingStdout = "";
    let missingStderr = "";
    missingConfig.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      missingStdout += chunk;
    });
    missingConfig.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      missingStderr += chunk;
    });
    missingConfig.stdin.end();
    const missingCode = await new Promise<number | null>((resolvePromise, reject) => {
      missingConfig.on("error", reject);
      missingConfig.on("close", (exitCode) => {
        resolvePromise(exitCode);
      });
    });
    expect(missingCode).toBe(1);
    expect(missingStdout).toBe("");
    expect(missingStderr).toContain("persistent storage is not configured");
  }, 30_000);

  it("handles malformed input and disconnects without corrupting STDOUT", async () => {
    const directory = makeDirectory();
    const server = await connectCliServer(["--storage-dir", directory]);
    try {
      const invalidReference = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: "not-a-reference" },
      });
      expect(invalidReference.isError).toBe(true);
      expect(textContent(invalidReference)).toContain('"code":"invalid-reference"');

      const invalidLimit = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: "not-a-reference", maxBytes: 999_999 },
      });
      expect(invalidLimit.isError).toBe(true);
      expect(textContent(invalidLimit)).toContain("Input validation error");
    } finally {
      await server.close();
    }

    const child = spawn(
      process.execPath,
      [tsxCli, cliEntry, "mcp", "serve", "--storage-dir", directory],
      {
        cwd: repositoryRoot,
        env: buildEnvironment({}),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.write("{ not json\n");
    child.stdin.end();
    const code = await new Promise<number | null>((resolvePromise, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => {
        resolvePromise(exitCode);
      });
    });
    expect(code).toBe(0);
    // The malformed line was rejected by the transport; no diagnostic leaked
    // onto STDOUT, and any STDOUT content is protocol-only JSON-RPC.
    const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
    expect(lines.length).toBeLessThanOrEqual(1);
    for (const message of parseRawLines(stdout)) {
      expect(message.jsonrpc).toBe("2.0");
    }
    expect(stderr).not.toContain("not json");
  }, 30_000);

  it("rejects malformed references and retrieval limits in a real server process", async () => {
    const directory = makeDirectory();
    const writable = new DurableContentStore({ directory });
    const retained = await writable.put("héllo 🌍 offset checks");
    const server = await connectCliServer(["--storage-dir", directory]);
    try {
      // Byte 2 is the continuation byte of the two-byte "é" sequence.
      const invalidOffset = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: retained.reference, offsetBytes: 2 },
      });
      expect(invalidOffset.isError).toBe(true);
      expect(textContent(invalidOffset)).toContain('"code":"invalid-offset"');

      const beyondEnd = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: retained.reference, offsetBytes: 10_000 },
      });
      expect(beyondEnd.isError).toBe(true);
      expect(textContent(beyondEnd)).toContain('"code":"invalid-offset"');

      const tooLarge = await server.client.callTool({
        name: "retrieve_original",
        arguments: { reference: retained.reference, maxBytes: 65_537 },
      });
      expect(tooLarge.isError).toBe(true);
      expect(textContent(tooLarge).length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("reports server identity and instructions over the real STDIO handshake", async () => {
    const directory = makeDirectory();
    const server = await connectCliServer(["--storage-dir", directory]);
    try {
      expect(server.client.getServerVersion()).toMatchObject({ name: "skimroom" });
      const instructions = server.client.getInstructions();
      expect(instructions).toContain("retrieve_original");
      expect(instructions).toContain("untrusted");
    } finally {
      await server.close();
    }
  }, 30_000);
});
