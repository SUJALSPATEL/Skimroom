import { afterEach, describe, expect, it } from "vitest";

import type { LocalProxy } from "../src/proxy/local-proxy.js";
import {
  createGeminiAdapter,
  GEMINI_DEFAULT_BASE_URL,
  GEMINI_DISPLAY_NAME,
  GEMINI_GENERATE_CONTENT_ROUTE,
  GEMINI_PROVIDER_ID,
  GEMINI_STREAM_GENERATE_CONTENT_ROUTE,
  geminiAdapter,
  parseGeminiPath,
} from "../src/providers/gemini.js";
import type { HeaderMap } from "../src/providers/headers.js";
import type { ProviderRequest } from "../src/providers/provider.js";
import {
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  wait,
  type MockUpstream,
} from "./helpers/proxy.js";

const adapter = createGeminiAdapter();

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

function geminiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-goog-api-key": "AIza-test-secret-key",
    ...extra,
  };
}

function request(
  body: unknown,
  headers: HeaderMap = geminiHeaders(),
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  const payload = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
  return {
    route: GEMINI_GENERATE_CONTENT_ROUTE,
    method: "POST",
    pathname: "/v1beta/models/gemini-2.0-flash:generateContent",
    search: "",
    headers,
    body: payload,
    requestId: "req_test",
    ...overrides,
  };
}

const CONTENTS_BODY = {
  contents: [
    { role: "user", parts: [{ text: "Hello Gemini" }] },
    {
      role: "model",
      parts: [{ functionCall: { name: "lookup", args: { id: "1" } } }],
    },
  ],
  systemInstruction: { role: "system", parts: [{ text: "Be careful." }] },
  tools: [
    {
      functionDeclarations: [
        { name: "lookup", description: "Look up an item", parameters: {} },
      ],
    },
  ],
  generationConfig: { temperature: 0.2 },
};

describe("Gemini adapter: path parsing", () => {
  it("parses version, model, and action from the request path", () => {
    expect(parseGeminiPath("/v1beta/models/gemini-2.0-flash:generateContent")).toEqual({
      version: "v1beta",
      model: "gemini-2.0-flash",
      action: "generateContent",
    });
    expect(parseGeminiPath("/v1/models/gemini-2.5-pro:streamGenerateContent")).toEqual({
      version: "v1",
      model: "gemini-2.5-pro",
      action: "streamGenerateContent",
    });
    expect(parseGeminiPath("/v1beta/models/gemini-2.0-flash")).toBeUndefined();
    expect(
      parseGeminiPath("/v1beta/models/gemini-2.0-flash:countTokens"),
    ).toBeUndefined();
  });
});

describe("Gemini adapter: declaration", () => {
  it("exposes the Gemini provider identity and both generation routes", () => {
    expect(adapter.id).toBe(GEMINI_PROVIDER_ID);
    expect(adapter.displayName).toBe(GEMINI_DISPLAY_NAME);
    expect(adapter.defaultBaseUrl).toBe(GEMINI_DEFAULT_BASE_URL);
    expect(adapter.routes).toEqual([
      GEMINI_GENERATE_CONTENT_ROUTE,
      GEMINI_STREAM_GENERATE_CONTENT_ROUTE,
    ]);
    expect(
      adapter.matchRoute("POST", "/v1beta/models/gemini-2.0-flash:generateContent"),
    ).toBe(GEMINI_GENERATE_CONTENT_ROUTE);
    expect(
      adapter.matchRoute("post", "/v1beta/models/gemini-2.0-flash:streamGenerateContent"),
    ).toBe(GEMINI_STREAM_GENERATE_CONTENT_ROUTE);
    expect(
      adapter.matchRoute("GET", "/v1beta/models/gemini-2.0-flash:generateContent"),
    ).toBeUndefined();
    expect(
      adapter.matchRoute("POST", "/v1beta/models/gemini-2.0-flash:countTokens"),
    ).toBeUndefined();
    expect(adapter.matchRoute("POST", "/v1/messages")).toBeUndefined();
  });
});

describe("Gemini adapter: request validation", () => {
  it("preserves body bytes, headers, query string, and parses model/streaming metadata", () => {
    const body = Buffer.from(JSON.stringify(CONTENTS_BODY), "utf8");
    const result = adapter.validateRequest(
      request(body, geminiHeaders(), {
        pathname: "/v1beta/models/gemini-2.0-flash:streamGenerateContent",
        search: "?alt=sse",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.body).toBe(body);
    expect(result.request.upstreamPath).toBe(
      "/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse",
    );
    expect(result.request.headers).toEqual({
      "content-type": "application/json",
      "x-goog-api-key": "AIza-test-secret-key",
    });
    expect(result.request.metadata).toEqual({
      model: "gemini-2.0-flash",
      streaming: true,
      messageCount: 2,
      hasSystem: true,
      toolCount: 1,
    });
  });

  it("accepts a ?key= query parameter in place of the header", () => {
    const result = adapter.validateRequest(
      request(
        { contents: [] },
        { "content-type": "application/json" },
        {
          search: "?key=AIza-query-key",
        },
      ),
    );
    expect(result.ok).toBe(true);
  });

  it("rejects non-JSON content types", () => {
    const result = adapter.validateRequest(
      request(CONTENTS_BODY, { "content-type": "text/plain", "x-goog-api-key": "k" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.statusCode).toBe(400);
  });

  it("requires a Gemini authentication header or key parameter", () => {
    const result = adapter.validateRequest(
      request(CONTENTS_BODY, { "content-type": "application/json" }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.statusCode).toBe(401);
    expect(result.response.body).not.toContain("AIza");
  });

  it("rejects an unrecognized path", () => {
    const result = adapter.validateRequest(
      request(CONTENTS_BODY, geminiHeaders(), {
        pathname: "/v1beta/models/gemini-2.0-flash:countTokens",
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.statusCode).toBe(404);
  });

  it("rejects malformed bodies", () => {
    const invalidJson = adapter.validateRequest(request("{not json"));
    expect(invalidJson.ok).toBe(false);
    const arrayBody = adapter.validateRequest(request("[]"));
    expect(arrayBody.ok).toBe(false);
  });

  it("keeps the API key out of error responses", () => {
    const result = adapter.validateRequest(
      request(CONTENTS_BODY, { "content-type": "application/json" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.body).not.toContain("AIza");
    }
  });

  it("maps upstream status codes to error categories", () => {
    expect(adapter.errorCategory(400)).toBe("invalid-request");
    expect(adapter.errorCategory(401)).toBe("authentication");
    expect(adapter.errorCategory(404)).toBe("not-found");
    expect(adapter.errorCategory(429)).toBe("rate-limit");
    expect(adapter.errorCategory(500)).toBe("provider-error");
  });
});

describe("LocalProxy: Gemini forwarding", () => {
  it("forwards the original body, api-key header, and query string untouched", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ candidates: [] }));
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: geminiAdapter,
    });
    proxies.push(proxy);

    const rawBody = JSON.stringify(CONTENTS_BODY);
    const response = await proxyRequest(url, {
      path: "/v1beta/models/gemini-2.0-flash:generateContent",
      headers: geminiHeaders({ "x-forwarded-for": "203.0.113.9" }),
      body: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(upstream.requests).toHaveLength(1);
    const forwarded = upstream.requests[0];
    expect(forwarded?.url).toBe("/v1beta/models/gemini-2.0-flash:generateContent");
    expect(forwarded?.body.toString("utf8")).toBe(rawBody);
    expect(forwarded?.headers["x-goog-api-key"]).toBe("AIza-test-secret-key");
    expect(forwarded?.headers["x-forwarded-for"]).toBeUndefined();

    const record = await waitForRecord(proxy);
    expect(record).toMatchObject({
      provider: "gemini",
      model: "gemini-2.0-flash",
      endpoint: GEMINI_GENERATE_CONTENT_ROUTE.path,
      supportedEndpoint: true,
      requestStatus: "completed",
      responseStatus: 200,
      streaming: false,
      transformed: false,
    });
  });

  it("forwards streaming SSE responses for streamGenerateContent transparently", async () => {
    const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"Hi"}]}}]}\r\n\r\n';
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write(sse);
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: geminiAdapter,
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      path: "/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse",
      headers: geminiHeaders(),
      body: JSON.stringify({ contents: [] }),
    });
    expect(response.statusCode).toBe(200);
    expect(response.bodyText).toBe(sse);
    const record = await waitForRecord(proxy);
    expect(record.streaming).toBe(true);
  });

  it("rejects unsupported routes locally without calling upstream", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: geminiAdapter,
    });
    proxies.push(proxy);

    const countTokens = await proxyRequest(url, {
      path: "/v1beta/models/gemini-2.0-flash:countTokens",
      headers: geminiHeaders(),
      body: JSON.stringify({ contents: [] }),
    });
    expect(countTokens.statusCode).toBe(404);
    expect(upstream.requests).toHaveLength(0);
  });

  it("rejects a wrong method on a valid generateContent path with 405 and Allow, not 404", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      provider: geminiAdapter,
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      method: "GET",
      path: "/v1beta/models/gemini-2.0-flash:generateContent",
      headers: geminiHeaders(),
    });
    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe("POST");
    expect(upstream.requests).toHaveLength(0);
  });
});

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
