import { afterEach, describe, expect, it } from "vitest";

import { createProxyObservability } from "../src/proxy/observability.js";
import type { LocalProxy } from "../src/proxy/local-proxy.js";
import type { ProxyRequestRecord } from "../src/proxy/types.js";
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

function sampleRecord(overrides: Partial<ProxyRequestRecord> = {}): ProxyRequestRecord {
  return {
    requestId: "req_1",
    provider: "anthropic",
    method: "POST",
    endpoint: "/v1/messages",
    supportedEndpoint: true,
    requestStatus: "completed",
    requestBytes: 100,
    responseBytes: 200,
    durationMs: 10,
    streaming: false,
    optimizationMode: "observe-only",
    transformed: false,
    optimizationCandidates: [],
    startedAt: "2026-12-18T00:00:00.000Z",
    ...overrides,
  };
}

describe("Proxy observability collector", () => {
  it("bounds retained records and invokes onRecord safely", () => {
    const seen: ProxyRequestRecord[] = [];
    const collector = createProxyObservability({
      maxRecords: 2,
      onRecord: (record) => {
        seen.push(record);
        throw new Error("observer failure must be swallowed");
      },
    });
    collector.record(sampleRecord({ requestId: "a" }));
    collector.record(sampleRecord({ requestId: "b" }));
    collector.record(sampleRecord({ requestId: "c" }));
    expect(collector.records().map((record) => record.requestId)).toEqual(["b", "c"]);
    expect(seen).toHaveLength(3);
    expect(Object.isFrozen(collector.records()[0])).toBe(true);
    collector.clear();
    expect(collector.records()).toHaveLength(0);
  });

  it("is a complete no-op when disabled", () => {
    const seen: ProxyRequestRecord[] = [];
    const collector = createProxyObservability({
      enabled: false,
      onRecord: (record) => {
        seen.push(record);
      },
    });
    collector.record(sampleRecord());
    expect(collector.records()).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });
});

describe("LocalProxy: observability", () => {
  it("records content-free request metadata, sizes, timings, and correlation id", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "up_1");
      res.end('{"result":"ok"}');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const body = JSON.stringify(VALID_MESSAGES_BODY);
    const response = await proxyRequest(url, {
      path: "/v1/messages?beta=true",
      headers: anthropicHeaders(),
      body,
    });
    expect(response.statusCode).toBe(201);
    const requestIdHeader = response.headers["x-skimroom-request-id"];
    expect(typeof requestIdHeader).toBe("string");
    expect(proxy.records).toHaveLength(1);
    const record = proxy.records[0];
    expect(record).toMatchObject({
      requestId: requestIdHeader,
      provider: "anthropic",
      model: "claude-sonnet-5",
      method: "POST",
      endpoint: "/v1/messages",
      supportedEndpoint: true,
      requestStatus: "completed",
      responseStatus: 201,
      requestBytes: Buffer.byteLength(body),
      responseBytes: Buffer.byteLength('{"result":"ok"}'),
      streaming: false,
      optimizationMode: "observe-only",
      transformed: false,
      optimizationCandidates: ["system", "messages", "tools"],
    });
    expect(record?.errorCategory).toBeUndefined();
    expect(typeof record?.timeToFirstByteMs).toBe("number");
    expect(typeof record?.durationMs).toBe("number");
    expect(typeof record?.startedAt).toBe("string");
    expect(new Date(record?.startedAt ?? "").toString()).not.toBe("Invalid Date");
    expect(Object.keys(record ?? {})).toHaveLength(17);
    expect(Object.isFrozen(record)).toBe(true);
  });

  it("honors enabled=false and maxRecords in the running proxy", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const disabledCalls: unknown[] = [];
    const disabled = await startTestProxy(upstream.url, {
      observability: {
        enabled: false,
        onRecord: (record) => {
          disabledCalls.push(record);
        },
      },
    });
    proxies.push(disabled.proxy);
    const response = await proxyRequest(disabled.url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(200);
    expect(disabled.proxy.records).toHaveLength(0);
    expect(disabledCalls).toHaveLength(0);

    const bounded = await startTestProxy(upstream.url, {
      observability: { maxRecords: 2 },
    });
    proxies.push(bounded.proxy);
    for (let index = 0; index < 4; index += 1) {
      const result = await proxyRequest(bounded.url, {
        headers: anthropicHeaders(),
        body: JSON.stringify({
          ...VALID_MESSAGES_BODY,
          model: `claude-model-${String(index)}`,
        }),
      });
      expect(result.statusCode).toBe(200);
    }
    expect(bounded.proxy.records.map((record) => record.model)).toEqual([
      "claude-model-2",
      "claude-model-3",
    ]);
  });

  it("records rejected requests without unsupported endpoint details", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      path: "/v1/messages",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(401);
    expect(proxy.records[0]).toMatchObject({
      endpoint: "/v1/messages",
      supportedEndpoint: true,
      requestStatus: "rejected",
      responseStatus: 401,
      errorCategory: "authentication",
      transformed: false,
      optimizationCandidates: [],
    });
    expect(proxy.records[0]?.model).toBeUndefined();
    expect(proxy.records[0]?.timeToFirstByteMs).toBeUndefined();
  });

  it("caps oversized model metadata and omits arbitrary unsupported paths", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const longModel = "m".repeat(5000);
    const body = JSON.stringify({ ...VALID_MESSAGES_BODY, model: longModel });
    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body,
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(body);
    expect(proxy.records[0]?.model).toBe(longModel.slice(0, 256));

    const unsupported = await proxyRequest(url, {
      path: "/sk-ant-secret-path-token?vault=private",
      headers: anthropicHeaders(),
      body: "{}",
    });
    expect(unsupported.statusCode).toBe(404);
    const record = proxy.records[1];
    expect(record).toMatchObject({
      endpoint: "(unsupported)",
      supportedEndpoint: false,
      requestStatus: "rejected",
      responseStatus: 404,
    });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("sk-ant-secret-path-token");
    expect(serialized).not.toContain("vault=private");
  });
});
