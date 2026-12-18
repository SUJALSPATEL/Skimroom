import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

import { DurableContentStore } from "../src/storage/durable-content-store.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const helper = join(repositoryRoot, "test", "helpers", "mcp-stdio-server.ts");
const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");

const directories: string[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-mcp-stdio-"));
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

function spawnHelper(directory: string) {
  return spawn(process.execPath, [tsxCli, helper, directory], {
    cwd: repositoryRoot,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function waitForExit(
  child: ReturnType<typeof spawn>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe("programmatic Skimroom MCP STDIO", () => {
  it("serves an initialized durable store to the official MCP client", async () => {
    const directory = makeDirectory();
    const store = new DurableContentStore({ directory });
    await store.initialize();
    const content = "persisted original for stdio client: Aé中🌍\n".repeat(40);
    const retained = await store.put(content);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, helper, directory],
      cwd: repositoryRoot,
      stderr: "pipe",
    });
    let stderrText = "";
    const stderrStream = transport.stderr as Readable | null;
    stderrStream?.setEncoding("utf8").on("data", (chunk: string) => {
      stderrText += chunk;
    });

    const client = new Client({ name: "skimroom-stdio-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({ name: "skimroom" });
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
        "inspect_reference",
        "retrieve_original",
        "storage_statistics",
      ]);

      const result = await client.callTool({
        name: "retrieve_original",
        arguments: { reference: retained.reference, maxBytes: 64 },
      });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as {
        totalBytes: number;
        hasMore: boolean;
        returnedBytes: number;
      };
      expect(structured.totalBytes).toBe(Buffer.byteLength(content, "utf8"));
      expect(structured.hasMore).toBe(true);
      expect(structured.returnedBytes).toBeLessThanOrEqual(64);
      expect(textContent(result)).toContain("persisted original for stdio client");
    } finally {
      await client.close();
    }
    expect(stderrText).not.toContain("persisted original");
    expect(stderrText).not.toContain("skimroom://v1/");
  }, 30_000);

  it("shuts down cleanly when the client closes STDIN without writing to STDOUT", async () => {
    const directory = makeDirectory();
    const child = spawnHelper(directory);
    const exited = waitForExit(child);
    child.stdin.end();
    const result = await exited;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
  }, 20_000);

  it("reports a startup failure on STDERR with exit code 1 and no STDOUT", async () => {
    const parent = makeDirectory();
    const blocker = join(parent, "not-a-directory");
    writeFileSync(blocker, "file", "utf8");
    const directory = join(blocker, "storage");

    const child = spawnHelper(directory);
    const exited = waitForExit(child);
    child.stdin.end();
    const result = await exited;
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("mcp-stdio-server: startup failed");
    expect(result.stderr).not.toContain(directory);
  }, 20_000);
});
