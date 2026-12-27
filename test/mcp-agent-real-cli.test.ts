import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { startMockUpstream, type MockUpstream } from "./helpers/proxy.js";
import {
  claudeMcpConfig,
  codexMcpOverride,
  configuredCli,
  createTemporaryWorkspace,
  isolatedAgentEnvironment,
  runAgentCli,
  type TemporaryWorkspace,
} from "./helpers/real-agents.js";

/**
 * Agent-visible content: do the real Claude Code and Codex CLIs send the text
 * returned by `retrieve_original` back to the model?
 *
 * Opt-in. Set SKIMROOM_CLAUDE_REAL_CLI and/or SKIMROOM_CODEX_REAL_CLI to an
 * installed CLI. The model is a scripted loopback server, credentials are
 * dummies, and every home directory is temporary, so nothing is billed and no
 * real login is reachable. Because the model is scripted, this shows what the
 * agent sends it, not that a model would use it.
 */

const claudePath = configuredCli("SKIMROOM_CLAUDE_REAL_CLI");
const codexPath = configuredCli("SKIMROOM_CODEX_REAL_CLI");

const DUMMY_KEY = "skimroom-mock-dummy-key";
const CLAUDE_TOOL = "mcp__skimroom__retrieve_original";
const PAGE_BYTES = 3_000;
const AGENT_TIMEOUT_MS = 60_000;

const workspaces: TemporaryWorkspace[] = [];
const upstreams: MockUpstream[] = [];

afterEach(async () => {
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  for (const workspace of workspaces.splice(0)) {
    await workspace.cleanup();
  }
});

/** About 8 KB of multi-byte text with a random value halfway through. */
function originalWithSentinel(): { readonly content: string; readonly sentinel: string } {
  const sentinel = randomBytes(16).toString("hex");
  const lines = Array.from({ length: 160 }, (_, index) =>
    index === 80
      ? `sentinel=${sentinel}`
      : `line ${String(index)} é中🌍 ${"x".repeat(32)}`,
  );
  return { content: lines.join("\n"), sentinel };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as unknown[]).filter(isRecord) : [];
}

function parseBody(body: Buffer): Record<string, unknown> {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  return isRecord(parsed) ? parsed : {};
}

/** Metadata and original text the agent put in one tool result. */
interface VisiblePage {
  readonly hasMore: unknown;
  readonly nextOffsetBytes: unknown;
  readonly original: string;
}

/** Reads the last two text blocks; Codex adds a timing block before them. */
function visiblePage(blocks: unknown): VisiblePage {
  const texts = records(blocks).map((block) => block["text"]);
  const metadata: unknown = JSON.parse(String(texts.at(-2)));
  const original = texts.at(-1);
  if (!isRecord(metadata) || typeof original !== "string") {
    throw new Error("the agent did not forward both text blocks");
  }
  return {
    hasMore: metadata["hasMore"],
    nextOffsetBytes: metadata["nextOffsetBytes"],
    original,
  };
}

/** Next page to request from what the agent has shown so far, if any. */
function nextArguments(
  reference: string,
  pages: readonly VisiblePage[],
): Record<string, unknown> | undefined {
  const last = pages.at(-1);
  if (last === undefined) {
    return { reference, maxBytes: PAGE_BYTES };
  }
  return last.hasMore === true
    ? { reference, maxBytes: PAGE_BYTES, offsetBytes: last.nextOffsetBytes }
    : undefined;
}

function sendEvents(res: ServerResponse, events: readonly Record<string, unknown>[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    res.write(`event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function claudePages(body: Record<string, unknown>): VisiblePage[] {
  return records(body["messages"])
    .flatMap((message) => records(message["content"]))
    .filter((block) => block["type"] === "tool_result")
    .map((block) => visiblePage(block["content"]));
}

function sendClaudeTurn(
  res: ServerResponse,
  turn: number,
  toolInput: Record<string, unknown> | undefined,
): void {
  const [start, delta] =
    toolInput === undefined
      ? [
          { type: "text", text: "" },
          { type: "text_delta", text: "done" },
        ]
      : [
          { type: "tool_use", id: `toolu_${String(turn)}`, name: CLAUDE_TOOL, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(toolInput) },
        ];
  sendEvents(res, [
    {
      type: "message_start",
      message: {
        id: `msg_${String(turn)}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: toolInput === undefined ? "end_turn" : "tool_use",
        stop_sequence: null,
      },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

function codexPages(body: Record<string, unknown>): VisiblePage[] {
  return records(body["input"])
    .filter((item) => item["type"] === "function_call_output")
    .map((item) => visiblePage(item["output"]));
}

function sendCodexTurn(
  res: ServerResponse,
  turn: number,
  toolInput: Record<string, unknown> | undefined,
): void {
  const id = `resp_${String(turn)}`;
  const item =
    toolInput === undefined
      ? {
          id: `msg_${String(turn)}`,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "done", annotations: [] }],
        }
      : {
          id: `fc_${String(turn)}`,
          type: "function_call",
          call_id: `call_${String(turn)}`,
          namespace: "mcp__skimroom",
          name: "retrieve_original",
          arguments: JSON.stringify(toolInput),
          status: "completed",
        };
  sendEvents(res, [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
    },
  ]);
}

/** Checks what reached the mock model, and that only the dummy key was used. */
function expectOriginalReachedModel(
  upstream: MockUpstream,
  pagesOf: (body: Record<string, unknown>) => VisiblePage[],
  credentialHeader: "x-api-key" | "authorization",
  original: { readonly content: string; readonly sentinel: string },
  diagnostics: string,
): void {
  const posts = upstream.requests.filter((request) => request.method === "POST");
  expect(posts.length, diagnostics).toBeGreaterThan(0);
  for (const { headers } of posts) {
    expect(headers["x-api-key"] ?? headers.authorization).toContain(DUMMY_KEY);
    expect(headers[credentialHeader]).toContain(DUMMY_KEY);
  }
  expect(posts[0]?.body.includes(original.sentinel)).toBe(false);
  const pages = pagesOf(parseBody(posts.at(-1)?.body ?? Buffer.from("{}")));
  expect(pages.length, diagnostics).toBe(
    Math.ceil(Buffer.byteLength(original.content, "utf8") / PAGE_BYTES),
  );
  const received = pages.map((page) => page.original).join("");
  expect(received).toContain(original.sentinel);
  expect(received).toBe(original.content);
}

describe.skipIf(claudePath === undefined)(
  "real Claude Code shows the model retrieved text (needs SKIMROOM_CLAUDE_REAL_CLI)",
  () => {
    it("sends every retrieved page to the model unchanged", async () => {
      const workspace = createTemporaryWorkspace();
      workspaces.push(workspace);
      const original = originalWithSentinel();
      const store = new DurableContentStore({ directory: workspace.storageDirectory });
      const { reference } = await store.put(original.content);
      const upstream = await startMockUpstream((req, res, raw) => {
        if (req.method !== "POST") {
          res.writeHead(404).end();
          return;
        }
        const body = parseBody(raw);
        // Claude Code can also send side requests that offer no tools.
        const offered = records(body["tools"]).some(({ name }) => name === CLAUDE_TOOL);
        const pages = claudePages(body);
        sendClaudeTurn(
          res,
          pages.length,
          offered ? nextArguments(reference, pages) : undefined,
        );
      });
      upstreams.push(upstream);

      const run = await runAgentCli({
        cliPath: claudePath ?? "",
        args: [
          "--print",
          "--mcp-config",
          claudeMcpConfig(workspace.storageDirectory),
          "--strict-mcp-config",
          "--setting-sources",
          "",
          "--tools",
          "",
          "--allowedTools",
          CLAUDE_TOOL,
          "--no-session-persistence",
          "--model",
          "claude-sonnet-5",
        ],
        prompt: "Retrieve the original.",
        cwd: workspace.workDir,
        env: {
          ...isolatedAgentEnvironment(workspace.root),
          CLAUDE_CONFIG_DIR: join(workspace.root, "claude"),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          ANTHROPIC_BASE_URL: upstream.url,
          ANTHROPIC_API_KEY: DUMMY_KEY,
        },
        timeoutMs: AGENT_TIMEOUT_MS,
      });

      expect(run, run.stderr).toMatchObject({ exitCode: 0, timedOut: false });
      expectOriginalReachedModel(
        upstream,
        claudePages,
        "x-api-key",
        original,
        run.stderr,
      );
    }, 90_000);
  },
);

describe.skipIf(codexPath === undefined)(
  "real Codex shows the model retrieved text (needs SKIMROOM_CODEX_REAL_CLI)",
  () => {
    it("sends every retrieved page to the model unchanged", async () => {
      const workspace = createTemporaryWorkspace();
      workspaces.push(workspace);
      const original = originalWithSentinel();
      const store = new DurableContentStore({ directory: workspace.storageDirectory });
      const { reference } = await store.put(original.content);
      const upstream = await startMockUpstream((req, res, raw) => {
        if (req.method !== "POST" || req.url !== "/v1/responses") {
          res.writeHead(404).end();
          return;
        }
        const pages = codexPages(parseBody(raw));
        sendCodexTurn(res, pages.length, nextArguments(reference, pages));
      });
      upstreams.push(upstream);
      const codexHome = join(workspace.root, "codex");
      mkdirSync(codexHome);

      const run = await runAgentCli({
        cliPath: codexPath ?? "",
        args: [
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--model",
          "gpt-5",
          // A custom provider with its own key variable cannot use a Codex login.
          "-c",
          'model_provider="mock"',
          "-c",
          `model_providers.mock={ name = "mock", base_url = "${upstream.url}/v1", wire_api = "responses", env_key = "SKIMROOM_MOCK_KEY" }`,
          "-c",
          codexMcpOverride(workspace.storageDirectory),
          "-",
        ],
        prompt: "Retrieve the original.",
        cwd: workspace.workDir,
        env: {
          ...isolatedAgentEnvironment(workspace.root),
          CODEX_HOME: codexHome,
          SKIMROOM_MOCK_KEY: DUMMY_KEY,
        },
        timeoutMs: AGENT_TIMEOUT_MS,
      });

      expect(run, run.stderr).toMatchObject({ exitCode: 0, timedOut: false });
      expectOriginalReachedModel(
        upstream,
        codexPages,
        "authorization",
        original,
        run.stderr,
      );
    }, 90_000);
  },
);
