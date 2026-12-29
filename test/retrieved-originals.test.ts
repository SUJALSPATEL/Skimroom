import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

import { createSkimroomMcpServer } from "../src/mcp/server.js";
import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { createGeminiFunctionResponseTransformer } from "../src/providers/gemini-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../src/providers/openai-transform.js";
import { resolveToolResultConfig } from "../src/proxy/transformation.js";
import { TOOL_RESULT_STRATEGY_NAMES } from "../src/proxy/transformation-types.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

/** The text blocks Skimroom's own MCP server answers `retrieve_original` with. */
async function retrieve(
  original: string,
  range: { offsetBytes?: number; maxBytes?: number } = {},
): Promise<[metadata: string, text: string]> {
  const store = new InMemoryContentStore();
  const { reference } = store.put(original);
  const server = createSkimroomMcpServer({ store });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "skimroom-test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = await client.callTool({
      name: "retrieve_original",
      arguments: { reference, ...range },
    });
    const texts = result.content.flatMap((block) =>
      block.type === "text" ? [block.text] : [],
    );
    const [metadata, text] = texts;
    if (texts.length !== 2 || metadata === undefined || text === undefined) {
      throw new Error("retrieve_original no longer answers with two text blocks");
    }
    return [metadata, text];
  } finally {
    await client.close();
    await server.close();
  }
}

interface Form {
  readonly create: () => ReturnType<
    | typeof createAnthropicToolResultTransformer
    | typeof createOpenAiFunctionOutputTransformer
    | typeof createGeminiFunctionResponseTransformer
  >;
  readonly field: string;
  /** How this client names the retrieval call. */
  readonly tool: Record<string, unknown>;
  readonly entries: (
    id: string,
    tool: Record<string, unknown>,
    texts: readonly string[],
  ) => unknown[];
}

const config = () =>
  resolveToolResultConfig({
    enabled: true,
    strategies: TOOL_RESULT_STRATEGY_NAMES,
    storage: new InMemoryContentStore(),
  });

function anthropic(content: (texts: readonly string[]) => unknown): Form {
  return {
    create: () => createAnthropicToolResultTransformer(config()),
    field: "messages",
    tool: { name: "mcp__skimroom__retrieve_original" },
    entries: (id, tool, texts) => [
      { role: "assistant", content: [{ type: "tool_use", id, input: {}, ...tool }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: content(texts) }],
      },
    ],
  };
}

function openai(
  kind: "function_call" | "custom_tool_call",
  tool: Record<string, unknown>,
  output: (texts: readonly string[]) => unknown,
): Form {
  return {
    create: () => createOpenAiFunctionOutputTransformer(config()),
    field: "input",
    tool,
    entries: (id, call, texts) => [
      { type: kind, call_id: id, ...call },
      { type: `${kind}_output`, call_id: id, output: output(texts) },
    ],
  };
}

function gemini(response: (texts: readonly string[]) => Record<string, unknown>): Form {
  return {
    create: () => createGeminiFunctionResponseTransformer(config()),
    field: "contents",
    tool: { name: "skimroom__retrieve_original" },
    entries: (id, tool, texts) => [
      { role: "model", parts: [{ functionCall: { id, args: {}, ...tool } }] },
      {
        role: "user",
        parts: [{ functionResponse: { id, ...tool, ...response(texts) } }],
      },
    ],
  };
}

const blocks = (type: string) => (texts: readonly string[]) =>
  texts.map((text) => ({ type, text }));
const joined = (texts: readonly string[]) => texts.join("\n");
const namespaced = { name: "retrieve_original", namespace: "mcp__skimroom" };
const codeMode = {
  name: "exec",
  input: "text((await tools.mcp__skimroom__retrieve_original({})).content[1].text);",
};

const FORMS: Record<string, Form> = {
  "Anthropic array": anthropic(blocks("text")),
  "Anthropic string": anthropic(joined),
  "OpenAI function array": openai("function_call", namespaced, blocks("input_text")),
  "OpenAI function string": openai("function_call", namespaced, joined),
  "OpenAI custom array": openai("custom_tool_call", codeMode, blocks("input_text")),
  "OpenAI custom joined": openai("custom_tool_call", codeMode, (texts) =>
    blocks("input_text")([joined(texts)]),
  ),
  "Gemini content array": gemini((texts) => ({
    response: { content: blocks("text")(texts) },
  })),
  "Gemini output string": gemini((texts) => ({ response: { output: joined(texts) } })),
  "Gemini text parts": gemini((texts) => ({
    response: {},
    parts: texts.map((text) => ({ text })),
  })),
};

/** A line-by-line repeat, so log compaction would apply to any part of it. */
const log = Array.from({ length: 200 }, () => "worker polled depth=0 retries=0").join(
  "\n",
);
const json = JSON.stringify(
  Array.from({ length: 60 }, (_, id) => ({ id, name: `row-${String(id)}` })),
  null,
  2,
);
/** Only a repeat reference applies to this one. */
const source = Array.from(
  { length: 60 },
  (_, line) => `export const value${String(line)} = ${String(line * 7)};`,
).join("\n");

const OTHER_TOOL = { name: "lookup", input: "" };

async function transform(form: Form, entries: readonly unknown[]) {
  const body = Buffer.from(JSON.stringify({ model: "m", [form.field]: entries }));
  const outcome = await form.create().transform(body, {
    requestId: "req_test",
    requestBytes: body.length,
    signal: new AbortController().signal,
  });
  return { outcome, body };
}

async function expectUnchanged(form: Form, entries: readonly unknown[]): Promise<void> {
  const { outcome, body } = await transform(form, entries);
  const sent = outcome.kind === "transformed" ? outcome.body : body;
  expect(sent.toString("utf8")).toBe(body.toString("utf8"));
}

describe.each(Object.entries(FORMS))("retrieved originals: %s", (_name, form) => {
  it.each([
    ["log", log],
    ["JSON", json],
  ])("would optimize the same %s from any other tool", async (_kind, text) => {
    const { outcome } = await transform(form, form.entries("a", OTHER_TOOL, [text]));
    expect(outcome.kind).toBe("transformed");
  });

  it.each([
    ["a small log", log, {}],
    ["a small JSON document", json, {}],
    ["a later page", log, { offsetBytes: 640, maxBytes: 4096 }],
  ])("keeps %s, recognized by its metadata alone", async (_kind, original, range) => {
    const texts = await retrieve(original, range);
    await expectUnchanged(form, form.entries("a", OTHER_TOOL, texts));
  });

  it.each([
    ["a small log", log, {}],
    ["a small JSON document", json, {}],
    ["a later page", log, { offsetBytes: 640, maxBytes: 4096 }],
  ])(
    "keeps %s without metadata, recognized by the tool",
    async (_kind, original, range) => {
      const [, text] = await retrieve(original, range);
      await expectUnchanged(form, form.entries("a", form.tool, [text]));
    },
  );

  it("is not replaced by a reference to the earlier output it restores", async () => {
    const [metadata, text] = await retrieve(source);
    const earlier = form.entries("a", OTHER_TOOL, [source]);
    await expectUnchanged(form, [
      ...earlier,
      ...form.entries("b", OTHER_TOOL, [metadata, text]),
    ]);
    await expectUnchanged(form, [...earlier, ...form.entries("b", form.tool, [text])]);
  });

  it("is never the first occurrence a later output refers to", async () => {
    const [metadata, text] = await retrieve(source);
    const later = form.entries("b", OTHER_TOOL, [source]);
    await expectUnchanged(form, [
      ...form.entries("a", OTHER_TOOL, [metadata, text]),
      ...later,
    ]);
    await expectUnchanged(form, [...form.entries("a", form.tool, [text]), ...later]);
  });

  it("counts the whole item once as already optimized", async () => {
    const texts = await retrieve(log);
    const { outcome } = await transform(form, form.entries("a", OTHER_TOOL, texts));
    expect(JSON.stringify(outcome.record)).toContain('"alreadyOptimized":1');
    expect(outcome.record.outcomes).toEqual([]);
  });
});

describe("retrieved originals: metadata in a block that is itself skipped", () => {
  it("still protects the text next to it", async () => {
    const [metadata, text] = await retrieve(log);
    const withUnknownField = [
      { type: "text", text: metadata, extra: 1 },
      { type: "text", text },
    ];
    const anthropicForm = anthropic(() => withUnknownField);
    await expectUnchanged(anthropicForm, anthropicForm.entries("a", OTHER_TOOL, []));
    const geminiForm = gemini(() => ({ response: { content: withUnknownField } }));
    await expectUnchanged(geminiForm, geminiForm.entries("a", OTHER_TOOL, []));
  });

  it("looks at a Gemini content list even when output is the candidate", async () => {
    const [metadata, text] = await retrieve(log);
    const form = gemini(() => ({
      response: { output: text, content: [{ type: "text", text: metadata }] },
    }));
    await expectUnchanged(form, form.entries("a", OTHER_TOOL, []));
  });
});

describe("retrieval tool names", () => {
  const form = anthropic(blocks("text"));
  it.each([
    "retrieve_original",
    "mcp__skimroom__retrieve_original",
    "skimroom__retrieve_original",
    "skimroom.retrieve_original",
    "mcp_skimroom_retrieve_original",
  ])("recognizes %s", async (name) => {
    await expectUnchanged(form, form.entries("a", { name }, [log]));
  });

  it.each(["retrieve_originals", "retrieve_original_list", "notretrieve_original"])(
    "does not mistake %s for it",
    async (name) => {
      const { outcome } = await transform(form, form.entries("a", { name }, [log]));
      expect(outcome.kind).toBe("transformed");
    },
  );
});
