/**
 * What is being judged. The real subject runs the shipped pipeline; the mutation
 * tests plug in deliberately bad ones. Everything that depends on the pipeline's
 * interface is in this file.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { createSkimroomMcpServer } from "../../src/mcp/server.js";
import { createAnthropicToolResultTransformer } from "../../src/providers/anthropic-transform.js";
import { createGeminiFunctionResponseTransformer } from "../../src/providers/gemini-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../../src/providers/openai-transform.js";
import {
  classifyToolResult,
  containsSkimroomMarker,
  evaluateToolResult,
  resolveToolResultConfig,
} from "../../src/proxy/transformation.js";
import {
  TOOL_RESULT_STRATEGY_NAMES,
  type ToolResultStrategyName,
} from "../../src/proxy/transformation-types.js";
import type { ContentStore } from "../../src/storage/content-store.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";
import type { Provider } from "./dataset.js";

export type Outcome =
  | {
      readonly status: "optimized";
      readonly strategy: string;
      readonly delivered: string;
    }
  | { readonly status: "skipped"; readonly reason: string };

export interface Subject {
  readonly name: string;
  readonly optimize: (content: string, store: ContentStore) => Promise<Outcome>;
  /** Transforms a whole provider request; subjects without it skip such items. */
  readonly transform?: (
    provider: Provider,
    body: string,
    store: ContentStore,
  ) => Promise<string>;
}

/** Strategy names the checked-out pipeline supports today. */
export const supportedStrategies = (): readonly string[] => TOOL_RESULT_STRATEGY_NAMES;

export interface Thresholds {
  readonly minInputBytes?: number;
  readonly minSavingsBytes?: number;
  readonly minSavingsRatio?: number;
}

/** The shipped pipeline, limited to `strategies`. */
export function pipelineSubject(
  name: string,
  strategies: readonly string[],
  thresholds: Thresholds = {},
): Subject {
  const configFor = (storage: ContentStore) =>
    resolveToolResultConfig({
      enabled: true,
      strategies: strategies as readonly ToolResultStrategyName[],
      storage,
      ...thresholds,
    });
  return {
    name,
    async optimize(content, store) {
      const config = configFor(store);
      if (containsSkimroomMarker(content)) {
        return { status: "skipped", reason: "already-optimized" };
      }
      if (Buffer.byteLength(content) < config.minInputBytes) {
        return { status: "skipped", reason: "below-min-input-bytes" };
      }
      const classification = classifyToolResult(content);
      if ("kind" in classification) {
        return { status: "skipped", reason: "unsupported" };
      }
      const result = await evaluateToolResult(content, classification, config);
      return result.status === "optimized"
        ? {
            status: "optimized",
            strategy: result.strategy,
            delivered: result.deliveredContent,
          }
        : { status: "skipped", reason: result.skipReason };
    },
    async transform(provider, body, store) {
      const config = configFor(store);
      const bytes = Buffer.from(body);
      const request = {
        requestId: "quality",
        requestBytes: bytes.length,
        signal: new AbortController().signal,
      };
      const transformer =
        provider === "anthropic"
          ? createAnthropicToolResultTransformer(config)
          : provider === "openai"
            ? createOpenAiFunctionOutputTransformer(config)
            : createGeminiFunctionResponseTransformer(config);
      const outcome = await transformer.transform(bytes, request);
      return outcome.kind === "transformed" ? outcome.body.toString("utf8") : body;
    },
  };
}

/** A temporary durable store plus the real MCP server path that reads it back. */
export interface Workspace {
  readonly store: ContentStore;
  /** Reads an original page by page with `retrieve_original`; undefined on any error. */
  readonly retrieve: (
    reference: string,
    maxBytes?: number,
  ) => Promise<string | undefined>;
  readonly close: () => Promise<void>;
}

export async function openWorkspace(): Promise<Workspace> {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-quality-"));
  const limits = { directory, maxEntries: 100_000, maxBytes: 0 };
  // The server gets its own store object, as in production, where it is another
  // process that only shares the directory.
  const server = createSkimroomMcpServer({ store: new DurableContentStore(limits) });
  const client = new Client({ name: "skimroom-quality", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    store: new DurableContentStore(limits),
    async retrieve(reference, maxBytes) {
      const pages: string[] = [];
      let offsetBytes = 0;
      for (;;) {
        const result = await client.callTool({
          name: "retrieve_original",
          arguments: {
            reference,
            offsetBytes,
            ...(maxBytes === undefined ? {} : { maxBytes }),
          },
        });
        const texts = result.content.flatMap((block) =>
          block.type === "text" ? [block.text] : [],
        );
        if (result.isError === true || texts[0] === undefined) {
          return undefined;
        }
        const page = JSON.parse(texts[0]) as {
          readonly hasMore: boolean;
          readonly nextOffsetBytes: number | null;
        };
        pages.push(texts[1] ?? "");
        if (!page.hasMore) {
          return pages.join("");
        }
        if (page.nextOffsetBytes === null || page.nextOffsetBytes <= offsetBytes) {
          return undefined;
        }
        offsetBytes = page.nextOffsetBytes;
      }
    },
    async close() {
      await client.close();
      await server.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
