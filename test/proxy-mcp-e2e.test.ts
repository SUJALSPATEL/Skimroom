import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

import { DurableContentStore } from "../src/storage/durable-content-store.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  type MockUpstream,
} from "./helpers/proxy.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const cliEntry = join(repositoryRoot, "src", "cli.ts");
const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");

const directories: string[] = [];
const upstreams: MockUpstream[] = [];
const proxies: { stop(): Promise<void> }[] = [];
const cleanups: (() => Promise<void>)[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-e2e-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  for (const proxy of proxies.splice(0)) {
    await proxy.stop();
  }
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

function repetitiveLog(lines: number): string {
  return Array.from(
    { length: lines },
    (_, index) =>
      `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
  ).join("\n");
}

function logRequest(log: string): string {
  return JSON.stringify({
    model: "claude-sonnet-5",
    max_tokens: 512,
    messages: [
      { role: "user", content: [{ type: "text", text: "run the task" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_e2e", name: "run", input: { cmd: "x" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_e2e", content: log }],
      },
    ],
  });
}

function buildEnvironment(
  env: Readonly<Record<string, string | undefined>> = {},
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

async function waitForStdout(
  child: ReturnType<typeof spawn>,
  predicate: (output: string) => boolean,
  timeoutMs = 15_000,
): Promise<string> {
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const deadline = Date.now() + timeoutMs;
  while (!predicate(output)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for CLI output; saw: ${output}`);
    }
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 10);
    });
  }
  return output;
}

function stopChild(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolveStop) => {
    if (child.exitCode !== null) {
      resolveStop();
      return;
    }
    child.once("exit", () => {
      resolveStop();
    });
    child.kill();
  });
}

interface ConnectedMcp {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

async function connectMcpServer(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<ConnectedMcp> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, cliEntry, "mcp", "serve", ...args],
    cwd: repositoryRoot,
    env: buildEnvironment(env),
    stderr: "pipe",
  });
  const stderrStream = transport.stderr as Readable | null;
  stderrStream?.on("data", () => undefined);
  const client = new Client({ name: "skimroom-e2e-test", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}

interface ChunkMetadata {
  reference: string;
  offsetBytes: number;
  returnedBytes: number;
  totalBytes: number;
  hasMore: boolean;
  nextOffsetBytes: number | null;
}

function chunkMetadata(result: Awaited<ReturnType<Client["callTool"]>>): ChunkMetadata {
  const blocks = result.content as unknown as readonly { text?: string }[];
  return JSON.parse(blocks[0]?.text ?? "") as ChunkMetadata;
}

function chunkText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const blocks = result.content as unknown as readonly unknown[];
  const second = blocks[1] as { type?: unknown; text?: unknown } | undefined;
  if (second === undefined || typeof second.text !== "string") {
    throw new Error("retrieve_original did not return a raw text block");
  }
  return second.text;
}

async function retrieveFully(
  client: Client,
  reference: string,
  maxBytes: number,
): Promise<string> {
  let offsetBytes: number | undefined;
  const parts: string[] = [];
  for (;;) {
    const args: { reference: string; maxBytes: number; offsetBytes?: number } = {
      reference,
      maxBytes,
    };
    if (offsetBytes !== undefined) {
      args.offsetBytes = offsetBytes;
    }
    const result = await client.callTool({ name: "retrieve_original", arguments: args });
    const metadata = chunkMetadata(result);
    const text = chunkText(result);
    expect(Buffer.byteLength(text, "utf8")).toBe(metadata.returnedBytes);
    parts.push(text);
    if (!metadata.hasMore) {
      return parts.join("");
    }
    if (metadata.nextOffsetBytes === null) {
      throw new Error("hasMore without nextOffsetBytes");
    }
    offsetBytes = metadata.nextOffsetBytes;
  }
}

describe("live tool-result optimization with MCP retrieval", () => {
  it("retrieves the exact original through MCP using the same durable directory", async () => {
    const directory = makeDirectory();
    const originalLog = repetitiveLog(1_200);
    const mockUpstream: MockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);

    const store = new DurableContentStore({ directory });
    const { proxy, url } = await startTestProxy(mockUpstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: { enabled: true, storage: store },
      },
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: logRequest(originalLog),
    });
    expect(response.statusCode).toBe(200);
    const forwarded = mockUpstream.requests[0]?.body.toString("utf8") ?? "";
    const captured = JSON.parse(forwarded) as {
      messages: { content: { content?: string }[] }[];
    };
    const delivered = captured.messages[2]?.content[0]?.content ?? "";
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(delivered)?.[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;
    expect(delivered).toContain("[Skimroom Context Notice]");
    expect(delivered).toContain("retrieve_original");
    const transformation = proxy.records[0]?.transformation;
    expect(transformation?.kind).toBe("tool-results");
    expect(
      transformation?.kind === "tool-results"
        ? transformation.optimizedToolResults
        : undefined,
    ).toBe(1);

    // A separate MCP server process reads the same durable directory.
    const mcp = await connectMcpServer(["--storage-dir", directory]);
    cleanups.push(mcp.close);
    const tools = await mcp.client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("retrieve_original");
    const retrieved = await retrieveFully(mcp.client, reference, 16_000);
    expect(retrieved).toBe(originalLog);
    expect(Buffer.byteLength(retrieved, "utf8")).toBe(
      Buffer.byteLength(originalLog, "utf8"),
    );
    // The retrieval tool exposes the original as a result, not instructions;
    // its structured metadata identifies the reference and exact byte size.
    const firstChunk = await mcp.client.callTool({
      name: "retrieve_original",
      arguments: { reference, maxBytes: 16_000 },
    });
    expect(chunkMetadata(firstChunk).reference).toBe(reference);
    expect(chunkMetadata(firstChunk).totalBytes).toBe(
      Buffer.byteLength(originalLog, "utf8"),
    );
  }, 60_000);

  it("retrieves with the shared SKIMROOM_STORAGE_DIR environment variable", async () => {
    const directory = makeDirectory();
    const originalLog = repetitiveLog(600);
    const mockUpstream: MockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);
    const store = new DurableContentStore({ directory });
    const { proxy, url } = await startTestProxy(mockUpstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: { enabled: true, storage: store },
      },
    });
    proxies.push(proxy);

    await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: logRequest(originalLog),
    });
    const forwarded = (mockUpstream.requests[0]?.body.toString("utf8") ?? "").slice();
    const parsed = JSON.parse(forwarded) as {
      messages: { content: { content?: string }[] }[];
    };
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(
      parsed.messages[2]?.content[0]?.content ?? "",
    )?.[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;

    const mcp = await connectMcpServer([], { SKIMROOM_STORAGE_DIR: directory });
    cleanups.push(mcp.close);
    const retrieved = await retrieveFully(mcp.client, reference, 8_000);
    expect(retrieved).toBe(originalLog);
  }, 60_000);

  it("retrieves the original after the proxy is stopped and a new proxy starts", async () => {
    const directory = makeDirectory();
    const originalLog = repetitiveLog(500);
    const mockUpstream: MockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);

    const firstProxy = await startTestProxy(mockUpstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: {
          enabled: true,
          storage: new DurableContentStore({ directory }),
        },
      },
    });
    proxies.push(firstProxy.proxy);
    const originalRequest = logRequest(originalLog);
    await proxyRequest(firstProxy.url, {
      headers: anthropicHeaders(),
      body: originalRequest,
    });
    const parsedFirst = JSON.parse(
      mockUpstream.requests[0]?.body.toString("utf8") ?? "{}",
    ) as { messages: { content: { content?: string }[] }[] };
    const delivered = parsedFirst.messages[2]?.content[0]?.content ?? "";
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(delivered)?.[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;

    // Stop the proxy entirely, then start a fresh proxy instance pointed at the
    // same durable directory (simulating a process restart).
    await firstProxy.proxy.stop();
    proxies.splice(proxies.indexOf(firstProxy.proxy), 1);
    const restarted = await startTestProxy(mockUpstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: {
          enabled: true,
          storage: new DurableContentStore({ directory }),
        },
      },
    });
    proxies.push(restarted.proxy);
    await proxyRequest(restarted.url, {
      headers: anthropicHeaders(),
      body: originalRequest,
    });
    const parsedSecond = JSON.parse(
      mockUpstream.requests[1]?.body.toString("utf8") ?? "{}",
    ) as { messages: { content: { content?: string }[] }[] };
    // Deterministic output: the restarted proxy produces identical bytes and
    // therefore the same content-addressed reference.
    expect(parsedSecond.messages[2]?.content[0]?.content).toBe(delivered);

    const mcp = await connectMcpServer(["--storage-dir", directory]);
    cleanups.push(mcp.close);
    expect(await retrieveFully(mcp.client, reference, 16_000)).toBe(originalLog);
  }, 60_000);

  it("supports the CLI proxy start flags with durable storage and an MCP warning", async () => {
    const directory = makeDirectory();
    const mockUpstream: MockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);

    const child = spawn(
      process.execPath,
      [
        tsxCli,
        cliEntry,
        "proxy",
        "start",
        "--port",
        "0",
        "--upstream-url",
        mockUpstream.url,
        "--optimize-tool-results",
        "--tool-result-strategies",
        "log-compaction",
        "--storage-dir",
        directory,
      ],
      {
        cwd: repositoryRoot,
        env: buildEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    cleanups.push(async () => {
      await stopChild(child);
    });

    const output = await waitForStdout(child, (text) => text.includes("Status: Running"));
    expect(output).toContain("Mode: Tool-result optimization");
    expect(output).toContain("Optimization: Live tool-result optimization");
    expect(stderr).toContain("Skimroom live tool-result optimization");
    expect(stderr).toContain("durable storage");
    expect(stderr).toContain("cannot verify");
    expect(stderr).toContain("retrieve_original");
    const address = /Address: (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
    expect(address).toBeDefined();
    if (address === undefined) return;

    const originalLog = repetitiveLog(700);
    const response = await proxyRequest(address, {
      headers: anthropicHeaders(),
      body: logRequest(originalLog),
    });
    expect(response.statusCode).toBe(200);
    const forwarded = JSON.parse(
      mockUpstream.requests[0]?.body.toString("utf8") ?? "{}",
    ) as { messages: { content: { content?: string }[] }[] };
    const delivered = forwarded.messages[2]?.content[0]?.content ?? "";
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(delivered)?.[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;

    const status = await proxyRequest(address, {
      method: "GET",
      path: "/__skimroom/status",
    });
    expect(JSON.parse(status.bodyText)).toMatchObject({
      mode: "tool-results",
      optimization: "tool-results",
    });

    // The same storage directory serves MCP retrieval while the CLI proxy is
    // still running.
    const mcp = await connectMcpServer(["--storage-dir", directory]);
    cleanups.push(mcp.close);
    expect(await retrieveFully(mcp.client, reference, 16_000)).toBe(originalLog);
  }, 60_000);
});
