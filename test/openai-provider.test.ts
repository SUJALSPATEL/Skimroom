import { request as httpRequest, type IncomingMessage } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import type { LocalProxy } from "../src/proxy/local-proxy.js";
import {
  createOpenAiAdapter,
  OPENAI_DEFAULT_BASE_URL,
  OPENAI_DISPLAY_NAME,
  OPENAI_PROVIDER_ID,
  OPENAI_RESPONSES_ROUTE,
  openAiAdapter,
} from "../src/providers/openai.js";
import type { HeaderMap } from "../src/providers/headers.js";
import type { ProviderRequest } from "../src/providers/provider.js";
import {
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  wait,
  type MockUpstream,
} from "./helpers/proxy.js";

const adapter = createOpenAiAdapter();

const upstreams: MockUpstream[] = [];
const proxies: LocalProxy[] = [];

afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    await proxy.stop();
  }
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
});

function openAiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: "Bearer sk-test-secret-key",
    ...extra,
  };
}

function request(
  body: unknown,
  headers: HeaderMap = openAiHeaders(),
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  const payload = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
  return {
    route: OPENAI_RESPONSES_ROUTE,
    method: "POST",
    pathname: "/v1/responses",
    search: "",
    headers,
    body: payload,
    requestId: "req_test",
    ...overrides,
  };
}

const RESPONSES_BODY = {
  model: "gpt-5",
  instructions: "Be careful.",
  input: [
    { role: "developer", content: "Use tools when needed" },
    { role: "user", content: [{ type: "input_text", text: "Hello responses" }] },
  ],
  tools: [
    {
      type: "function",
      name: "lookup",
      description: "Look up an item",
      parameters: { type: "object", properties: { id: { type: "string" } } },
    },
  ],
  tool_choice: "auto",
  parallel_tool_calls: true,
  reasoning: { summary: "auto" },
  store: false,
  include: ["reasoning.encrypted_content"],
  previous_response_id: "resp_prev",
  metadata: { trace: "abc" },
  stream: false,
};

describe("OpenAI Responses adapter: declaration", () => {
  it("exposes the OpenAI provider identity and only the Responses route", () => {
    expect(adapter.id).toBe(OPENAI_PROVIDER_ID);
    expect(adapter.displayName).toBe(OPENAI_DISPLAY_NAME);
    expect(adapter.defaultBaseUrl).toBe(OPENAI_DEFAULT_BASE_URL);
    expect(adapter.routes).toEqual([OPENAI_RESPONSES_ROUTE]);
    expect(OPENAI_RESPONSES_ROUTE).toEqual({
      id: "responses",
      kind: "responses",
      method: "POST",
      path: "/v1/responses",
    });
    expect(adapter.matchRoute("POST", "/v1/responses")).toBe(OPENAI_RESPONSES_ROUTE);
    expect(adapter.matchRoute("post", "/v1/responses")).toBe(OPENAI_RESPONSES_ROUTE);
    // Retrieval, model discovery, and other endpoints are not invented.
    expect(adapter.matchRoute("GET", "/v1/responses/resp_123")).toBeUndefined();
    expect(adapter.matchRoute("GET", "/v1/responses")).toBeUndefined();
    expect(adapter.matchRoute("POST", "/v1/chat/completions")).toBeUndefined();
    expect(adapter.matchRoute("POST", "/v1/messages")).toBeUndefined();
    expect(adapter.matchRoute("DELETE", "/v1/responses/resp_123")).toBeUndefined();
  });
});

describe("OpenAI Responses adapter: request validation", () => {
  it("preserves body bytes, headers, and raw query string", () => {
    const body = Buffer.from(JSON.stringify(RESPONSES_BODY), "utf8");
    const result = adapter.validateRequest(
      request(body, openAiHeaders({ "openai-beta": "responses=v1" }), {
        search: "?api-version=2025-04-01&trace=%2Fone",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.request.body).toBe(body);
    expect(result.request.upstreamPath).toBe(
      "/v1/responses?api-version=2025-04-01&trace=%2Fone",
    );
    expect(result.request.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer sk-test-secret-key",
      "openai-beta": "responses=v1",
    });
    expect(result.request.metadata).toEqual({
      model: "gpt-5",
      streaming: false,
      messageCount: 2,
      hasSystem: true,
      toolCount: 1,
    });
  });

  it("accepts an api-key header and string input", () => {
    const result = adapter.validateRequest(
      request(
        { model: "gpt-5", input: "hello", stream: true },
        { "content-type": "application/json; charset=utf-8", "api-key": "azure-key" },
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.request.headers).toEqual({
      "content-type": "application/json; charset=utf-8",
      "api-key": "azure-key",
    });
    expect(result.request.metadata).toEqual({
      model: "gpt-5",
      streaming: true,
      messageCount: 1,
      hasSystem: false,
      toolCount: 0,
    });
  });

  it("accepts a Responses request without input (previous_response_id usage)", () => {
    const result = adapter.validateRequest(
      request({ model: "gpt-5", previous_response_id: "resp_prev" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.request.metadata.messageCount).toBe(0);
  });

  it("rejects non-JSON content types", () => {
    const result = adapter.validateRequest(
      request(RESPONSES_BODY, {
        "content-type": "text/plain",
        authorization: "Bearer sk-test",
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.response.statusCode).toBe(400);
    expect(JSON.parse(result.response.body)).toMatchObject({
      error: {
        type: "invalid_request_error",
        message: "Content-Type must be application/json",
      },
      request_id: "req_test",
    });
  });

  it("requires an OpenAI authentication header", () => {
    const result = adapter.validateRequest(
      request(RESPONSES_BODY, { "content-type": "application/json" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.response.statusCode).toBe(401);
    expect(JSON.parse(result.response.body)).toMatchObject({
      error: { type: "authentication_error" },
    });
  });

  it("rejects malformed and invalid request bodies", () => {
    const invalidJson = adapter.validateRequest(request("{not json"));
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.response.statusCode).toBe(400);
    }

    const arrayBody = adapter.validateRequest(request("[]"));
    expect(arrayBody.ok).toBe(false);

    const missingModel = adapter.validateRequest(request({ input: "hi" }));
    expect(missingModel.ok).toBe(false);
    if (!missingModel.ok) {
      expect(JSON.parse(missingModel.response.body)).toMatchObject({
        error: { message: "model: field required" },
      });
    }

    const badInput = adapter.validateRequest(request({ model: "gpt-5", input: 42 }));
    expect(badInput.ok).toBe(false);

    const badStream = adapter.validateRequest(request({ model: "gpt-5", stream: "yes" }));
    expect(badStream.ok).toBe(false);
  });

  it("keeps credentials out of error responses", () => {
    const result = adapter.validateRequest(
      request({ input: "hi" }, openAiHeaders({ authorization: "Bearer sk-leak-me" })),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.body).not.toContain("sk-leak-me");
      expect(result.response.headers["x-request-id"]).toBe("req_test");
      expect(result.response.headers["content-type"]).toBe("application/json");
    }
  });

  it("maps upstream status codes to error categories", () => {
    expect(adapter.errorCategory(400)).toBe("invalid-request");
    expect(adapter.errorCategory(401)).toBe("authentication");
    expect(adapter.errorCategory(403)).toBe("permission");
    expect(adapter.errorCategory(404)).toBe("not-found");
    expect(adapter.errorCategory(413)).toBe("request-too-large");
    expect(adapter.errorCategory(429)).toBe("rate-limit");
    expect(adapter.errorCategory(500)).toBe("provider-error");
    expect(adapter.errorCategory(503)).toBe("provider-error");
  });

  it("creates OpenAI-shaped local error responses", () => {
    const response = adapter.createErrorResponse({
      statusCode: 502,
      errorType: "api_error",
      message: "Upstream failed",
      requestId: "req_err",
    });
    expect(response.statusCode).toBe(502);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "x-request-id": "req_err",
    });
    expect(JSON.parse(response.body)).toEqual({
      error: {
        message: "Upstream failed",
        type: "api_error",
        param: null,
        code: null,
      },
      request_id: "req_err",
    });
  });
});

describe("LocalProxy: OpenAI Responses forwarding", () => {
  it("forwards the original body, auth headers, and query string untouched", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("x-request-id", "resp_upstream_1");
      res.setHeader("openai-processing-ms", "12");
      res.end(
        JSON.stringify({
          id: "resp_1",
          object: "response",
          status: "completed",
          output: [],
        }),
      );
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const rawBody = JSON.stringify(RESPONSES_BODY);
    const response = await proxyRequest(url, {
      path: "/v1/responses?api-version=2025-04-01&trace=%2Fone",
      headers: openAiHeaders({
        "openai-beta": "responses=v1",
        "x-codex-turn-metadata": '{"turn_id":"t1"}',
        "x-stainless-os": "Windows",
        "x-forwarded-for": "203.0.113.9",
        "x-custom-hop": "strip-me",
        connection: "keep-alive, x-custom-hop",
      }),
      body: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["x-request-id"]).toBe("resp_upstream_1");
    expect(response.headers["openai-processing-ms"]).toBe("12");
    expect(response.headers["x-skimroom-request-id"]).toEqual(expect.any(String));
    expect(response.bodyText).toBe(
      JSON.stringify({
        id: "resp_1",
        object: "response",
        status: "completed",
        output: [],
      }),
    );

    expect(upstream.requests).toHaveLength(1);
    const forwarded = upstream.requests[0];
    expect(forwarded?.method).toBe("POST");
    expect(forwarded?.url).toBe("/v1/responses?api-version=2025-04-01&trace=%2Fone");
    expect(forwarded?.body.toString("utf8")).toBe(rawBody);
    expect(forwarded?.headers.authorization).toBe("Bearer sk-test-secret-key");
    expect(forwarded?.headers["openai-beta"]).toBe("responses=v1");
    expect(forwarded?.headers["x-codex-turn-metadata"]).toBe('{"turn_id":"t1"}');
    expect(forwarded?.headers["x-stainless-os"]).toBe("Windows");
    // Forwarding-only headers and hop-by-hop headers are stripped.
    expect(forwarded?.headers["x-forwarded-for"]).toBeUndefined();
    expect(forwarded?.headers["x-custom-hop"]).toBeUndefined();

    const record = await waitForRecord(proxy);
    expect(record).toMatchObject({
      provider: "openai",
      model: "gpt-5",
      endpoint: "/v1/responses",
      supportedEndpoint: true,
      requestStatus: "completed",
      responseStatus: 200,
      streaming: false,
      transformed: false,
      optimizationMode: "observe-only",
    });
  });

  it("never applies Anthropic tool-result transformations to Responses input", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const body = {
      model: "gpt-5",
      input: [
        {
          type: "function_call_output",
          call_id: "call_1",
          output: JSON.stringify({ rows: Array.from({ length: 500 }, (_, i) => i) }),
        },
      ],
      stream: false,
    };
    const rawBody = JSON.stringify(body);
    const response = await proxyRequest(url, {
      path: "/v1/responses",
      headers: openAiHeaders(),
      body: rawBody,
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(rawBody);
    const record = await waitForRecord(proxy);
    expect(record.transformed).toBe(false);
    expect(proxy.transformationEnabled).toBe(false);
  });

  it("propagates provider error status, headers, and body without retrying", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 429;
      res.setHeader("content-type", "application/json");
      res.setHeader("x-request-id", "req_rate_limited");
      res.setHeader("retry-after", "7");
      res.end(
        JSON.stringify({
          error: {
            message: "Rate limit reached",
            type: "rate_limit_error",
            param: null,
            code: "rate_limit_exceeded",
          },
        }),
      );
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      path: "/v1/responses",
      headers: openAiHeaders(),
      body: JSON.stringify({ model: "gpt-5", input: "hi", stream: false }),
    });
    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("7");
    expect(response.headers["x-request-id"]).toBe("req_rate_limited");
    expect(JSON.parse(response.bodyText)).toEqual({
      error: {
        message: "Rate limit reached",
        type: "rate_limit_error",
        param: null,
        code: "rate_limit_exceeded",
      },
    });
    expect(upstream.requests).toHaveLength(1);
    const record = await waitForRecord(proxy);
    expect(record).toMatchObject({
      provider: "openai",
      responseStatus: 429,
      errorCategory: "rate-limit",
      requestStatus: "completed",
    });
  });

  it("rejects unsupported routes and methods locally without calling upstream", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const retrieval = await proxyRequest(url, {
      method: "GET",
      path: "/v1/responses/resp_1",
      headers: openAiHeaders(),
    });
    expect(retrieval.statusCode).toBe(404);

    const getResponses = await proxyRequest(url, {
      method: "GET",
      path: "/v1/responses",
      headers: openAiHeaders(),
    });
    expect(getResponses.statusCode).toBe(405);
    expect(getResponses.headers.allow).toBe("POST");

    const chat = await proxyRequest(url, {
      path: "/v1/chat/completions",
      headers: openAiHeaders(),
      body: JSON.stringify({ model: "gpt-5", messages: [] }),
    });
    expect(chat.statusCode).toBe(404);

    const anthropic = await proxyRequest(url, {
      path: "/v1/messages",
      headers: openAiHeaders(),
      body: JSON.stringify({ model: "claude", messages: [] }),
    });
    expect(anthropic.statusCode).toBe(404);

    const unauth = await proxyRequest(url, {
      path: "/v1/responses",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5", input: "hi" }),
    });
    expect(unauth.statusCode).toBe(401);
    expect(JSON.parse(unauth.bodyText)).toMatchObject({
      error: { type: "authentication_error" },
    });

    expect(upstream.requests).toHaveLength(0);
    expect(
      proxy.records
        .filter((record) => record.responseStatus === 404)
        .every((record) => !record.supportedEndpoint),
    ).toBe(true);
    expect(proxy.records.find((record) => record.responseStatus === 405)).toMatchObject({
      endpoint: "/v1/responses",
      responseStatus: 405,
    });
  });

  it("reports missing upstream connectivity as a 502 OpenAI-shaped error", async () => {
    const upstream = await startMockUpstream();
    const deadUrl = upstream.url;
    await upstream.close();
    const { proxy, url } = await startTestProxy(deadUrl, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      path: "/v1/responses",
      headers: openAiHeaders(),
      body: JSON.stringify({ model: "gpt-5", input: "hi" }),
    });
    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.bodyText)).toMatchObject({
      error: { type: "api_error" },
    });
    expect(response.bodyText).not.toContain("sk-test-secret-key");
  });
});

function openResponsesStream(
  baseUrl: string,
  body: string,
  options: { onResponse?: (res: IncomingMessage) => void } = {},
): {
  readonly req: ReturnType<typeof httpRequest>;
  readonly chunks: Buffer[];
  readonly ended: Promise<void>;
  readonly aborted: Promise<void>;
  received(): Buffer;
} {
  const chunks: Buffer[] = [];
  let resolveEnd: () => void = () => undefined;
  let resolveAborted: () => void = () => undefined;
  const ended = new Promise<void>((done) => {
    resolveEnd = done;
  });
  const aborted = new Promise<void>((done) => {
    resolveAborted = done;
  });
  const req = httpRequest(
    new URL("/v1/responses", baseUrl),
    {
      method: "POST",
      headers: {
        ...openAiHeaders({ accept: "text/event-stream" }),
        "content-length": String(Buffer.byteLength(body)),
      },
      agent: false,
    },
    (res) => {
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on("end", () => {
        resolveEnd();
      });
      res.on("aborted", () => {
        resolveAborted();
      });
      res.on("close", () => {
        if (!res.complete) {
          resolveAborted();
        }
        resolveEnd();
      });
      res.on("error", () => {
        resolveAborted();
      });
      options.onResponse?.(res);
    },
  );
  req.on("error", () => {
    resolveAborted();
    resolveEnd();
  });
  req.end(body);
  return {
    req,
    chunks,
    ended,
    aborted,
    received: () => Buffer.concat(chunks),
  };
}

async function waitForRecord(
  proxy: LocalProxy,
  timeoutMs = 2000,
): Promise<LocalProxy["records"][number]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = proxy.records[0];
    if (found !== undefined) {
      return found;
    }
    await wait(5);
  }
  throw new Error("timed out waiting for proxy record");
}

const SSE_EVENTS = [
  'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","status":"in_progress"}}\n\n',
  ": keep-alive\n\n",
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_1","delta":"Hello 🌍"}\n\n',
  'event: response.output_text.done\ndata: {"type":"response.output_text.done","sequence_number":2,"item_id":"msg_1","text":"Hello 🌍"}\n\n',
  'event: response.failed\ndata: {"type":"response.failed","sequence_number":3,"response":{"id":"resp_1","status":"failed","error":{"code":"server_error","message":"boom"}}}\n\n',
];

describe("LocalProxy: OpenAI Responses streaming", () => {
  const streamBody = JSON.stringify({
    model: "gpt-5",
    input: [{ role: "user", content: "hi" }],
    stream: true,
    store: false,
  });

  it("forwards fragmented SSE bytes exactly without parsing or buffering", async () => {
    const full = Buffer.from(SSE_EVENTS.join(""), "utf8");
    const fragments: Buffer[] = [];
    let offset = 0;
    for (const size of [1, 3, 2, 9, 1, 64, 5, 2, 33, 4, 11]) {
      if (offset >= full.length) {
        break;
      }
      fragments.push(full.subarray(offset, offset + size));
      offset += size;
    }
    fragments.push(full.subarray(offset));

    const upstream = await startMockUpstream(async (_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.setHeader("cache-control", "no-cache");
      res.setHeader("x-request-id", "req_sse_1");
      for (const fragment of fragments) {
        res.write(fragment);
        await wait(1);
      }
      // Terminating without a `[DONE]` sentinel (as Responses API streams do)
      // is forwarded as-is.
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const stream = openResponsesStream(url, streamBody);
    await stream.ended;

    expect(stream.received().equals(full)).toBe(true);
    const record = await waitForRecord(proxy);
    expect(record).toMatchObject({
      provider: "openai",
      endpoint: "/v1/responses",
      streaming: true,
      requestStatus: "completed",
      responseStatus: 200,
      responseBytes: full.length,
      transformed: false,
    });
  });

  it("delivers deltas before the upstream completes the response", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstream = await startMockUpstream(async (_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write(SSE_EVENTS[0]);
      res.write(SSE_EVENTS[1]);
      await gate;
      res.write(SSE_EVENTS[2]);
      res.write('event: response.completed\ndata: {"type":"response.completed"}\n\n');
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const stream = openResponsesStream(url, streamBody);
    const deadline = Date.now() + 2000;
    while (stream.chunks.length === 0 && Date.now() < deadline) {
      await wait(5);
    }
    expect(stream.received().toString("utf8")).toContain("response.created");
    expect(proxy.records).toHaveLength(0);
    release();
    await stream.ended;
    expect(stream.received().toString("utf8")).toContain("response.completed");
    expect((await waitForRecord(proxy)).requestStatus).toBe("completed");
  });

  it("propagates client cancellation of a Responses stream upstream", async () => {
    let upstreamClosed = false;
    const connection = { closed: false };
    const upstream = await startMockUpstream((req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write(SSE_EVENTS[0]);
      res.on("close", () => {
        upstreamClosed = true;
        connection.closed = true;
      });
      req.on("close", () => {
        upstreamClosed = true;
        connection.closed = true;
        res.end();
      });
      // Never completes on its own; cancellation must tear it down.
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const stream = openResponsesStream(url, streamBody);
    const deadline = Date.now() + 2000;
    while (stream.chunks.length === 0 && Date.now() < deadline) {
      await wait(5);
    }
    stream.req.destroy();
    const closeDeadline = Date.now() + 2000;
    while (!connection.closed && Date.now() < closeDeadline) {
      await wait(10);
    }
    expect(upstreamClosed).toBe(true);
    const record = await waitForRecord(proxy);
    expect(["aborted", "client-disconnected", "completed"]).toContain(
      record.requestStatus,
    );
  });

  it("surfaces an interrupted upstream stream to the client", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write(SSE_EVENTS[0]);
      setTimeout(() => {
        res.destroy();
      }, 20);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: openAiAdapter,
    });
    proxies.push(proxy);

    const stream = openResponsesStream(url, streamBody);
    await Promise.race([stream.ended, stream.aborted]);
    const record = await waitForRecord(proxy);
    expect(record.requestStatus).not.toBe("completed");
    expect(record.responseStatus).toBe(200);
  });
});
