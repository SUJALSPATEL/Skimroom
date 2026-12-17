import { describe, expect, it } from "vitest";

import {
  ANTHROPIC_COUNT_TOKENS_ROUTE,
  ANTHROPIC_DEFAULT_BASE_URL,
  ANTHROPIC_MESSAGES_ROUTE,
  createAnthropicAdapter,
} from "../src/providers/anthropic.js";
import {
  getHeader,
  normalizeHeaders,
  sanitizeDownstreamResponseHeaders,
  sanitizeUpstreamRequestHeaders,
  type HeaderMap,
} from "../src/providers/headers.js";
import type { ProviderRequest } from "../src/providers/provider.js";

const adapter = createAnthropicAdapter();

function anthropicHeaders(extra: Record<string, string> = {}): HeaderMap {
  return {
    "content-type": "application/json",
    "x-api-key": "test-secret-key",
    "anthropic-version": "2023-06-01",
    ...extra,
  };
}

function request(
  body: unknown,
  headers: HeaderMap = anthropicHeaders(),
  overrides: Partial<ProviderRequest> = {},
): ProviderRequest {
  const payload = Buffer.from(
    typeof body === "string" ? body : JSON.stringify(body),
    "utf8",
  );
  return {
    route: ANTHROPIC_MESSAGES_ROUTE,
    method: "POST",
    pathname: "/v1/messages",
    search: "",
    headers,
    body: payload,
    requestId: "req_test",
    ...overrides,
  };
}

describe("provider headers", () => {
  it("normalizes header names and values without mutating input", () => {
    const normalized = normalizeHeaders({
      "X-Api-Key": "secret",
      "Anthropic-Beta": ["one", "two"],
      "x-empty": undefined,
    });
    expect(normalized).toEqual({
      "x-api-key": "secret",
      "anthropic-beta": ["one", "two"],
    });
    expect(getHeader(normalized, "X-API-KEY")).toBe("secret");
    expect(getHeader(normalized, "missing")).toBeUndefined();
  });

  it("strips hop-by-hop, connection-listed, and destination headers upstream", () => {
    const sanitized = sanitizeUpstreamRequestHeaders({
      "x-api-key": "secret",
      authorization: "Bearer token",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "messages-2023-12-15",
      "content-type": "application/json",
      host: "evil.example",
      connection: "keep-alive, x-custom-hop",
      "x-custom-hop": "drop-me",
      "proxy-authorization": "drop-me",
      "transfer-encoding": "chunked",
      "content-length": "1",
      expect: "100-continue",
      "x-forwarded-host": "evil.example",
      "x-forwarded-for": "203.0.113.7",
      forwarded: "host=evil.example",
      via: "1.1 proxy",
      "x-real-ip": "203.0.113.7",
      "user-agent": "anthropic-sdk/1.0",
    });
    expect(sanitized).toEqual({
      "x-api-key": "secret",
      authorization: "Bearer token",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "messages-2023-12-15",
      "content-type": "application/json",
      "user-agent": "anthropic-sdk/1.0",
    });
  });

  it("strips hop-by-hop response headers while preserving provider metadata", () => {
    const sanitized = sanitizeDownstreamResponseHeaders({
      "content-type": "text/event-stream",
      "request-id": "req_upstream",
      "anthropic-ratelimit-requests-remaining": "99",
      "retry-after": "3",
      "x-should-retry": "false",
      connection: "close, x-hop",
      "x-hop": "drop",
      "transfer-encoding": "chunked",
      "keep-alive": "timeout=5",
    });
    expect(sanitized).toEqual({
      "content-type": "text/event-stream",
      "request-id": "req_upstream",
      "anthropic-ratelimit-requests-remaining": "99",
      "retry-after": "3",
      "x-should-retry": "false",
    });
  });
});

describe("Anthropic adapter: routes", () => {
  it("declares the Messages and token-count routes", () => {
    expect(adapter.defaultBaseUrl).toBe(ANTHROPIC_DEFAULT_BASE_URL);
    expect(adapter.routes).toEqual([
      ANTHROPIC_MESSAGES_ROUTE,
      ANTHROPIC_COUNT_TOKENS_ROUTE,
    ]);
  });

  it("matches only supported method and path", () => {
    expect(adapter.matchRoute("POST", "/v1/messages")).toEqual(ANTHROPIC_MESSAGES_ROUTE);
    expect(adapter.matchRoute("post", "/v1/messages/count_tokens")).toEqual(
      ANTHROPIC_COUNT_TOKENS_ROUTE,
    );
    expect(adapter.matchRoute("GET", "/v1/messages")).toBeUndefined();
    expect(adapter.matchRoute("POST", "/v1/messages/batches")).toBeUndefined();
    expect(adapter.matchRoute("POST", "/v1/messages/")).toBeUndefined();
    expect(adapter.matchRoute("POST", "/v1/models")).toBeUndefined();
  });
});

describe("Anthropic adapter: validation", () => {
  const validBody = {
    model: "claude-sonnet-5",
    max_tokens: 128,
    system: "You are a careful assistant.",
    messages: [{ role: "user", content: "Hello" }],
    tools: [{ name: "lookup", input_schema: { type: "object" } }],
    stream: true,
  };

  it("accepts a valid request and preserves the exact body bytes", () => {
    const raw = Buffer.from(JSON.stringify(validBody), "utf8");
    const input = request(validBody, anthropicHeaders(), {
      body: raw,
      search: "?beta=true",
    });
    const result = adapter.validateRequest(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.request.body).toBe(raw);
    expect(result.request.upstreamPath).toBe("/v1/messages?beta=true");
    expect(result.request.route).toEqual(ANTHROPIC_MESSAGES_ROUTE);
    expect(result.request.metadata).toEqual({
      model: "claude-sonnet-5",
      streaming: true,
      messageCount: 1,
      hasSystem: true,
      toolCount: 1,
    });
    expect(result.request.headers).toMatchObject({
      "content-type": "application/json",
      "x-api-key": "test-secret-key",
      "anthropic-version": "2023-06-01",
    });
  });

  it("forwards both x-api-key and Authorization verbatim", () => {
    const headers = anthropicHeaders({ authorization: "Bearer bearer-token" });
    const result = adapter.validateRequest(request(validBody, headers));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request.headers["x-api-key"]).toBe("test-secret-key");
      expect(result.request.headers["authorization"]).toBe("Bearer bearer-token");
    }
  });

  it("accepts Authorization Bearer without x-api-key", () => {
    const headers: HeaderMap = {
      "content-type": "application/json; charset=utf-8",
      authorization: "Bearer token",
      "anthropic-version": "2023-06-01",
    };
    const result = adapter.validateRequest(request(validBody, headers));
    expect(result.ok).toBe(true);
  });

  it("supports token counting requests", () => {
    const result = adapter.validateRequest(
      request(validBody, anthropicHeaders(), {
        route: ANTHROPIC_COUNT_TOKENS_ROUTE,
        pathname: "/v1/messages/count_tokens",
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request.upstreamPath).toBe("/v1/messages/count_tokens");
    }
  });

  it("validates system and tools metadata conservatively", () => {
    const withBlocks = {
      model: "claude-opus-5",
      messages: [
        { role: "user", content: "x" },
        { role: "assistant", content: "y" },
      ],
      system: [{ type: "text", text: "sys" }],
    };
    const result = adapter.validateRequest(request(withBlocks));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request.metadata).toEqual({
        model: "claude-opus-5",
        streaming: false,
        messageCount: 2,
        hasSystem: true,
        toolCount: 0,
      });
    }
  });

  it.each([
    [
      "missing content-type",
      { "x-api-key": "k", "anthropic-version": "2023-06-01" },
      400,
      "invalid_request_error",
    ],
    [
      "non-JSON content-type",
      { ...anthropicHeaders(), "content-type": "text/plain" },
      400,
      "invalid_request_error",
    ],
    [
      "missing credentials",
      { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      401,
      "authentication_error",
    ],
    [
      "empty x-api-key",
      {
        "content-type": "application/json",
        "x-api-key": "   ",
        "anthropic-version": "2023-06-01",
      },
      401,
      "authentication_error",
    ],
    [
      "missing anthropic-version",
      { "content-type": "application/json", "x-api-key": "k" },
      400,
      "invalid_request_error",
    ],
  ])("rejects %s", (_name, headers, statusCode, errorType) => {
    const result = adapter.validateRequest(request(validBody, headers));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.statusCode).toBe(statusCode);
      expect(JSON.parse(result.response.body)).toMatchObject({
        type: "error",
        error: { type: errorType },
        request_id: "req_test",
      });
    }
  });

  it.each([
    ["invalid JSON", "{nope", "invalid_request_error"],
    ["array body", "[]", "invalid_request_error"],
    ["null body", "null", "invalid_request_error"],
    ["missing model", JSON.stringify({ messages: [] }), "invalid_request_error"],
    [
      "empty model",
      JSON.stringify({ model: "  ", messages: [] }),
      "invalid_request_error",
    ],
    ["missing messages", JSON.stringify({ model: "m" }), "invalid_request_error"],
    [
      "non-array messages",
      JSON.stringify({ model: "m", messages: {} }),
      "invalid_request_error",
    ],
    [
      "non-boolean stream",
      JSON.stringify({ model: "m", messages: [], stream: "yes" }),
      "invalid_request_error",
    ],
  ])("rejects %s with a provider-shaped 400", (_name, body, errorType) => {
    const result = adapter.validateRequest(request(body));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const payload = JSON.parse(result.response.body) as {
        type: string;
        error: { type: string; message: string };
        request_id: string;
      };
      expect(result.response.statusCode).toBe(400);
      expect(payload.type).toBe("error");
      expect(payload.error.type).toBe(errorType);
      expect(payload.request_id).toBe("req_test");
      expect(result.response.headers["content-type"]).toBe("application/json");
      expect(result.response.headers["request-id"]).toBe("req_test");
    }
  });
});

describe("Anthropic adapter: errors and categories", () => {
  it("builds redirect-free provider-shaped errors and merges extra headers", () => {
    const response = adapter.createErrorResponse({
      statusCode: 405,
      errorType: "invalid_request_error",
      message: "Method not allowed",
      requestId: "req_abc",
      headers: { allow: "POST" },
    });
    expect(response.statusCode).toBe(405);
    expect(response.headers).toEqual({
      "content-type": "application/json",
      "request-id": "req_abc",
      allow: "POST",
    });
    expect(JSON.parse(response.body)).toEqual({
      type: "error",
      error: { type: "invalid_request_error", message: "Method not allowed" },
      request_id: "req_abc",
    });
  });

  it("maps provider statuses to stable observability categories", () => {
    expect(adapter.errorCategory(400)).toBe("invalid-request");
    expect(adapter.errorCategory(401)).toBe("authentication");
    expect(adapter.errorCategory(403)).toBe("permission");
    expect(adapter.errorCategory(404)).toBe("not-found");
    expect(adapter.errorCategory(413)).toBe("request-too-large");
    expect(adapter.errorCategory(429)).toBe("rate-limit");
    expect(adapter.errorCategory(500)).toBe("provider-error");
    expect(adapter.errorCategory(529)).toBe("overloaded");
  });
});
