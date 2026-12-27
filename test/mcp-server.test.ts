import {
  Client,
  InMemoryTransport,
  type CallToolResult,
} from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

import { createSkimroomMcpServer, SKIMROOM_MCP_SERVER_NAME } from "../src/mcp/server.js";
import type { McpRetrievalLimits } from "../src/mcp/retrieval.js";
import {
  contentReferenceFromDigest,
  type ContentReference,
  type ContentStore,
  type RetainOptions,
} from "../src/storage/content-store.js";
import { ContentExpiryUnknownError } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { VERSION } from "../src/version.js";

interface Connection {
  readonly client: Client;
  readonly close: () => Promise<void>;
}

async function connect(
  store: ContentStore,
  retrievalLimits?: McpRetrievalLimits,
): Promise<Connection> {
  const server = createSkimroomMcpServer({
    store,
    ...(retrievalLimits === undefined ? {} : { retrievalLimits }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "skimroom-test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function textBlocks(result: CallToolResult): string[] {
  const texts: string[] = [];
  for (const block of result.content) {
    if (block.type === "text") {
      texts.push(block.text);
    }
  }
  return texts;
}

function structured(result: CallToolResult): unknown {
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent;
}

function errorPayload(result: CallToolResult): {
  error: { code: string; message: string };
} {
  expect(result.isError).toBe(true);
  const [text] = textBlocks(result);
  expect(text).toBeDefined();
  return JSON.parse(text ?? "") as { error: { code: string; message: string } };
}

function makeStore(content: string, options?: RetainOptions): InMemoryContentStore {
  const store = new InMemoryContentStore();
  store.put(content, options);
  return store;
}

const MISSING_REFERENCE = contentReferenceFromDigest("a".repeat(64));

describe("Skimroom MCP server: protocol and discovery", () => {
  it("initializes with server identity, instructions, and tools capability", async () => {
    const connection = await connect(new InMemoryContentStore());
    try {
      expect(connection.client.getServerVersion()).toEqual({
        name: SKIMROOM_MCP_SERVER_NAME,
        version: VERSION,
      });
      expect(connection.client.getServerCapabilities()?.tools).toBeDefined();
      const instructions = connection.client.getInstructions();
      expect(instructions).toContain("retrieve_original");
      expect(instructions).toContain("inspect_reference");
      expect(instructions).toContain("storage_statistics");
      expect(instructions).toContain("16384 bytes");
      expect(instructions).toContain("65536 bytes");
      expect(instructions).toContain("nextOffsetBytes");
      expect(instructions).toContain("untrusted external data");
      expect(instructions).toContain("filesystem paths");
    } finally {
      await connection.close();
    }
  });

  it("advertises only the three read-only tools with typed schemas", async () => {
    const connection = await connect(new InMemoryContentStore());
    try {
      const { tools } = await connection.client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "inspect_reference",
        "retrieve_original",
        "storage_statistics",
      ]);
      for (const tool of tools) {
        expect(tool.description).toBeTruthy();
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        });
        expect(tool.inputSchema).toMatchObject({ type: "object" });
      }

      const retrieve = tools.find((tool) => tool.name === "retrieve_original");
      expect(retrieve?.description).toContain("untrusted external data");
      expect(retrieve?.inputSchema).toMatchObject({
        type: "object",
        required: ["reference"],
        properties: {
          reference: { type: "string" },
          offsetBytes: { type: "integer", minimum: 0 },
          maxBytes: { type: "integer", minimum: 4, maximum: 65536 },
        },
      });

      const inspect = tools.find((tool) => tool.name === "inspect_reference");
      expect(inspect?.inputSchema).toMatchObject({
        type: "object",
        required: ["reference"],
        properties: { reference: { type: "string" } },
      });
      expect(inspect?.outputSchema).toMatchObject({
        type: "object",
        required: ["reference", "available"],
      });
      const stats = tools.find((tool) => tool.name === "storage_statistics");
      expect(stats?.inputSchema).toMatchObject({ type: "object" });
      expect(stats?.outputSchema).toMatchObject({ type: "object" });
    } finally {
      await connection.close();
    }
  });
});

describe("Skimroom MCP server: retrieve_original", () => {
  interface RetrieveOutput {
    reference: string;
    offsetBytes: number;
    returnedBytes: number;
    totalBytes: number;
    hasMore: boolean;
    nextOffsetBytes: number | null;
    contentNotice: string;
  }

  async function retrieve(
    client: Client,
    args: Record<string, unknown>,
  ): Promise<{ result: CallToolResult; output: RetrieveOutput | undefined }> {
    const result = await client.callTool({ name: "retrieve_original", arguments: args });
    return {
      result,
      output: result.isError === true ? undefined : metadata(result),
    };
  }

  function metadata(result: CallToolResult): RetrieveOutput {
    expect(result.isError).toBeUndefined();
    return JSON.parse(textBlocks(result)[0] ?? "") as RetrieveOutput;
  }

  // Claude Code 2.1.358 and Codex 0.172.0 give the model structuredContent
  // instead of `content` whenever it is present, and an outputSchema obliges
  // the server to send it. Either one would hide the original from the model.
  it("returns the original as text, with no structuredContent or outputSchema", async () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put("the original text");
    const connection = await connect(store);
    try {
      const { tools } = await connection.client.listTools();
      const tool = tools.find(({ name }) => name === "retrieve_original");
      expect(tool).toBeDefined();
      expect(tool).not.toHaveProperty("outputSchema");

      const { result } = await retrieve(connection.client, { reference });
      expect(result).not.toHaveProperty("structuredContent");
      expect(result.content).toEqual([
        { type: "text", text: expect.any(String) as string },
        { type: "text", text: "the original text" },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("keeps Skimroom's own notices out of the original block", async () => {
    const store = new InMemoryContentStore();
    const content = "plain tool output\r\n\ttab, trailing space \n";
    const { reference } = store.put(content);
    const connection = await connect(store);
    try {
      const { result, output } = await retrieve(connection.client, { reference });
      const [, original] = textBlocks(result);
      expect(
        Buffer.from(original ?? "", "utf8").equals(Buffer.from(content, "utf8")),
      ).toBe(true);
      expect(original).not.toContain("[Skimroom Context Notice]");
      expect(original).not.toContain(output?.contentNotice);
      expect(original).not.toContain(reference);
    } finally {
      await connection.close();
    }
  });

  it("never returns more than the 64 KiB ceiling of a large original", async () => {
    const store = new InMemoryContentStore();
    const content = "é中🌍x".repeat(40_000);
    const { reference } = store.put(content);
    const connection = await connect(store);
    try {
      const { result, output } = await retrieve(connection.client, {
        reference,
        maxBytes: 65_536,
      });
      const returned = Buffer.byteLength(textBlocks(result)[1] ?? "", "utf8");
      expect(returned).toBeLessThanOrEqual(65_536);
      expect(returned).toBeGreaterThan(65_536 - 4);
      expect(output).toMatchObject({
        returnedBytes: returned,
        totalBytes: Buffer.byteLength(content, "utf8"),
        hasMore: true,
        nextOffsetBytes: returned,
      });

      const tooLarge = await retrieve(connection.client, { reference, maxBytes: 65_537 });
      expect(tooLarge.result.isError).toBe(true);
      expect(textBlocks(tooLarge.result).join("")).not.toContain("é中🌍x");
    } finally {
      await connection.close();
    }
  });

  it("returns metadata and exact content for a short original", async () => {
    const content = "Hello, 世界 🌍!\nSecond line.";
    const store = makeStore(content);
    const reference = store.put(content).reference;
    const connection = await connect(store);
    try {
      const result = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference },
      });
      const output = metadata(result);
      expect(output).toMatchObject({
        reference,
        offsetBytes: 0,
        returnedBytes: Buffer.byteLength(content, "utf8"),
        totalBytes: Buffer.byteLength(content, "utf8"),
        hasMore: false,
        nextOffsetBytes: null,
      });
      expect(output.contentNotice).toContain("untrusted external data");
      const blocks = textBlocks(result);
      expect(blocks).toHaveLength(2);
      expect(blocks[1]).toBe(content);
    } finally {
      await connection.close();
    }
  });

  it("uses the 16 KiB default and can reconstruct a large original exactly", async () => {
    const content =
      Array.from(
        { length: 1_000 },
        (_, index) =>
          `entry ${String(index).padStart(4, "0")}: αβγ 中文 🌍 ${"x".repeat(20)}\n`,
      ).join("") + "end";
    const totalBytes = Buffer.byteLength(content, "utf8");
    expect(totalBytes).toBeGreaterThan(3 * 16 * 1024);
    expect(totalBytes).toBeLessThan(64 * 1024);

    const store = new InMemoryContentStore();
    const { reference } = store.put(content);
    const connection = await connect(store);
    try {
      const collected: string[] = [];
      let offsetBytes: number | undefined;
      let calls = 0;
      for (;;) {
        const { result, output } = await retrieve(connection.client, {
          reference,
          ...(offsetBytes === undefined ? {} : { offsetBytes }),
        });
        expect(output).toBeDefined();
        if (output === undefined) break;
        expect(output.reference).toBe(reference);
        expect(output.totalBytes).toBe(totalBytes);
        expect(output.offsetBytes).toBe(offsetBytes ?? 0);
        expect(output.returnedBytes).toBe(
          Buffer.byteLength(textBlocks(result)[1] ?? "", "utf8"),
        );
        expect(output.returnedBytes).toBeLessThanOrEqual(16 * 1024);
        expect(output.contentNotice).toContain("untrusted external data");
        if (output.hasMore) {
          // A full chunk backs up at most three bytes to stay on a UTF-8 boundary.
          expect(output.returnedBytes).toBeGreaterThan(16 * 1024 - 4);
        }
        // Successive text chunks concatenate to the exact original.
        collected.push(textBlocks(result)[1] ?? "");
        calls += 1;
        if (!output.hasMore) {
          expect(output.nextOffsetBytes).toBeNull();
          break;
        }
        expect(output.nextOffsetBytes).toBe(output.offsetBytes + output.returnedBytes);
        offsetBytes = output.nextOffsetBytes ?? undefined;
      }
      expect(calls).toBeGreaterThanOrEqual(Math.ceil(totalBytes / (16 * 1024)));
      expect(calls).toBeLessThanOrEqual(Math.ceil(totalBytes / (16 * 1024)) + 1);
      expect(collected.join("")).toBe(content);
    } finally {
      await connection.close();
    }
  });

  it("paginates Unicode content through the protocol without corrupting characters", async () => {
    const content = "Aé中🌍B".repeat(12);
    const store = makeStore(content);
    const reference = store.put(content).reference;
    const connection = await connect(store);
    try {
      const collected: string[] = [];
      let offsetBytes: number | undefined;
      let calls = 0;
      for (;;) {
        const { result, output } = await retrieve(connection.client, {
          reference,
          maxBytes: 5,
          ...(offsetBytes === undefined ? {} : { offsetBytes }),
        });
        if (output === undefined) break;
        const chunk = textBlocks(result)[1] ?? "";
        expect(chunk).not.toContain("�");
        expect(Buffer.byteLength(chunk, "utf8")).toBe(output.returnedBytes);
        expect(output.returnedBytes).toBeLessThanOrEqual(5);
        collected.push(chunk);
        calls += 1;
        if (!output.hasMore) break;
        expect(output.nextOffsetBytes).toBe(output.offsetBytes + output.returnedBytes);
        offsetBytes = output.nextOffsetBytes ?? undefined;
      }
      expect(calls).toBeGreaterThan(10);
      expect(collected.join("")).toBe(content);
    } finally {
      await connection.close();
    }
  });

  it("says what to do when index damage lost the expiry of an original", async () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put("kept");
    store.get = () => {
      throw new ContentExpiryUnknownError(reference);
    };
    const connection = await connect(store);
    try {
      const { result } = await retrieve(connection.client, { reference });
      expect(result.isError).toBe(true);
      const text = textBlocks(result).join("");
      expect(text).toContain("storage-failure");
      expect(text).toContain("stored again");
      expect(text).not.toContain("directory is accessible");
    } finally {
      await connection.close();
    }
  });

  it("reports an empty original explicitly instead of sending an empty block", async () => {
    const store = makeStore("");
    const reference = store.put("").reference;
    const connection = await connect(store);
    try {
      const result = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference },
      });
      expect(metadata(result)).toMatchObject({
        offsetBytes: 0,
        returnedBytes: 0,
        totalBytes: 0,
        hasMore: false,
        nextOffsetBytes: null,
      });
      expect(result.isError).not.toBe(true);
      expect(textBlocks(result)).toHaveLength(1);
      expect(metadata(result).contentNotice).toMatch(/is empty \(0 bytes\)/);

      // An empty original must not be confused with one that does not exist.
      const missing = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference: `skimroom://v1/${"0".repeat(64)}` },
      });
      expect(missing.isError).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("says that an offset at the end of an original has nothing left", async () => {
    const store = makeStore("abc");
    const reference = store.put("abc").reference;
    const connection = await connect(store);
    try {
      const result = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference, offsetBytes: 3 },
      });
      expect(result.isError).not.toBe(true);
      expect(metadata(result)).toMatchObject({
        returnedBytes: 0,
        totalBytes: 3,
        hasMore: false,
      });
      expect(textBlocks(result)).toHaveLength(1);
      expect(metadata(result).contentNotice).toMatch(/end of the original/);
    } finally {
      await connection.close();
    }
  });

  it("rejects invalid references, offsets, and limits with clear tool errors", async () => {
    const content = "Aé中🌍B";
    const store = makeStore(content);
    const reference = store.put(content).reference;
    const connection = await connect(store, {
      defaultResponseBytes: 8,
      maxResponseBytes: 16,
    });
    try {
      for (const badReference of [
        "not-a-reference",
        "/etc/passwd",
        "skimroom://v2/" + "a".repeat(64),
      ]) {
        const result = await connection.client.callTool({
          name: "retrieve_original",
          arguments: { reference: badReference },
        });
        const payload = errorPayload(result);
        expect(payload.error.code).toBe("invalid-reference");
        expect(JSON.stringify(payload)).not.toContain("/etc/passwd");
      }

      // Offset 2 is inside the 2-byte 'é' character.
      const badOffset = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference, offsetBytes: 2 },
      });
      expect(errorPayload(badOffset).error.code).toBe("invalid-offset");

      const beyondEnd = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference, offsetBytes: Buffer.byteLength(content, "utf8") + 1 },
      });
      expect(errorPayload(beyondEnd).error.code).toBe("invalid-offset");

      const overLimit = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference, maxBytes: 17 },
      });
      expect(errorPayload(overLimit).error.code).toBe("invalid-limit");

      const omittedMax = await retrieve(connection.client, { reference });
      // The 8-byte default stops before the 4-byte emoji that would cross it.
      expect(omittedMax.output?.returnedBytes).toBe(6);
      expect(omittedMax.output?.hasMore).toBe(true);

      // Values outside the advertised schema become SDK validation tool errors.
      const tooSmall = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference, maxBytes: 3 },
      });
      expect(tooSmall.isError).toBe(true);
      expect(textBlocks(tooSmall).join("")).toContain("Input validation error");

      const missingReference = await connection.client.callTool({
        name: "retrieve_original",
        arguments: {},
      });
      expect(missingReference.isError).toBe(true);
      expect(textBlocks(missingReference).join("")).toContain("Input validation error");
    } finally {
      await connection.close();
    }
  });

  it("maps missing, expired, and corrupted originals to typed errors", async () => {
    let now = 1_000;
    const store = new InMemoryContentStore({ now: () => now });
    const expiring = store.put("expires soon", { ttlMs: 10 });
    const corrupted = store.put("will be corrupted");
    now += 10;

    const internals = store as unknown as {
      entries: Map<ContentReference, { content: string }>;
    };
    const entry = internals.entries.get(corrupted.reference);
    if (entry === undefined) throw new Error("corrupt entry missing");
    entry.content = "tampered content";

    const connection = await connect(store);
    try {
      const missing = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference: MISSING_REFERENCE },
      });
      expect(errorPayload(missing).error.code).toBe("not-found");

      const expired = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference: expiring.reference },
      });
      expect(errorPayload(expired).error.code).toBe("expired");

      const integrity = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference: corrupted.reference },
      });
      expect(errorPayload(integrity).error.code).toBe("integrity");
      expect(textBlocks(integrity)).toHaveLength(1);
      expect(textBlocks(integrity).join("")).not.toContain("tampered content");
    } finally {
      await connection.close();
    }
  });

  it("does not leak storage failure details or filesystem paths", async () => {
    const expectedReference = contentReferenceFromDigest("d".repeat(64));
    const secret = "EACCES: permission denied, open '/private/secret/store/blob'";
    const base = new InMemoryContentStore();
    const failingStore: ContentStore = {
      put: (content, options) => base.put(content, options),
      get: () => Promise.reject(new Error(secret)),
      has: () => Promise.reject(new Error(secret)),
      delete: () => Promise.reject(new Error(secret)),
      clear: () => Promise.reject(new Error(secret)),
      statistics: () => Promise.reject(new Error(secret)),
    };
    const connection = await connect(failingStore);
    try {
      const retrieveResult = await connection.client.callTool({
        name: "retrieve_original",
        arguments: { reference: expectedReference },
      });
      const payload = errorPayload(retrieveResult);
      expect(payload.error.code).toBe("storage-failure");
      expect(JSON.stringify(payload)).not.toContain("private");
      expect(JSON.stringify(payload)).not.toContain("/secret/");

      const inspectResult = await connection.client.callTool({
        name: "inspect_reference",
        arguments: { reference: expectedReference },
      });
      // hasOriginal deliberately reports an unavailable reference when the
      // underlying availability check fails; no error details are exposed.
      expect((structured(inspectResult) as { available: boolean }).available).toBe(false);

      const statsResult = await connection.client.callTool({
        name: "storage_statistics",
        arguments: {},
      });
      const statsError = errorPayload(statsResult);
      expect(statsError.error.code).toBe("storage-failure");
      expect(JSON.stringify(statsError)).not.toContain("private");
    } finally {
      await connection.close();
    }
  });
});

describe("Skimroom MCP server: inspect_reference and storage_statistics", () => {
  it("inspects availability without returning content", async () => {
    let now = 1_000;
    const store = new InMemoryContentStore({ now: () => now });
    const available = store.put("available content");
    const expiring = store.put("expires", { ttlMs: 5 });
    const connection = await connect(store);
    try {
      const present = await connection.client.callTool({
        name: "inspect_reference",
        arguments: { reference: available.reference },
      });
      expect(structured(present)).toEqual({
        reference: available.reference,
        available: true,
      });
      expect(textBlocks(present).join("")).not.toContain("available content");

      const missing = await connection.client.callTool({
        name: "inspect_reference",
        arguments: { reference: MISSING_REFERENCE },
      });
      expect(structured(missing)).toEqual({
        reference: MISSING_REFERENCE,
        available: false,
      });

      now += 5;
      const expired = await connection.client.callTool({
        name: "inspect_reference",
        arguments: { reference: expiring.reference },
      });
      expect(structured(expired)).toEqual({
        reference: expiring.reference,
        available: false,
      });

      const invalid = await connection.client.callTool({
        name: "inspect_reference",
        arguments: { reference: "not a ref" },
      });
      expect(errorPayload(invalid).error.code).toBe("invalid-reference");

      const missingArg = await connection.client.callTool({
        name: "inspect_reference",
        arguments: {},
      });
      expect(missingArg.isError).toBe(true);
      expect(textBlocks(missingArg).join("")).toContain("Input validation error");
    } finally {
      await connection.close();
    }
  });

  it("returns aggregate storage statistics from the shared store API", async () => {
    let now = 1_000;
    const store = new InMemoryContentStore({ now: () => now });
    const first = store.put("héllo");
    const second = store.put("世界 🌍");
    store.put("expires", { ttlMs: 5 });
    const connection = await connect(store);
    try {
      const result = await connection.client.callTool({
        name: "storage_statistics",
        arguments: {},
      });
      expect(structured(result)).toEqual({
        entries: 3,
        bytes: store.statistics().bytes,
      });

      now += 5;
      const afterExpiry = await connection.client.callTool({
        name: "storage_statistics",
        arguments: {},
      });
      expect(structured(afterExpiry)).toEqual({
        entries: 2,
        bytes: first.bytes + second.bytes,
      });
      expect(JSON.stringify(afterExpiry.structuredContent)).not.toContain("skimroom://");
      expect(JSON.stringify(afterExpiry.structuredContent)).not.toContain("tmp");
    } finally {
      await connection.close();
    }
  });

  it("reports statistics-unavailable for stores without the optional capability", async () => {
    const base = new InMemoryContentStore();
    const storeWithoutStats: ContentStore = {
      put: (content, options) => base.put(content, options),
      get: (reference) => base.get(reference),
      has: (reference) => base.has(reference),
      delete: (reference) => base.delete(reference),
      clear: () => {
        base.clear();
      },
    };
    const connection = await connect(storeWithoutStats);
    try {
      const result = await connection.client.callTool({
        name: "storage_statistics",
        arguments: {},
      });
      expect(errorPayload(result).error.code).toBe("statistics-unavailable");
    } finally {
      await connection.close();
    }
  });
});
