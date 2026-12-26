/**
 * JSON tokens must survive the proxy: for each provider, the bytes that reach the
 * upstream are the client's bytes with only the optimized string replaced, and
 * that string is the tool output with only insignificant whitespace removed.
 */
import { afterEach, describe, expect, it } from "vitest";

import { optimize } from "../src/index.js";
import type { ProviderAdapter } from "../src/providers/provider.js";
import { anthropicAdapter } from "../src/providers/anthropic.js";
import { geminiAdapter } from "../src/providers/gemini.js";
import { openAiAdapter } from "../src/providers/openai.js";
import { withoutInsignificantWhitespace } from "./helpers/json-text.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  startTestProxy,
} from "./helpers/proxy.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const HOSTILE_MEMBERS = String.raw`"dup" : 1,
  "dup" : 2,
  "10" : "ten", "9" : "nine",
  "price" : 1.10,
  "long" : 0.1000000000000000055511151231257827,
  "tiny" : 1e-400,
  "exponents" : [ 2.50E+07, 1e-7 ],
  "zero" : -0,
  "id" : 12345678901234567890,
  "text" : "  a \" b \\\\ \/ \u00e9 \ud800 ${"\u2028"}  "`;

const TOOL_OUTPUT = `{
  "rows" : [
    ${Array.from({ length: 12 }, () => `{ ${HOSTILE_MEMBERS} }`).join(",\n    ")}
  ]
}`;

interface ProviderPath {
  readonly name: string;
  readonly adapter: ProviderAdapter;
  readonly path: string;
  readonly headers: Record<string, string>;
  /** Raw request text around one tool-output string token. */
  readonly body: (token: string) => string;
}

const OPENAI_HEADERS = {
  "content-type": "application/json",
  authorization: "Bearer sk-test-secret-key",
};

const PATHS: readonly ProviderPath[] = [
  {
    name: "Anthropic tool_result",
    adapter: anthropicAdapter,
    path: "/v1/messages",
    headers: anthropicHeaders(),
    body: (token) => `{ "model":"claude-sonnet-5", "max_tokens":512,
 "metadata":{ ${HOSTILE_MEMBERS} },
 "messages":[ {"role":"user","content":[
   {"type":"tool_result", "tool_use_id":"toolu_1", "content" : ${token}, "extra":{ ${HOSTILE_MEMBERS} } } ]} ] }
`,
  },
  {
    name: "OpenAI function_call_output",
    adapter: openAiAdapter,
    path: "/v1/responses",
    headers: OPENAI_HEADERS,
    body: (token) => `{ "model":"gpt-5", "metadata":{ ${HOSTILE_MEMBERS} },
 "input":[ {"type":"function_call_output", "call_id":"c1", "output" : ${token}, "extra":{ ${HOSTILE_MEMBERS} } } ] }
`,
  },
  {
    name: "OpenAI custom_tool_call_output",
    adapter: openAiAdapter,
    path: "/v1/responses",
    headers: OPENAI_HEADERS,
    body: (token) => `{ "model":"gpt-5", "metadata":{ ${HOSTILE_MEMBERS} },
 "input":[ {"type":"custom_tool_call_output", "call_id":"c1", "output" : [
   {"type":"input_text", "text":"short"},
   {"type":"input_text", "text" : ${token}, "extra":{ ${HOSTILE_MEMBERS} } } ] } ] }
`,
  },
  {
    name: "Gemini functionResponse",
    adapter: geminiAdapter,
    path: "/v1beta/models/gemini-2.0-flash:generateContent",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": "AIza-test-secret-key",
    },
    body: (token) => `{ "generationConfig":{ ${HOSTILE_MEMBERS} },
 "contents":[ {"role":"user","parts":[ {"functionResponse":{"name":"f","id":"1","response":{
   "output" : ${token}, "extra":{ ${HOSTILE_MEMBERS} } }}} ]} ] }
`,
  },
];

async function forward(target: ProviderPath, body: Buffer): Promise<Buffer | undefined> {
  const upstream = await startMockUpstream();
  cleanups.push(() => upstream.close());
  const { proxy, url } = await startTestProxy(upstream.url, {
    provider: target.adapter,
    transformation: {
      mode: "enabled",
      toolResults: { enabled: true, strategies: ["json-compaction"] },
    },
  });
  cleanups.push(() => proxy.stop());
  const response = await proxyRequest(url, {
    path: target.path,
    headers: target.headers,
    body,
  });
  expect(response.statusCode).toBe(200);
  expect(upstream.requests).toHaveLength(1);
  return upstream.requests[0]?.body;
}

describe.each(PATHS)("JSON token integrity through the proxy: $name", (target) => {
  it("compacts the output and forwards every other byte unchanged", async () => {
    const sent = target.body(JSON.stringify(TOOL_OUTPUT));
    const forwarded = await forward(target, Buffer.from(sent, "utf8"));
    const compact = withoutInsignificantWhitespace(TOOL_OUTPUT);
    expect(compact.length).toBeLessThan(TOOL_OUTPUT.length);
    expect(forwarded?.toString("utf8")).toBe(target.body(JSON.stringify(compact)));
  });

  it("forwards a body with malformed UTF-8 unchanged", async () => {
    const [before, after] = target.body("@").split("@");
    const token = JSON.stringify(TOOL_OUTPUT);
    const sent = Buffer.concat([
      Buffer.from(`${before ?? ""}${token.slice(0, -1)}`, "utf8"),
      Buffer.from([0xff]),
      Buffer.from(`"${after ?? ""}`, "utf8"),
    ]);
    expect((await forward(target, sent))?.equals(sent)).toBe(true);
  });
});

describe("JSON token integrity through the SDK", () => {
  it("removes only insignificant whitespace", async () => {
    const result = await optimize({ content: TOOL_OUTPUT, contentType: "json" });
    expect(result.changed).toBe(true);
    expect(result.optimizedContent).toBe(withoutInsignificantWhitespace(TOOL_OUTPUT));
  });
});
