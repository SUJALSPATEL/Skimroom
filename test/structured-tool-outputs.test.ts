import { describe, expect, it } from "vitest";

import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { createGeminiFunctionResponseTransformer } from "../src/providers/gemini-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../src/providers/openai-transform.js";
import {
  resolveToolResultConfig,
  SKIMROOM_NOTICE_MARKER,
} from "../src/proxy/transformation.js";
import type { ContentReference } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

type Options = Parameters<typeof resolveToolResultConfig>[0];

const PROVIDERS = {
  anthropic: createAnthropicToolResultTransformer,
  openai: createOpenAiFunctionOutputTransformer,
  gemini: createGeminiFunctionResponseTransformer,
};
type Provider = keyof typeof PROVIDERS;

function run(
  provider: Provider,
  body: string,
  options: Options = {},
  signal = new AbortController().signal,
) {
  const config = resolveToolResultConfig({ enabled: true, ...options });
  return PROVIDERS[provider](config).transform(Buffer.from(body, "utf8"), {
    requestId: "req_test",
    requestBytes: body.length,
    signal,
  });
}

/** Forwarded body: the rewritten one, or the input when nothing changed. */
async function forwarded(
  provider: Provider,
  body: string,
  options: Options = {},
): Promise<string> {
  const outcome = await run(provider, body, options);
  return outcome.kind === "transformed" ? outcome.body.toString("utf8") : body;
}

function rows(count: number, seed = "row"): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, id) => ({ id, name: `${seed}-${String(id)}` })),
    null,
    2,
  );
}

function compact(json: string): string {
  return JSON.stringify(JSON.parse(json));
}

function log(lines = 80): string {
  return Array.from(
    { length: lines },
    () => "worker polled queue-depth=0 retries=0",
  ).join("\n");
}

const A = rows(60, "alpha");
const B = rows(60, "beta");
const quote = (text: string): string => JSON.stringify(text);

/**
 * Hand-written bodies with the text of two blocks left open. Odd whitespace,
 * number spellings, escapes, and a duplicate key surround them on purpose: a
 * re-serialized body could not match.
 */
const FIXTURES: Record<
  string,
  { provider: Provider; body: (a: string, b: string) => string }
> = {
  "Anthropic tool_result.content array": {
    provider: "anthropic",
    body: (a, b) => `{ "model":"claude-x", "seed":12345678901234567890, "temperature":1.0,
  "messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","is_error":false,
    "content":"shadowed duplicate", "content":[
      {"type":"text",  "text":${quote(a)}},
      {"type":"image","source":{"type":"base64","media_type":"image\\/png","data":"AA=="}},
      {"type":"document","source":{"type":"text","media_type":"text/plain","data":${quote(A)}}},
      {"type":"search_result","source":"s","title":"t","content":[{"type":"text","text":${quote(A)}}]},
      {"type":"tool_reference","tool_name":"lookup"},
      {"text":${quote(b)},"cache_control":{"type":"ephemeral" , "ttl":"5m"},"type":"text"}
    ], "x":-0}]}]}`,
  },
  "OpenAI function_call_output array": {
    provider: "openai",
    body: (a, b) => `{"model":"gpt-x","seed":1e2,"input":[
  {"type":"function_call_output","call_id":"call_1","status":"completed","n":1.50,
   "output":"shadowed","output":[ {"type":"input_text","text":${quote(a)}},
     {"text":${quote(b)} ,"type":"input_text","\\u0078":0.10} ]}]}`,
  },
  "OpenAI custom_tool_call_output array": {
    provider: "openai",
    body: (a, b) => `{"model":"gpt-x","seed":1e2,"input":[
  {"type":"custom_tool_call_output","call_id":"call_1",
   "output":[ {"type":"input_text","text":"Script completed\\n"},{"type":"input_text","text":${quote(a)}},
     {"text":${quote(b)} ,"type":"input_text"} ]}]}`,
  },
  "Gemini MCP response.content array": {
    provider: "gemini",
    body: (a, b) => `{"contents":[
  {"role":"model","parts":[{"functionCall":{"id":"c1","name":"q","args":{"n":1.0}},"thoughtSignature":"c2ln"}]},
  {"role":"user","parts":[{"thoughtSignature":"c2ln","functionResponse":{"id":"c1","name":"q","response":{
     "content":[{"type":"text","text":${quote(a)}},{"type":"image","data":"AA==","mimeType":"image/png"},
       {"type":"resource_link","uri":"file:///a","name":"a"},
       {"type":"text","annotations":{"priority":0.50},"text":${quote(b)}}],
     "structuredContent":{"big":12345678901234567890},"isError":false}}}]}]}`,
  },
  "Gemini response.output with text parts": {
    provider: "gemini",
    body: (
      a,
      b,
    ) => `{"contents":[{"role":"user","parts":[{"functionResponse":{"id":"c1","name":"q",
  "response":{"output":${quote(a)},"n":1.0},
  "parts":[{"inlineData":{"mimeType":"image/png","data":"AA=="}},{ "text" : ${quote(b)} }]}}]}]}`,
  },
};

describe.each(Object.entries(FIXTURES))("%s", (_name, { provider, body }) => {
  it("optimizes both texts and keeps every other byte", async () => {
    expect(await forwarded(provider, body(A, B))).toBe(body(compact(A), compact(B)));
  });

  it("judges each text on its own", async () => {
    expect(await forwarded(provider, body("short", B))).toBe(body("short", compact(B)));
    expect(await forwarded(provider, body(A, "plain sentence. ".repeat(100)))).toBe(
      body(compact(A), "plain sentence. ".repeat(100)),
    );
    // 700 bytes twice stay below the 1024-byte minimum: it applies per text.
    const small = rows(16);
    expect(Buffer.byteLength(small)).toBeLessThan(1024);
    expect(await forwarded(provider, body(small, small))).toBe(body(small, small));
  });

  it("retains originals and is idempotent on its own output", async () => {
    const storage = new InMemoryContentStore();
    const raw = body(log(), A);
    const once = await forwarded(provider, raw, { storage });
    expect(once).toContain(SKIMROOM_NOTICE_MARKER);
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(once)?.[0] as ContentReference;
    expect(storage.get(reference).content).toBe(log());
    expect(await forwarded(provider, once, { storage })).toBe(once);
    // The same original history sent again gives the same bytes.
    expect(await forwarded(provider, raw, { storage })).toBe(once);
  });

  it("leaves a text unchanged when its original cannot be retained", async () => {
    const storage = new InMemoryContentStore();
    storage.put = () => {
      throw new Error("disk full");
    };
    expect(await forwarded(provider, body(log(), A), { storage })).toBe(
      body(log(), compact(A)),
    );
  });

  it("changes nothing when the request was aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await run(provider, body(A, B), {}, controller.signal);
    expect(outcome.kind).toBe("unchanged");
  });

  it("stops between blocks when aborted midway", async () => {
    const controller = new AbortController();
    const storage = new InMemoryContentStore();
    const put = storage.put.bind(storage);
    storage.put = (...args) => {
      controller.abort();
      return put(...args);
    };
    const outcome = await run(provider, body(log(), B), { storage }, controller.signal);
    const sent = outcome.kind === "transformed" ? outcome.body.toString("utf8") : "";
    // The second text was never looked at.
    expect(sent).toContain(quote(B));
  });
});

describe("Anthropic tool_result arrays", () => {
  const text = { type: "text", text: A };
  const result = (content: unknown, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content, ...extra }],
        },
      ],
    });

  it("records the position of each text block without content", async () => {
    const outcome = await run("anthropic", result([{ type: "image" }, text, text]));
    expect(outcome.record).toMatchObject({
      examinedToolResults: 1,
      eligibleToolResults: 2,
      optimizedToolResults: 2,
      outcomes: [
        { messageIndex: 0, blockIndex: 0, contentIndex: 1, status: "optimized" },
        { messageIndex: 0, blockIndex: 0, contentIndex: 2, status: "optimized" },
      ],
    });
    expect(JSON.stringify(outcome.record)).not.toContain("alpha");
  });

  it.each([
    ["a non-object block", ["loose string"]],
    ["a null block", [null]],
    ["a text block without text", [{ type: "text" }]],
    ["a text block with non-string text", [{ type: "text", text: 42 }]],
    ["an unknown block type", [{ type: "future_block", text: "?" }]],
    ["a block without a type", [{ text: "?" }]],
  ])("skips the whole result for %s", async (_name, bad) => {
    const outcome = await run("anthropic", result([text, ...bad]));
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record).toMatchObject({
      eligibleToolResults: 0,
      ineligibleToolResults: { unsupported: 1 },
    });
  });

  it.each([
    ["citations", { citations: [{ type: "char_location", start_char_index: 0 }] }],
    ["an unknown field", { highlights: [[0, 4]] }],
  ])("skips only the text block with %s", async (_name, extra) => {
    const raw = result([{ ...text, ...extra }, text]);
    expect(await forwarded("anthropic", raw)).toBe(
      result([
        { ...text, ...extra },
        { type: "text", text: compact(A) },
      ]),
    );
  });

  it("leaves failed results untouched", async () => {
    const outcome = await run("anthropic", result([text], { is_error: true }));
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record).toMatchObject({ ineligibleToolResults: { failed: 1 } });
  });
});

describe("OpenAI function_call_output arrays", () => {
  const text = { type: "input_text", text: A };
  const item = (output: unknown): string =>
    JSON.stringify({
      input: [{ type: "function_call_output", call_id: "call_1", output }],
    });

  it("records the position of each block apart from custom tool outputs", async () => {
    const outcome = await run("openai", item([text, text]));
    expect(outcome.record).toMatchObject({
      examinedFunctionOutputs: 1,
      optimizedFunctionOutputs: 2,
      outcomes: [
        { itemIndex: 0, contentIndex: 0, status: "optimized" },
        { itemIndex: 0, contentIndex: 1, status: "optimized" },
      ],
    });
    expect(outcome.record).not.toHaveProperty("examinedCustomToolOutputs");
  });

  it.each([
    ["an image", { type: "input_image", image_url: "data:image/png;base64,AA==" }],
    ["a malformed text block", { type: "input_text", text: null }],
    ["an unknown block", { type: "future_block" }],
    ["a non-object", 7],
  ])("skips the whole item next to %s, as for custom outputs", async (_name, bad) => {
    const outcome = await run("openai", item([text, bad]));
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record).toMatchObject({
      eligibleFunctionOutputs: 0,
      ineligibleFunctionOutputs: { arrayOutput: 1 },
    });
  });
});

describe("Gemini function responses", () => {
  const text = { type: "text", text: A };
  const part = (response: unknown, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ functionResponse: { id: "c1", name: "q", response, ...extra } }],
        },
      ],
    });

  it("records which list and block held the text", async () => {
    const outcome = await run(
      "gemini",
      part({ content: [{ type: "audio" }, text] }, { parts: [{ text: A }] }),
    );
    expect(outcome.record).toMatchObject({
      examinedFunctionResponses: 1,
      optimizedFunctionResponses: 2,
      outcomes: [
        { contentIndex: 0, partIndex: 0, blockList: "content", blockIndex: 1 },
        { contentIndex: 0, partIndex: 0, blockList: "parts", blockIndex: 0 },
      ],
    });
  });

  it.each([
    ["error next to output", { output: A, error: "exit 1" }],
    ["MCP isError", { content: [text], isError: true }],
  ])("leaves a failed response untouched: %s", async (_name, response) => {
    const outcome = await run("gemini", part(response));
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record).toMatchObject({ ineligibleFunctionResponses: { failed: 1 } });
  });

  it.each([
    ["an unknown block type", { content: [text, { type: "future", text: "?" }] }, {}],
    ["Gemini-style parts in content", { content: [{ text: A }] }, {}],
    ["a non-object block", { content: [text, "loose"] }, {}],
    ["a non-boolean isError", { content: [text], isError: "no" }, {}],
    ["a text part with other fields", { output: A }, { parts: [{ text: A, x: 1 }] }],
    ["an unknown part", { output: A }, { parts: [{ text: A }, { other: 1 }] }],
  ])("skips the whole response for %s", async (_name, response, extra) => {
    const outcome = await run("gemini", part(response, extra));
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record).toMatchObject({
      eligibleFunctionResponses: 0,
      ineligibleFunctionResponses: { unsupported: 1 },
    });
  });

  it.each([
    ["a structured output next to content", { output: { rows: 1 }, content: [text] }],
    ["content that is a plain string", { content: A }],
    ["other fields that hold text", { result: A }],
  ])("leaves ambiguous shapes alone: %s", async (_name, response) => {
    expect((await run("gemini", part(response))).kind).toBe("unchanged");
  });

  it("still optimizes output next to media-only parts", async () => {
    const parts = [{ inlineData: { mimeType: "image/png", data: "AA==" } }, { new: 1 }];
    expect(await forwarded("gemini", part({ output: A }, { parts }))).toBe(
      part({ output: compact(A) }, { parts }),
    );
  });
});
