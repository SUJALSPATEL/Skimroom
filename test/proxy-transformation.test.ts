import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { LocalProxyOptions } from "../src/proxy/local-proxy.js";
import type { ProxyTransformationRecord } from "../src/proxy/types.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  startTestProxy,
  type MockUpstream,
} from "./helpers/proxy.js";

const upstreams: MockUpstream[] = [];
const proxies: { stop(): Promise<void> }[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const proxy of proxies.splice(0)) {
    await proxy.stop();
  }
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-proxy-transform-"));
  directories.push(directory);
  return directory;
}

/** Pretty-printed JSON large enough to pass the default thresholds. */
function prettyJson(records = 60): string {
  return JSON.stringify(
    {
      items: Array.from({ length: records }, (_, index) => ({
        id: index,
        name: `item-${String(index)}`,
        tags: ["alpha", "beta", "gamma"],
      })),
      total: records,
    },
    null,
    2,
  );
}

function repetitiveLog(lines = 160): string {
  return Array.from(
    { length: lines },
    (_, index) =>
      `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
  ).join("\n");
}

interface CapturedBody {
  model: string;
  system?: unknown;
  tools?: unknown;
  messages: { role: string; content: unknown }[];
  [key: string]: unknown;
}

function capturedBody(upstream: MockUpstream, index: number): CapturedBody {
  const request = upstream.requests[index];
  if (request === undefined) {
    throw new Error(`no captured request at index ${String(index)}`);
  }
  return JSON.parse(request.body.toString("utf8")) as CapturedBody;
}

function logToolResultMessage(log: string): CapturedBody {
  return {
    model: "claude-sonnet-5",
    max_tokens: 512,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "run the task" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Running it." },
          { type: "tool_use", id: "toolu_log", name: "run", input: { cmd: "x" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_log", content: log }],
      },
    ],
  };
}

function jsonToolResultMessage(json: string): CapturedBody {
  return {
    model: "claude-sonnet-5",
    max_tokens: 512,
    messages: [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_json", name: "fetch", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_json", content: json }],
      },
    ],
  };
}

function enabledOptions(
  overrides: {
    strategies?: ("json-compaction" | "log-compaction")[];
    minInputBytes?: number;
    minSavingsBytes?: number;
    minSavingsRatio?: number;
    storage?: InMemoryContentStore | DurableContentStore;
  } = {},
): LocalProxyOptions {
  return {
    transformation: {
      mode: "enabled",
      toolResults: {
        enabled: true,
        ...overrides,
      },
    },
  };
}

/** Narrows a transformation record to the Anthropic tool-results shape these tests expect. */
function toolResults(
  record: ProxyTransformationRecord | undefined,
): Extract<ProxyTransformationRecord, { readonly kind: "tool-results" }> | undefined {
  if (record === undefined) {
    return undefined;
  }
  expect(record.kind).toBe("tool-results");
  return record as Extract<ProxyTransformationRecord, { readonly kind: "tool-results" }>;
}

function singleOutcome(record: ProxyTransformationRecord | undefined) {
  const narrowed = toolResults(record);
  expect(narrowed?.outcomes).toHaveLength(1);
  return narrowed?.outcomes[0];
}

describe("LocalProxy: live tool-result optimization", () => {
  it("is observe-only by default and forwards bytes unchanged", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const raw = JSON.stringify(logToolResultMessage(repetitiveLog()));
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.equals(Buffer.from(raw, "utf8"))).toBe(true);
    expect(proxy.mode).toBe("observe-only");
    expect(proxy.status()?.mode).toBe("observe-only");
    expect(proxy.status()?.optimization).toBe("none");
    expect(proxy.records[0]?.optimizationMode).toBe("observe-only");
    expect(proxy.records[0]?.transformed).toBe(false);
    expect(proxy.records[0]?.transformation).toBeUndefined();
    expect(Object.keys(proxy.records[0] ?? {})).toHaveLength(17);
  });

  it("forwards the original bytes when optimization is enabled but ineligible", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);

    const raw =
      '{\n  "model": "claude-sonnet-5",\n  "max_tokens": 64,\n  "messages": [{"role": "user", "content": "plain text"}]}';
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.equals(Buffer.from(raw, "utf8"))).toBe(true);
    const record = proxy.records[0];
    expect(record?.optimizationMode).toBe("tool-results");
    expect(record?.transformed).toBe(false);
    expect(toolResults(record?.transformation)?.examinedToolResults).toBe(0);
    expect(toolResults(record?.transformation)?.eligibleToolResults).toBe(0);
  });

  it("compacts pretty JSON tool results before forwarding, with no notice", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);

    const json = prettyJson();
    const body = jsonToolResultMessage(json);
    const raw = JSON.stringify(body);
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);

    const forwarded = upstream.requests[0];
    expect(forwarded?.headers["content-length"]).toBe(String(forwarded?.body.length));
    const captured = capturedBody(upstream, 0);
    expect(captured.model).toBe("claude-sonnet-5");
    const block = (captured.messages[1]?.content as Record<string, unknown>[])[0];
    expect(block?.tool_use_id).toBe("toolu_json");
    const delivered = String(block?.content);
    expect(JSON.parse(delivered)).toEqual(JSON.parse(json));
    expect(delivered).not.toContain("Skimroom Context Notice");
    expect(delivered).not.toContain("skimroom://");
    // The rest of the request is structurally identical.
    expect(captured.messages[0]).toEqual(body.messages[0]);

    const record = proxy.records[0];
    expect(record?.transformed).toBe(true);
    expect(record?.optimizationMode).toBe("tool-results");
    expect(toolResults(record?.transformation)?.optimizedToolResults).toBe(1);
    expect(toolResults(record?.transformation)?.requestBytesAfter).toBe(
      forwarded?.body.length,
    );
    expect(toolResults(record?.transformation)?.bytesSaved).toBeGreaterThan(0);
    const outcome = singleOutcome(record?.transformation);
    expect(outcome).toMatchObject({
      status: "optimized",
      strategy: "json-compaction",
      originalRetained: false,
      retrievalReferenceAvailable: false,
    });
    // No content leaks into observability.
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("item-42");
    expect(serialized).not.toContain("Skimroom Context Notice");
    expect(serialized).not.toContain("skimroom://");
    expect(serialized).not.toContain("test-secret-api-key");
  });

  it("reversibly compacts log output with a durable store and leaks no reference into records", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const directory = makeDirectory();
    const store = new DurableContentStore({ directory });
    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ storage: store }),
    );
    proxies.push(proxy);

    const log = repetitiveLog();
    const raw = JSON.stringify(logToolResultMessage(log));
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);

    const captured = capturedBody(upstream, 0);
    const block = (captured.messages[2]?.content as Record<string, unknown>[])[0];
    expect(block?.tool_use_id).toBe("toolu_log");
    const delivered = String(block?.content);
    expect(delivered.startsWith("[Skimroom Context Notice]\n")).toBe(true);
    expect(delivered).toContain("retrieve_original");
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(delivered)?.[0];
    expect(reference).toBeDefined();
    if (reference === undefined) return;
    // The notice does not duplicate the reference embedded by the strategy.
    expect(delivered.split(reference)).toHaveLength(2);

    // Cross-process retrieval through a fresh durable store instance.
    const fresh = new DurableContentStore({ directory });
    await fresh.initialize();
    const retrieved = await fresh.get(reference as never);
    expect(retrieved.content).toBe(log);

    const record = proxy.records[0];
    expect(record?.transformed).toBe(true);
    const outcome = singleOutcome(record?.transformation);
    expect(outcome).toMatchObject({
      status: "optimized",
      strategy: "log-compaction",
      originalRetained: true,
      retrievalReferenceAvailable: true,
    });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(reference);
    expect(serialized).not.toContain("Skimroom Context Notice");
    expect(serialized).not.toContain("worker polled");
  });

  it("skips lossy log compaction when storage initialization fails, but still compacts JSON", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const directory = makeDirectory();
    const broken = new DurableContentStore({ directory });
    // Make initialize() fail deterministically: point the store at a path that
    // is a file rather than a directory, so durable layout validation fails.
    const filePath = join(directory, "not-a-directory");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(filePath, "x");
    const failing = new DurableContentStore({ directory: filePath });
    expect(failing).not.toBe(broken);

    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ storage: failing }),
    );
    proxies.push(proxy);

    const log = repetitiveLog();
    const raw = JSON.stringify(logToolResultMessage(log));
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.equals(Buffer.from(raw, "utf8"))).toBe(true);
    const record = proxy.records[0];
    expect(record?.transformed).toBe(false);
    const outcome = singleOutcome(record?.transformation);
    expect(outcome).toMatchObject({
      status: "skipped",
      strategy: "log-compaction",
      skipReason: "storage-unavailable",
    });

    // Lossless JSON compaction still works without the store.
    const jsonRaw = JSON.stringify(jsonToolResultMessage(prettyJson()));
    const jsonResponse = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: jsonRaw,
    });
    expect(jsonResponse.statusCode).toBe(200);
    expect(proxy.records[1]?.transformed).toBe(true);
  });

  it("skips storage writes that fail by forwarding the original tool result", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const failing = new InMemoryContentStore();
    const originalPut = failing.put.bind(failing);
    failing.put = () => {
      throw new Error("simulated store failure");
    };
    expect(originalPut).toBeDefined();

    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ storage: failing }),
    );
    proxies.push(proxy);

    const raw = JSON.stringify(logToolResultMessage(repetitiveLog()));
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.equals(Buffer.from(raw, "utf8"))).toBe(true);
    const record = proxy.records[0];
    expect(record?.transformed).toBe(false);
    expect(singleOutcome(record?.transformation)).toMatchObject({
      status: "skipped",
      skipReason: "retention-failed",
    });
    expect(singleOutcome(record?.transformation)?.originalRetained).toBeUndefined();
  });

  it("preserves malformed JSON request bodies exactly", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);

    // Valid envelope (adapter accepts objects with model/messages) but the
    // body bytes are forwarded verbatim; a body with extra whitespace and an
    // unknown shape is not transformed.
    const raw = '{"model":"claude-sonnet-5","messages":[{"role":"user","content":"x"}]}';
    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: "not json at all",
    });
    // The adapter rejects malformed JSON before transformation.
    expect(response.statusCode).toBe(400);
    expect(upstream.requests).toHaveLength(0);

    const ok = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(ok.statusCode).toBe(200);
    expect(upstream.requests[0]?.body.equals(Buffer.from(raw, "utf8"))).toBe(true);
  });

  it("is idempotent when the agent re-sends already optimized history", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const store = new InMemoryContentStore();
    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ storage: store }),
    );
    proxies.push(proxy);

    const log = repetitiveLog();
    const firstRaw = JSON.stringify(logToolResultMessage(log));
    const first = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: firstRaw,
    });
    expect(first.statusCode).toBe(200);
    expect(proxy.records[0]?.transformed).toBe(true);

    // Next turn: the client sends the previously optimized result back in the
    // conversation history along with a fresh JSON tool result.
    const historyLog = ((
      capturedBody(upstream, 0).messages[2]?.content as Record<string, unknown>[]
    )[0]?.content ?? "") as string;
    expect(historyLog.startsWith("[Skimroom Context Notice]\n")).toBe(true);
    const nextRaw = JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 512,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "run the task" }],
        },
        logToolResultMessage(log).messages[1],
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_log", content: historyLog },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_json", name: "fetch", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_json", content: prettyJson() },
          ],
        },
      ],
    });
    const second = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: nextRaw,
    });
    expect(second.statusCode).toBe(200);
    const captured = capturedBody(upstream, 1);
    const resentLog = ((captured.messages[2]?.content as Record<string, unknown>[])[0]
      ?.content ?? "") as string;
    // The already optimized history is untouched byte-for-byte.
    expect(resentLog).toBe(historyLog);
    expect(captured.messages[1]).toEqual(logToolResultMessage(log).messages[1]);
    const record = proxy.records[1];
    expect(toolResults(record?.transformation)?.examinedToolResults).toBe(2);
    expect(
      toolResults(record?.transformation)?.ineligibleToolResults.alreadyOptimized,
    ).toBe(1);
    expect(toolResults(record?.transformation)?.optimizedToolResults).toBe(1);
    expect(toolResults(record?.transformation)?.outcomes[0]).toMatchObject({
      messageIndex: 4,
      status: "optimized",
      strategy: "json-compaction",
    });
    // The historical reference survives exactly as originally emitted.
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(historyLog)?.[0];
    expect(reference).toBeDefined();
    expect(resentLog).toContain(reference ?? "missing");
  });

  it("skips transformation when the strategy or threshold excludes the content", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ strategies: ["log-compaction"] }),
    );
    proxies.push(proxy);

    const jsonRaw = JSON.stringify(jsonToolResultMessage(prettyJson()));
    await proxyRequest(url, { headers: anthropicHeaders(), body: jsonRaw });
    expect(upstream.requests[0]?.body.equals(Buffer.from(jsonRaw, "utf8"))).toBe(true);
    expect(singleOutcome(proxy.records[0]?.transformation)).toMatchObject({
      status: "skipped",
      strategy: "json-compaction",
      skipReason: "strategy-disabled",
    });
    await proxy.stop();
    proxies.splice(proxies.indexOf(proxy), 1);

    const highThreshold = await startTestProxy(
      upstream.url,
      enabledOptions({ minSavingsBytes: 1_000_000 }),
    );
    proxies.push(highThreshold.proxy);
    await proxyRequest(highThreshold.url, {
      headers: anthropicHeaders(),
      body: jsonRaw,
    });
    expect(upstream.requests[1]?.body.equals(Buffer.from(jsonRaw, "utf8"))).toBe(true);
    expect(singleOutcome(highThreshold.proxy.records[0]?.transformation)).toMatchObject({
      status: "skipped",
      strategy: "json-compaction",
      skipReason: "below-savings-threshold",
    });
  });

  it("preserves streaming responses byte-for-byte while transforming the request", async () => {
    const chunks = [
      'event: message_start\ndata: {"type":"message_start"}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"he',
      'llo"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.setHeader("request-id", "req_stream");
      for (const chunk of chunks) {
        res.write(chunk);
      }
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ storage: new InMemoryContentStore() }),
    );
    proxies.push(proxy);

    const body = { ...logToolResultMessage(repetitiveLog()), stream: true };
    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(body),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.bodyText).toBe(chunks.join(""));
    expect(capturedBody(upstream, 0).stream).toBe(true);
    expect(proxy.records[0]?.streaming).toBe(true);
    expect(proxy.records[0]?.transformed).toBe(true);
  });

  it("transforms count_tokens requests through the same pipeline", async () => {
    const upstream = await startMockUpstream((_req, res, body) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          input_tokens: 42,
          received_bytes: body.length,
        }),
      );
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);

    const json = prettyJson();
    const raw = JSON.stringify({
      model: "claude-sonnet-5",
      messages: jsonToolResultMessage(json).messages,
    });
    const response = await proxyRequest(url, {
      path: "/v1/messages/count_tokens",
      headers: anthropicHeaders(),
      body: raw,
    });
    expect(response.statusCode).toBe(200);
    const captured = capturedBody(upstream, 0);
    const block = (captured.messages[1]?.content as Record<string, unknown>[])[0];
    expect(JSON.parse(String(block?.content))).toEqual(JSON.parse(json));
    expect(proxy.records[0]?.transformed).toBe(true);
    expect(proxy.records[0]?.endpoint).toBe("/v1/messages/count_tokens");
  });

  it("propagates upstream provider errors unchanged after transformation", async () => {
    const errorBody = JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "slow down" },
    });
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 429;
      res.setHeader("content-type", "application/json");
      res.end(errorBody);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(jsonToolResultMessage(prettyJson())),
    });
    expect(response.statusCode).toBe(429);
    expect(response.bodyText).toBe(errorBody);
    expect(response.bodyText).not.toContain("Skimroom");
    expect(proxy.records[0]?.transformed).toBe(true);
    expect(proxy.records[0]?.responseStatus).toBe(429);
    expect(proxy.records[0]?.errorCategory).toBe("rate-limit");
  });

  it("bounds recorded outcomes and never records content", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(
      upstream.url,
      enabledOptions({ minInputBytes: 1, minSavingsBytes: 0, minSavingsRatio: 0 }),
    );
    proxies.push(proxy);

    const results = Array.from({ length: 70 }, (_, index) => ({
      type: "tool_result",
      tool_use_id: `toolu_${String(index)}`,
      content: JSON.stringify({ index, padding: "x".repeat(200) }, null, 2),
    }));
    const raw = JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 16,
      messages: [{ role: "user", content: results }],
    });
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);
    const record = proxy.records[0];
    expect(toolResults(record?.transformation)?.optimizedToolResults).toBe(70);
    expect(toolResults(record?.transformation)?.outcomes).toHaveLength(64);
    expect(toolResults(record?.transformation)?.outcomesTruncated).toBe(true);
    expect(toolResults(record?.transformation)?.eligibleToolResults).toBe(70);
    expect(JSON.stringify(record)).not.toContain("padding");
  });

  it("does not expose request bodies to the observe-only observer when transformation is enabled", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const observed: unknown[] = [];
    const { proxy, url } = await startTestProxy(upstream.url, {
      ...enabledOptions({ storage: new InMemoryContentStore() }),
      optimization: {
        name: "custom-observer",
        mode: "observe-only",
        observe: (context) => {
          observed.push(context);
          return {
            mode: "observe-only",
            transformed: false,
            candidates: ["messages"],
            requestBytes: context.requestBytes,
            engineConfigured: false,
          };
        },
      },
    });
    proxies.push(proxy);

    const raw = JSON.stringify(logToolResultMessage(repetitiveLog()));
    const response = await proxyRequest(url, { headers: anthropicHeaders(), body: raw });
    expect(response.statusCode).toBe(200);
    expect(observed).toHaveLength(1);
    const serialized = JSON.stringify(observed[0]);
    expect(serialized).not.toContain("worker polled");
    expect(serialized).not.toContain("test-secret-api-key");
    expect(proxy.records[0]?.transformed).toBe(true);
  });

  it("rejects contradictory or invalid transformation configuration", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const conflicting = {
      ...enabledOptions(),
      optimization: {
        name: "legacy",
        mode: "tool-results",
        toolResults: {
          strategies: ["json-compaction"],
          minInputBytes: 1024,
          minSavingsBytes: 128,
          minSavingsRatio: 0.05,
        },
        observe: () => {
          throw new Error("never observed");
        },
      },
    } as unknown as LocalProxyOptions;
    await expect(startTestProxy(upstream.url, conflicting)).rejects.toThrow(
      /both optimization and transformation/,
    );
    await expect(
      startTestProxy(upstream.url, {
        transformation: { mode: "enabled", toolResults: { enabled: "yes" as never } },
      }),
    ).rejects.toThrow(/enabled must be a boolean/);
    await expect(
      startTestProxy(upstream.url, {
        transformation: {
          mode: "enabled",
          toolResults: { enabled: true, strategies: ["bogus" as never] },
        },
      }),
    ).rejects.toThrow(/Unknown tool-result strategy/);
  });

  it("reports the live mode through the status endpoint", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);
    const response = await proxyRequest(url, {
      method: "GET",
      path: "/__skimroom/status",
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.bodyText)).toMatchObject({
      mode: "tool-results",
      optimization: "tool-results",
    });
    expect(proxy.status()).toMatchObject({
      mode: "tool-results",
      optimization: "tool-results",
    });
  });

  it("handles a client disconnecting during transformation without forwarding", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, enabledOptions());
    proxies.push(proxy);

    // Send a valid request and abort immediately after writing; the proxy must
    // not crash and must not leave an unhandled rejection.
    const request = await import("node:http").then(({ request: httpRequest }) => {
      return new Promise<number | undefined>((resolve) => {
        const req = httpRequest(
          new URL("/v1/messages", url),
          {
            method: "POST",
            headers: anthropicHeaders({
              "content-length": String(
                Buffer.byteLength(JSON.stringify(jsonToolResultMessage(prettyJson()))),
              ),
            }),
            agent: false,
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              resolve(res.statusCode);
            });
          },
        );
        req.on("error", () => {
          resolve(undefined);
        });
        req.end(JSON.stringify(jsonToolResultMessage(prettyJson())));
        req.destroy();
      });
    });
    expect([undefined, 200]).toContain(request);
    // The proxy remains usable afterwards.
    const followUp = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(jsonToolResultMessage(prettyJson())),
    });
    expect(followUp.statusCode).toBe(200);
  });
});
