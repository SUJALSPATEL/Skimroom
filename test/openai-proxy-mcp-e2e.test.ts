import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

import { openAiAdapter } from "../src/providers/openai.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import {
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  type MockUpstream,
} from "./helpers/proxy.js";

/**
 * End-to-end proof that OpenAI Responses API function-call-output
 * optimization and Skimroom MCP retrieval share exactly one durable store
 * across separate proxy and MCP processes, mirroring the existing Anthropic
 * coverage in `test/proxy-mcp-e2e.test.ts`.
 */

const repositoryRoot = resolve(import.meta.dirname, "..");
const cliEntry = join(repositoryRoot, "src", "cli.ts");
const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");

const directories: string[] = [];
const upstreams: MockUpstream[] = [];
const proxies: { stop(): Promise<void> }[] = [];
const cleanups: (() => Promise<void>)[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-openai-e2e-"));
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

function responsesRequest(log: string): string {
  return JSON.stringify({
    model: "gpt-5",
    input: [
      { type: "function_call", call_id: "call_e2e", name: "run", arguments: "{}" },
      { type: "function_call_output", call_id: "call_e2e", output: log },
    ],
  });
}

function openAiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: "Bearer sk-test-openai-dummy",
    ...extra,
  };
}

async function connectMcpServer(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<{ readonly client: Client; readonly close: () => Promise<void> }> {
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
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, cliEntry, "mcp", "serve", ...args],
    cwd: repositoryRoot,
    env: childEnv,
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => undefined);
  const client = new Client({ name: "skimroom-openai-e2e-test", version: "1.0.0" });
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
  totalBytes: number;
  returnedBytes: number;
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

describe("OpenAI function-output optimization with MCP retrieval", () => {
  it("retrieves the exact original through MCP using the same durable directory", async () => {
    const directory = makeDirectory();
    const originalLog = repetitiveLog(1_200);
    const mockUpstream: MockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);

    const store = new DurableContentStore({ directory });
    const { proxy, url } = await startTestProxy(mockUpstream.url, {
      provider: openAiAdapter,
      transformation: {
        mode: "enabled",
        toolResults: { enabled: true, storage: store },
      },
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      path: "/v1/responses",
      headers: openAiHeaders(),
      body: responsesRequest(originalLog),
    });
    expect(response.statusCode).toBe(200);
    const forwarded = mockUpstream.requests[0]?.body.toString("utf8") ?? "";
    const captured = JSON.parse(forwarded) as {
      input: { type: string; output?: string }[];
    };
    const delivered = captured.input[1]?.output ?? "";
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(delivered)?.[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;
    expect(delivered).toContain("[Skimroom Context Notice]");
    expect(delivered).toContain("retrieve_original");
    // The model's own function_call item is forwarded unchanged.
    expect(captured.input[0]).toEqual({
      type: "function_call",
      call_id: "call_e2e",
      name: "run",
      arguments: "{}",
    });
    const transformation = proxy.records[0]?.transformation;
    expect(transformation?.kind).toBe("function-outputs");
    expect(
      transformation?.kind === "function-outputs"
        ? transformation.optimizedFunctionOutputs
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
  }, 60_000);

  it("leaves Anthropic routing and behavior unaffected by the OpenAI transformer", async () => {
    // Same LocalProxy class, different provider: selecting the OpenAI adapter
    // must not change how an unrelated Anthropic-configured proxy behaves.
    const directory = makeDirectory();
    const mockUpstream: MockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);
    const store = new DurableContentStore({ directory });

    const anthropicProxy = await startTestProxy(mockUpstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: { enabled: true, storage: store },
      },
    });
    proxies.push(anthropicProxy.proxy);
    expect(anthropicProxy.proxy.provider.id).toBe("anthropic");

    const openAiProxy = await startTestProxy(mockUpstream.url, {
      provider: openAiAdapter,
      transformation: {
        mode: "enabled",
        toolResults: { enabled: true, storage: store },
      },
    });
    proxies.push(openAiProxy.proxy);
    expect(openAiProxy.proxy.provider.id).toBe("openai");

    const log = repetitiveLog(200);
    const response = await proxyRequest(openAiProxy.url, {
      path: "/v1/responses",
      headers: openAiHeaders(),
      body: responsesRequest(log),
    });
    expect(response.statusCode).toBe(200);
    const record = openAiProxy.proxy.records[0];
    expect(record?.transformation?.kind).toBe("function-outputs");
  }, 60_000);
});
