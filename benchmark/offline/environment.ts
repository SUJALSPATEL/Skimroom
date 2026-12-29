/** Fake provider, real proxy and real MCP server, all on this computer. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import type { LocalProxy } from "../../src/proxy/local-proxy.js";
import type { ToolResultStrategyName } from "../../src/proxy/transformation-types.js";
import type { ContentStore } from "../../src/storage/content-store.js";
import {
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  type MockUpstream,
  type MockUpstreamHandler,
} from "../../test/helpers/proxy.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const GUARD = new URL("./local-only.mjs", import.meta.url).href;

export function temporaryDirectory(): { path: string; remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), "skimroom-offline-"));
  return {
    path,
    remove() {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** Sends bodies to a fake provider, through a real proxy unless this is the control. */
export class Route {
  readonly #upstream: MockUpstream;
  readonly #proxy: LocalProxy | undefined;
  readonly #url: string;

  private constructor(
    upstream: MockUpstream,
    proxy: LocalProxy | undefined,
    url: string,
  ) {
    this.#upstream = upstream;
    this.#proxy = proxy;
    this.#url = url;
  }

  static async open(
    strategies: readonly ToolResultStrategyName[],
    storage: ContentStore | undefined,
    handler?: MockUpstreamHandler,
  ): Promise<Route> {
    const upstream = await startMockUpstream(handler);
    if (strategies.length === 0) {
      return new Route(upstream, undefined, upstream.url);
    }
    const { proxy, url } = await startTestProxy(upstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: {
          enabled: true,
          strategies,
          ...(storage === undefined ? {} : { storage }),
        },
      },
    });
    return new Route(upstream, proxy, url);
  }

  /** Returns what the provider received and what it answered. */
  async send(body: string): Promise<{ received: string; answer: string; ms: number }> {
    const started = performance.now();
    const response = await proxyRequest(this.#url, {
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        // The proxy wants a key. This is none, and only the fake provider sees it.
        "x-api-key": "offline-not-a-key",
      },
      body,
    });
    const ms = performance.now() - started;
    const received = this.#upstream.requests.at(-1)?.body.toString("utf8");
    if (response.statusCode !== 200 || received === undefined) {
      throw new Error(`The local route answered ${String(response.statusCode)}`);
    }
    return { received, answer: response.bodyText, ms };
  }

  async close(): Promise<void> {
    await this.#proxy?.stop();
    await this.#upstream.close();
  }
}

export type Retrieval =
  | { readonly ok: true; readonly text: string; readonly pages: number }
  | { readonly ok: false; readonly code: string };

/** `skimroom mcp serve` in its own process, used through the official MCP client. */
export class McpSession {
  readonly #client: Client;

  private constructor(client: Client) {
    this.#client = client;
  }

  static async open(directory: string): Promise<McpSession> {
    const client = new Client({ name: "skimroom-offline", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"),
          join(ROOT, "src", "cli.ts"),
          "mcp",
          "serve",
          "--storage-dir",
          directory,
        ],
        env: { ...safeEnvironment(), NODE_OPTIONS: `--import=${GUARD}` },
        stderr: "ignore",
      }),
    );
    return new McpSession(client);
  }

  async retrieve(reference: string): Promise<Retrieval> {
    const pages: string[] = [];
    let offsetBytes = 0;
    for (;;) {
      const result = await this.#client.callTool({
        name: "retrieve_original",
        arguments: { reference, offsetBytes },
      });
      const texts = result.content.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      );
      const head = texts[0] ?? "";
      if (result.isError === true) {
        return { ok: false, code: /"code":\s*"([^"]+)"/.exec(head)?.[1] ?? "unknown" };
      }
      const page = JSON.parse(head) as {
        readonly hasMore: boolean;
        readonly nextOffsetBytes: number | null;
      };
      pages.push(texts[1] ?? "");
      if (!page.hasMore || page.nextOffsetBytes === null) {
        return { ok: true, text: pages.join(""), pages: pages.length };
      }
      offsetBytes = page.nextOffsetBytes;
    }
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}

/** Only what Windows and Node need; no key, token or proxy setting is passed on. */
export function safeEnvironment(): Record<string, string> {
  const wanted =
    /^(?:path|systemroot|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|comspec|pathext)$/i;
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        wanted.test(entry[0]) && entry[1] !== undefined,
    ),
  );
}
