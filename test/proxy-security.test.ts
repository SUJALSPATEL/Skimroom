import { request as httpRequest } from "node:http";
import { connect } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import type { LocalProxy } from "../src/proxy/local-proxy.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  VALID_MESSAGES_BODY,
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

function rawRequest(
  port: number,
  payload: string,
): Promise<{ readonly data: string; readonly closed: boolean }> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    let data = "";
    let closed = false;
    socket.setTimeout(1500);
    socket.on("connect", () => {
      socket.write(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
    });
    socket.on("close", () => {
      closed = true;
      resolve({ data, closed });
    });
    socket.on("timeout", () => {
      socket.destroy();
    });
    socket.on("error", () => undefined);
  });
}

describe("LocalProxy: security", () => {
  it("strips client-controlled destination and proxy-chain headers before forwarding", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders({
        forwarded: "for=203.0.113.9;host=evil.example;proto=https",
        via: "1.1 proxy.evil.example",
        "x-forwarded-for": "203.0.113.9",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
        "x-forwarded-port": "443",
        "x-forwarded-prefix": "/evil",
        "x-original-host": "evil.example",
        "x-host": "evil.example",
        "x-rewrite-url": "https://evil.example/admin",
        "x-real-ip": "203.0.113.9",
        "true-client-ip": "203.0.113.9",
        "x-custom-trace": "trace-123",
        "x-api-key": "test-secret-api-key",
      }),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(200);

    const forwarded = upstream.requests[0];
    expect(forwarded?.headers.host).toBe(new URL(upstream.url).host);
    for (const stripped of [
      "forwarded",
      "via",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-forwarded-port",
      "x-forwarded-prefix",
      "x-original-host",
      "x-host",
      "x-rewrite-url",
      "x-real-ip",
      "true-client-ip",
    ]) {
      expect(forwarded?.headers[stripped], stripped).toBeUndefined();
    }
    expect(forwarded?.headers["x-custom-trace"]).toBe("trace-123");
    expect(forwarded?.headers["x-api-key"]).toBe("test-secret-api-key");
    expect(forwarded?.headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("removes hop-by-hop request headers including Connection-listed headers", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const response = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify(VALID_MESSAGES_BODY);
      const req = httpRequest(
        new URL("/v1/messages", url),
        {
          method: "POST",
          headers: {
            ...anthropicHeaders(),
            "content-length": String(Buffer.byteLength(body)),
            connection: "keep-alive, x-custom-hop, x-another-hop",
            "keep-alive": "timeout=5",
            "proxy-authorization": "Basic dXNlcjpwYXNz",
            "proxy-connection": "keep-alive",
            te: "trailers",
            upgrade: "websocket",
            "x-custom-hop": "remove-me",
            "x-another-hop": "remove-me-too",
            "x-end-to-end": "keep-me",
          },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on("end", () => {
            resolve(res.statusCode ?? 0);
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
    expect(response).toBe(200);

    const forwarded = upstream.requests[0];
    for (const stripped of [
      "keep-alive",
      "proxy-authorization",
      "proxy-connection",
      "te",
      "upgrade",
      "x-custom-hop",
      "x-another-hop",
    ]) {
      expect(forwarded?.headers[stripped], stripped).toBeUndefined();
    }
    // Node recomputes framing for the upstream socket; the client's
    // Connection value and any headers it listed must not survive.
    expect(forwarded?.headers.connection).toBe("close");
    expect(forwarded?.headers["x-end-to-end"]).toBe("keep-me");
  });

  it("removes hop-by-hop response headers and preserves end-to-end arrays", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "req_resp");
      res.setHeader("connection", "x-upstream-hop");
      res.setHeader("x-upstream-hop", "should-not-pass");
      res.setHeader("proxy-authenticate", "Basic realm=test");
      res.setHeader("set-cookie", ["a=1; Path=/", "b=2; Path=/"]);
      res.setHeader("x-end-to-end", "preserved");
      res.end('{"ok":true}');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(200);
    expect(response.bodyText).toBe('{"ok":true}');
    expect(response.headers["x-upstream-hop"]).toBeUndefined();
    expect(response.headers["proxy-authenticate"]).toBeUndefined();
    expect(response.headers["x-end-to-end"]).toBe("preserved");
    expect(response.headers["request-id"]).toBe("req_resp");
    expect(response.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  it("rejects absolute-form, scheme-relative, and backslash request targets", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, address } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    for (const rawTarget of [
      "http://evil.example/v1/messages",
      "https://evil.example/v1/messages",
      "//evil.example/v1/messages",
      "/\\evil.example/v1/messages",
      "/__skimroom/../v1/messages",
      "/v1/messages/%2e%2e/status",
      "v1/messages",
    ]) {
      const result = await new Promise<{ statusCode: number; body: string }>(
        (resolve, reject) => {
          const body = JSON.stringify(VALID_MESSAGES_BODY);
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: address.port,
              path: rawTarget,
              method: "POST",
              headers: {
                ...anthropicHeaders(),
                "content-length": String(Buffer.byteLength(body)),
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
            },
          );
          req.on("error", reject);
          req.end(body);
        },
      );
      expect(result.statusCode, rawTarget).toBe(400);
      if (result.body.length > 0) {
        expect(JSON.parse(result.body), rawTarget).toMatchObject({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Invalid request target",
          },
        });
      }
    }
    expect(upstream.requests).toHaveLength(0);
    expect(proxy.records.every((record) => record.requestStatus === "rejected")).toBe(
      true,
    );
  });

  it("rejects non-loopback, malformed, and missing Host headers before forwarding", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, address, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    for (const host of [
      "evil.example",
      "evil.example:8787",
      "127.0.0.1.evil.example",
      "127.0.0.1@evil.example",
      "192.168.1.5:8787",
      "localhost.evil.example",
      "[::1]evil",
      "[::1]:99999",
      "localhost:",
      "127.0.0.1:",
      "[127.0.0.1]",
      "127.0.0.1:99999",
    ]) {
      const response = await proxyRequest(url, {
        headers: anthropicHeaders({ host }),
        body: JSON.stringify(VALID_MESSAGES_BODY),
      });
      expect(response.statusCode, host).toBe(400);
      expect(JSON.parse(response.bodyText), host).toMatchObject({
        type: "error",
        error: { type: "invalid_request_error", message: "Invalid Host header" },
      });
    }
    const status = await proxyRequest(url, {
      method: "GET",
      path: "/__skimroom/status",
      headers: { host: "evil.example" },
    });
    expect(status.statusCode).toBe(400);

    const missing = await rawRequest(
      address.port,
      "POST /v1/messages HTTP/1.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
    );
    expect(missing.data.startsWith("HTTP/1.1 400")).toBe(true);
    expect(upstream.requests).toHaveLength(0);

    for (const host of [
      new URL(url).host,
      "localhost",
      "localhost:8787",
      "[::1]:8787",
      "127.0.0.2:9999",
    ]) {
      const response = await proxyRequest(url, {
        headers: anthropicHeaders({ host }),
        body: JSON.stringify(VALID_MESSAGES_BODY),
      });
      expect(response.statusCode, host).toBe(200);
    }
    expect(upstream.requests).toHaveLength(5);
  });

  it("handles malformed raw HTTP headers without crashing", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, address, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const malformed = await rawRequest(
      address.port,
      "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nBroken Header\r\n\r\n",
    );
    expect(malformed.data).toContain("400 Bad Request");
    expect(malformed.closed).toBe(true);
    expect(upstream.requests).toHaveLength(0);

    const oversized = await rawRequest(
      address.port,
      `GET /__skimroom/status HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${"a".repeat(20_000)}\r\n\r\n`,
    );
    expect(oversized.data.startsWith("HTTP/1.1 400")).toBe(true);

    const healthy = await proxyRequest(url, {
      method: "GET",
      path: "/__skimroom/status",
      headers: {},
    });
    expect(healthy.statusCode).toBe(200);
  });

  it("keeps credentials, prompts, and sensitive headers out of records, status, and local errors", async () => {
    const apiKey = "sk-ant-super-secret-key-12345";
    const prompt = "TOP SECRET PROMPT CONTENT";
    const customHeader = "secret-header-value-987";
    const callbacks: unknown[] = [];
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "provider_req_1");
      res.end(
        '{"type":"error","error":{"type":"api_error","message":"provider unavailable"}}',
      );
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      observability: {
        onRecord: (record) => {
          callbacks.push(record);
        },
      },
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      path: "/v1/messages?api_key=query-secret&beta=true",
      headers: anthropicHeaders({
        "x-api-key": apiKey,
        "x-sensitive": customHeader,
      }),
      body: JSON.stringify({
        model: "claude-sonnet-5",
        system: `system ${prompt}`,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    expect(response.statusCode).toBe(502);

    // Local validation errors must also stay content-free.
    const missingAuth = await proxyRequest(url, {
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
    });
    expect(missingAuth.statusCode).toBe(401);

    const unsupported = await proxyRequest(url, {
      path: `/v1/unknown?token=${apiKey}`,
      headers: anthropicHeaders({ "x-api-key": apiKey }),
      body: "{}",
    });
    expect(unsupported.statusCode).toBe(404);

    const status = await proxyRequest(url, {
      method: "GET",
      path: "/__skimroom/status",
      headers: { authorization: `Bearer ${apiKey}` },
    });

    const recordText = JSON.stringify(proxy.records);
    const callbackText = JSON.stringify(callbacks);
    for (const text of [
      recordText,
      callbackText,
      status.bodyText,
      response.bodyText === "" ? "" : response.bodyText,
      missingAuth.bodyText,
      unsupported.bodyText,
    ]) {
      expect(text).not.toContain(apiKey);
      expect(text).not.toContain(prompt);
      expect(text).not.toContain(customHeader);
      expect(text).not.toContain("query-secret");
    }
    for (const record of proxy.records) {
      expect(record.endpoint).not.toContain("?");
      expect(Object.keys(record)).not.toContain("headers");
      expect(Object.keys(record)).not.toContain("body");
      expect(Object.keys(record)).not.toContain("requestBody");
      expect(Object.keys(record)).not.toContain("responseBody");
      expect(Object.keys(record)).not.toContain("apiKey");
    }
    expect(proxy.records[0]?.endpoint).toBe("/v1/messages");
  });

  it("never forwards unsupported routes, methods, or non-loopback configuration", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, address, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);
    expect(address.host).toBe("127.0.0.1");
    expect(address.url.startsWith("http://127.0.0.1:")).toBe(true);

    for (const path of [
      "/",
      "/v1/models",
      "/v1/messages/batches",
      "/v1/complete",
      "/v1/messages/../files",
    ]) {
      const response = await proxyRequest(url, {
        path,
        headers: anthropicHeaders(),
        body: "{}",
      });
      expect(response.statusCode, path).toBe(404);
    }
    const options = await proxyRequest(url, {
      method: "OPTIONS",
      path: "/v1/messages",
      headers: anthropicHeaders(),
    });
    expect(options.statusCode).toBe(405);
    expect(options.headers.allow).toBe("POST");
    expect(upstream.requests).toHaveLength(0);
  });
});
