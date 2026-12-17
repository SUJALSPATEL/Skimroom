import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import type { LocalProxy } from "../src/proxy/local-proxy.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  VALID_MESSAGES_BODY,
  wait,
  type MockUpstream,
} from "./helpers/proxy.js";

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

describe("LocalProxy: Anthropic forwarding", () => {
  it("forwards the exact request bytes, query, headers, and provider response", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "msg_upstream_123");
      res.setHeader("anthropic-ratelimit-requests-remaining", "41");
      res.setHeader("anthropic-ratelimit-tokens-remaining", "1000");
      res.end('{"id":"msg_1","type":"message","content":[{"type":"text","text":"hi"}]}');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    // Deliberately unusual formatting and Unicode: the proxy must not
    // JSON-compact, re-serialize, or otherwise alter the request body.
    const rawBody =
      '{\n  "model": "claude-sonnet-5",\n  "messages": [{"role":"user","content":"héllo 🌍"}],\n  "max_tokens": 64\n}';
    const response = await proxyRequest(url, {
      path: "/v1/messages?beta=true",
      headers: anthropicHeaders({
        "anthropic-beta": "messages-2023-12-15",
        "anthropic-workspace-id": "wrkspc_test",
        "user-agent": "anthropic-sdk-typescript/1.0",
      }),
      body: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.bodyText).toBe(
      '{"id":"msg_1","type":"message","content":[{"type":"text","text":"hi"}]}',
    );
    expect(response.headers["content-type"]).toBe("application/json");
    expect(response.headers["request-id"]).toBe("msg_upstream_123");
    expect(response.headers["anthropic-ratelimit-requests-remaining"]).toBe("41");
    expect(response.headers["anthropic-ratelimit-tokens-remaining"]).toBe("1000");
    expect(response.headers["x-skimroom-request-id"]).toMatch(/^req_/);

    expect(upstream.requests).toHaveLength(1);
    const forwarded = upstream.requests[0];
    expect(forwarded?.method).toBe("POST");
    expect(forwarded?.url).toBe("/v1/messages?beta=true");
    expect(forwarded?.body.toString("utf8")).toBe(rawBody);
    expect(forwarded?.body.equals(Buffer.from(rawBody, "utf8"))).toBe(true);
    expect(forwarded?.headers).toMatchObject({
      "content-type": "application/json",
      "x-api-key": "test-secret-api-key",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "messages-2023-12-15",
      "anthropic-workspace-id": "wrkspc_test",
      "user-agent": "anthropic-sdk-typescript/1.0",
      "content-length": String(Buffer.byteLength(rawBody, "utf8")),
    });
  });

  it("forwards token-count requests and Authorization credentials", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "count_upstream");
      res.end('{"input_tokens":42}');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const body = JSON.stringify({
      model: "claude-opus-5",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "caption this" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "AAAA" },
            },
          ],
        },
      ],
      tools: [{ name: "tool", input_schema: { type: "object" } }],
    });
    const response = await proxyRequest(url, {
      path: "/v1/messages/count_tokens",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer oauth-token",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "token-counting-2024-11-01",
      },
      body,
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.bodyText)).toEqual({ input_tokens: 42 });
    expect(upstream.requests[0]?.url).toBe("/v1/messages/count_tokens");
    expect(upstream.requests[0]?.headers.authorization).toBe("Bearer oauth-token");
    expect(upstream.requests[0]?.headers["x-api-key"]).toBeUndefined();
    expect(upstream.requests[0]?.headers["anthropic-beta"]).toBe(
      "token-counting-2024-11-01",
    );
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(body);
  });

  it("preserves tools, tool calls, thinking blocks, and tool_result pairing bytes", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true}');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const body = {
      model: "claude-sonnet-5",
      max_tokens: 2048,
      thinking: { type: "enabled", budget_tokens: 1024 },
      system: [
        { type: "text", text: "System one", cache_control: { type: "ephemeral" } },
      ],
      tools: [
        {
          name: "get_weather",
          description: "Weather lookup",
          input_schema: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      ],
      tool_choice: { type: "auto" },
      messages: [
        { role: "user", content: "Weather in Paris?" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Need weather", signature: "sig_abc==" },
            {
              type: "tool_use",
              id: "toolu_01ABC",
              name: "get_weather",
              input: { city: "Paris" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01ABC",
              content: [{ type: "text", text: "Sunny, 22C" }],
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(body);
    const response = await proxyRequest(url, {
      headers: anthropicHeaders({ "anthropic-beta": "interleaved-thinking-2025-05-14" }),
      body: raw,
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(raw);
    interface ForwardedBody {
      readonly messages: readonly {
        readonly content: readonly {
          readonly signature?: string;
          readonly input?: unknown;
          readonly tool_use_id?: string;
        }[];
      }[];
    }
    const forwarded = JSON.parse(
      upstream.requests[0]?.body.toString("utf8") ?? "",
    ) as ForwardedBody;
    expect(forwarded).toEqual(body);
    expect(forwarded.messages[1]?.content[0]?.signature).toBe("sig_abc==");
    expect(forwarded.messages[1]?.content[1]?.input).toEqual({ city: "Paris" });
    expect(forwarded.messages[2]?.content[0]?.tool_use_id).toBe("toolu_01ABC");
  });

  it("propagates provider error status, body, and retry headers without retrying", async () => {
    const providerError =
      '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"},"request_id":"req_provider"}';
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 429;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "req_provider");
      res.setHeader("retry-after", "7");
      res.setHeader("x-should-retry", "true");
      res.setHeader("anthropic-ratelimit-requests-reset", "2026-12-18T00:00:00Z");
      res.end(providerError);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(429);
    expect(response.bodyText).toBe(providerError);
    expect(response.headers["request-id"]).toBe("req_provider");
    expect(response.headers["retry-after"]).toBe("7");
    expect(response.headers["x-should-retry"]).toBe("true");
    expect(response.headers["anthropic-ratelimit-requests-reset"]).toBe(
      "2026-12-18T00:00:00Z",
    );
    expect(upstream.requests).toHaveLength(1);
    expect(proxy.records.at(-1)).toMatchObject({
      provider: "anthropic",
      model: "claude-sonnet-5",
      method: "POST",
      endpoint: "/v1/messages",
      supportedEndpoint: true,
      requestStatus: "completed",
      responseStatus: 429,
      errorCategory: "rate-limit",
      transformed: false,
      optimizationMode: "observe-only",
    });
  });

  it("propagates provider validation errors verbatim when they reach upstream", async () => {
    const providerError =
      '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_auth"}';
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "req_auth");
      res.end(providerError);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders({ "x-api-key": "wrong-key" }),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(401);
    expect(response.bodyText).toBe(providerError);
    expect(upstream.requests).toHaveLength(1);
    expect(proxy.records.at(-1)?.errorCategory).toBe("authentication");
  });
});

describe("LocalProxy: validation and routing", () => {
  it("rejects requests the adapter cannot validate without contacting upstream", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const cases: {
      name: string;
      headers?: Record<string, string>;
      body: string;
      status: number;
      type: string;
    }[] = [
      {
        name: "missing authentication",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(VALID_MESSAGES_BODY),
        status: 401,
        type: "authentication_error",
      },
      {
        name: "missing anthropic-version",
        headers: { "content-type": "application/json", "x-api-key": "k" },
        body: JSON.stringify(VALID_MESSAGES_BODY),
        status: 400,
        type: "invalid_request_error",
      },
      {
        name: "wrong content type",
        headers: anthropicHeaders({ "content-type": "text/plain" }),
        body: JSON.stringify(VALID_MESSAGES_BODY),
        status: 400,
        type: "invalid_request_error",
      },
      {
        name: "invalid JSON",
        headers: anthropicHeaders(),
        body: '{"model":',
        status: 400,
        type: "invalid_request_error",
      },
      {
        name: "missing model",
        headers: anthropicHeaders(),
        body: JSON.stringify({ messages: [] }),
        status: 400,
        type: "invalid_request_error",
      },
    ];

    for (const testCase of cases) {
      const response = await proxyRequest(url, {
        ...(testCase.headers === undefined ? {} : { headers: testCase.headers }),
        body: testCase.body,
      });
      const payload = JSON.parse(response.bodyText) as {
        type: string;
        error: { type: string; message: string };
        request_id: string;
      };
      expect(response.statusCode, testCase.name).toBe(testCase.status);
      expect(payload.type, testCase.name).toBe("error");
      expect(payload.error.type, testCase.name).toBe(testCase.type);
      expect(payload.request_id, testCase.name).toBe(
        response.headers["x-skimroom-request-id"],
      );
      expect(response.headers["request-id"], testCase.name).toBe(payload.request_id);
      expect(proxy.records.at(-1)?.requestStatus, testCase.name).toBe("rejected");
    }
    expect(upstream.requests).toHaveLength(0);
  });

  it("rejects unsupported routes and wrong methods instead of proxying them", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const unsupported = await proxyRequest(url, {
      path: "/v1/models",
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(unsupported.statusCode).toBe(404);
    expect(JSON.parse(unsupported.bodyText)).toMatchObject({
      type: "error",
      error: { type: "not_found_error" },
    });
    expect(proxy.records.at(-1)).toMatchObject({
      supportedEndpoint: false,
      requestStatus: "rejected",
      errorCategory: "not-found",
      responseStatus: 404,
    });

    const wrongMethod = await proxyRequest(url, {
      method: "GET",
      path: "/v1/messages",
      headers: anthropicHeaders(),
    });
    expect(wrongMethod.statusCode).toBe(405);
    expect(wrongMethod.headers.allow).toBe("POST");
    expect(JSON.parse(wrongMethod.bodyText)).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
    expect(proxy.records.at(-1)).toMatchObject({
      supportedEndpoint: false,
      errorCategory: "method-not-allowed",
      responseStatus: 405,
    });

    const batches = await proxyRequest(url, {
      path: "/v1/messages/batches",
      headers: anthropicHeaders(),
      body: "{}",
    });
    expect(batches.statusCode).toBe(404);
    expect(upstream.requests).toHaveLength(0);
  });

  it("handles internal status routes with the correct method", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const status = await proxyRequest(url, {
      method: "GET",
      path: "/__skimroom/status",
      headers: {},
    });
    expect(status.statusCode).toBe(200);
    expect(status.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(status.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(status.bodyText)).toMatchObject({
      name: "skimroom",
      status: "running",
      provider: "anthropic",
      mode: "observe-only",
      optimization: "none",
    });
    expect(proxy.records).toHaveLength(0);

    const postStatus = await proxyRequest(url, {
      method: "POST",
      path: "/__skimroom/status",
      headers: { "content-type": "application/json", "content-length": "0" },
      body: "",
    });
    expect(postStatus.statusCode).toBe(405);
    expect(postStatus.headers.allow).toBe("GET");
  });
});

describe("LocalProxy: reliability", () => {
  it("returns a redacted 502 when the upstream is unreachable", async () => {
    const temporary = createServer();
    await new Promise<void>((resolve) => {
      temporary.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const port = (temporary.address() as AddressInfo).port;
    await new Promise<void>((resolve) => {
      temporary.close(() => {
        resolve();
      });
    });

    const { proxy, url } = await startTestProxy(`http://127.0.0.1:${String(port)}`);
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(502);
    const payload = JSON.parse(response.bodyText) as {
      type: string;
      error: { type: string; message: string };
      request_id: string;
    };
    expect(payload.type).toBe("error");
    expect(payload.error.type).toBe("api_error");
    expect(payload.error.message).toBe("Upstream provider is unavailable");
    expect(payload.error.message).not.toContain(String(port));
    expect(response.headers["x-skimroom-request-id"]).toBe(payload.request_id);
    expect(proxy.records.at(-1)).toMatchObject({
      requestStatus: "failed",
      responseStatus: 502,
      errorCategory: "upstream-unavailable",
    });
  });

  it("times out an unresponsive upstream with 504 and does not retry", async () => {
    let closed = false;
    const upstream = await startMockUpstream((req, res) => {
      res.on("close", () => {
        closed = true;
      });
      req.resume();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      upstreamTimeoutMs: 60,
    });
    proxies.push(proxy);

    const started = Date.now();
    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(504);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(JSON.parse(response.bodyText)).toMatchObject({
      type: "error",
      error: { type: "api_error", message: "Upstream provider timed out" },
    });
    expect(upstream.requests).toHaveLength(1);
    await wait(50);
    expect(closed).toBe(true);
    expect(proxy.records.at(-1)).toMatchObject({
      requestStatus: "failed",
      responseStatus: 504,
      errorCategory: "upstream-timeout",
    });
  });

  it("enforces the request size boundary and rejects oversized bodies early", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const body = JSON.stringify(VALID_MESSAGES_BODY);
    const maxRequestBytes = Buffer.byteLength(body, "utf8");
    const { proxy, url } = await startTestProxy(upstream.url, { maxRequestBytes });
    proxies.push(proxy);

    const accepted = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body,
    });
    expect(accepted.statusCode).toBe(200);
    expect(upstream.requests).toHaveLength(1);

    const rejected = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: `${body} `,
    });
    expect(rejected.statusCode).toBe(413);
    const payload = JSON.parse(rejected.bodyText) as {
      type: string;
      error: { type: string; message: string };
    };
    expect(payload.type).toBe("error");
    expect(payload.error.type).toBe("request_too_large");
    expect(upstream.requests).toHaveLength(1);
    expect(proxy.records.at(-1)).toMatchObject({
      requestStatus: "rejected",
      responseStatus: 413,
      errorCategory: "request-too-large",
    });
  });

  it("enforces the request size limit for chunked bodies without Content-Length", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      maxRequestBytes: 32,
    });
    proxies.push(proxy);

    const response = await new Promise<{ statusCode: number; body: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          new URL("/v1/messages", url),
          {
            method: "POST",
            headers: { ...anthropicHeaders(), "transfer-encoding": "chunked" },
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => {
              chunks.push(chunk);
            });
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.write("x".repeat(20));
        req.write("y".repeat(20));
        req.end();
      },
    );
    expect(response.statusCode).toBe(413);
    expect(upstream.requests).toHaveLength(0);
  });

  it("times out stalled client request bodies with 408", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      requestTimeoutMs: 60,
    });
    proxies.push(proxy);

    const response = await new Promise<{ statusCode: number; body: string }>(
      (resolve, reject) => {
        const req = httpRequest(
          new URL("/v1/messages", url),
          {
            method: "POST",
            headers: {
              ...anthropicHeaders(),
              "content-length": "100",
            },
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => {
              chunks.push(chunk);
            });
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.write('{"model":');
      },
    );
    expect(response.statusCode).toBe(408);
    expect(JSON.parse(response.body)).toMatchObject({
      type: "error",
      error: { message: "Timed out while reading the request body" },
    });
    expect(upstream.requests).toHaveLength(0);
    expect(proxy.records.at(-1)).toMatchObject({
      requestStatus: "failed",
      responseStatus: 408,
      errorCategory: "request-timeout",
    });
  });

  it("handles concurrent requests independently", async () => {
    const upstream = await startMockUpstream(async (_req, res, body) => {
      await wait(10);
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", `up_${String(upstream.requests.length)}`);
      const echoed: unknown = JSON.parse(body.toString("utf8"));
      res.end(JSON.stringify({ echoed }));
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const count = 12;
    const responses = await Promise.all(
      Array.from({ length: count }, (_value, index) =>
        proxyRequest(url, {
          headers: anthropicHeaders({ "x-api-key": `key-${String(index)}` }),
          body: JSON.stringify({
            model: `claude-model-${String(index)}`,
            messages: [{ role: "user", content: `request ${String(index)}` }],
          }),
        }),
      ),
    );
    for (let index = 0; index < count; index += 1) {
      const response = responses[index];
      expect(response?.statusCode).toBe(200);
      expect(JSON.parse(response?.bodyText ?? "{}")).toEqual({
        echoed: {
          model: `claude-model-${String(index)}`,
          messages: [{ role: "user", content: `request ${String(index)}` }],
        },
      });
    }
    expect(upstream.requests).toHaveLength(count);
    expect(proxy.records).toHaveLength(count);
    const models = new Set(proxy.records.map((record) => record.model));
    expect(models.size).toBe(count);
  });
});
