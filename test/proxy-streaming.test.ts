import { request as httpRequest, type IncomingMessage } from "node:http";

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

const streamBody = JSON.stringify({ ...VALID_MESSAGES_BODY, stream: true });

function openStream(
  baseUrl: string,
  options: {
    onResponse?: (res: IncomingMessage) => void;
    body?: string;
  } = {},
): Promise<{
  readonly req: ReturnType<typeof httpRequest>;
  readonly chunks: Buffer[];
  readonly ended: Promise<void>;
  readonly aborted: Promise<void>;
  received(): Buffer;
}> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let resolveEnd: () => void = () => undefined;
    let resolveAborted: () => void = () => undefined;
    const ended = new Promise<void>((done) => {
      resolveEnd = done;
    });
    const aborted = new Promise<void>((done) => {
      resolveAborted = done;
    });
    const body = options.body ?? streamBody;
    const req = httpRequest(
      new URL("/v1/messages", baseUrl),
      {
        method: "POST",
        headers: {
          ...anthropicHeaders(),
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
    resolve({
      req,
      chunks,
      ended,
      aborted,
      received: () => Buffer.concat(chunks),
    });
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await wait(5);
  }
  if (!predicate()) {
    throw new Error("timed out waiting for condition");
  }
}

async function waitForRecord(
  proxy: LocalProxy,
  predicate: (record: LocalProxy["records"][number]) => boolean,
  timeoutMs = 2000,
): Promise<LocalProxy["records"][number]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = proxy.records.find(predicate);
    if (found !== undefined) {
      return found;
    }
    await wait(5);
  }
  throw new Error("timed out waiting for proxy record");
}

describe("LocalProxy: streaming", () => {
  it("forwards SSE bytes exactly across fragmented network chunks", async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-5"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello 🌍"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const full = Buffer.from(events.join(""), "utf8");
    // Deliberately split at arbitrary byte offsets, including inside JSON,
    // inside a multibyte character, and across `\n\n` event boundaries.
    const fragments: Buffer[] = [];
    let offset = 0;
    for (const size of [1, 2, 5, 13, 1, 64, 3, 7, 128, 2, 17]) {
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
      res.setHeader("request-id", "msg_stream_1");
      for (const fragment of fragments) {
        res.write(fragment);
        await wait(1);
      }
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const stream = await openStream(url);
    await stream.ended;

    expect(stream.received().equals(full)).toBe(true);
    expect(stream.received().toString("utf8")).toBe(full.toString("utf8"));
    const record = await waitForRecord(proxy, () => true);
    expect(record).toMatchObject({
      streaming: true,
      requestStatus: "completed",
      responseStatus: 200,
      responseBytes: full.length,
      requestBytes: Buffer.byteLength(streamBody),
      endpoint: "/v1/messages",
      supportedEndpoint: true,
      transformed: false,
    });
    expect(record.errorCategory).toBeUndefined();
    expect(record.timeToFirstByteMs).toBeGreaterThanOrEqual(0);
    expect(record.durationMs).toBeGreaterThanOrEqual(record.timeToFirstByteMs ?? 0);
  });

  it("delivers the first SSE chunk before the upstream response completes", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstream = await startMockUpstream(async (_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write('event: ping\ndata: {"type":"ping"}\n\n');
      await gate;
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const stream = await openStream(url);
    const deadline = Date.now() + 2000;
    while (stream.chunks.length === 0 && Date.now() < deadline) {
      await wait(5);
    }
    // The upstream is still blocked on `gate`: receiving data proves the proxy
    // forwards incrementally instead of buffering the full response.
    expect(stream.received().toString("utf8")).toContain('"type":"ping"');
    expect(proxy.records).toHaveLength(0);
    release();
    await stream.ended;
    expect(stream.received().toString("utf8")).toBe(
      'event: ping\ndata: {"type":"ping"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
    const record = await waitForRecord(proxy, () => true);
    expect(record.requestStatus).toBe("completed");
  });

  it("preserves empty chunks, SSE comments, pings, and unusual whitespace", async () => {
    const payload = [
      ": keep-alive comment\n\n",
      "event: ping\n",
      'data:   {"type": "ping"}  \n\n',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"a\\n\\nb"}}\r\n\r\n',
      "data: [DONE]\n\n",
    ].join("");
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write(Buffer.alloc(0));
      res.write("");
      for (let index = 0; index < payload.length; index += 1) {
        res.write(payload[index]);
      }
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const stream = await openStream(url);
    await stream.ended;
    expect(stream.received().toString("utf8")).toBe(payload);
    const record = await waitForRecord(proxy, () => true);
    expect(record.responseBytes).toBe(Buffer.byteLength(payload, "utf8"));
    expect(record.requestStatus).toBe("completed");
  });

  it("propagates client cancellation to the upstream while waiting for a response", async () => {
    let upstreamClosed = false;
    let receivedAt = (): void => undefined;
    const upstreamReceived = new Promise<void>((resolve) => {
      receivedAt = resolve;
    });
    const upstream = await startMockUpstream((req, res) => {
      receivedAt();
      res.on("close", () => {
        upstreamClosed = true;
      });
      req.on("close", () => {
        if (!req.complete) {
          upstreamClosed = true;
        }
      });
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const req = httpRequest(
      new URL("/v1/messages", url),
      {
        method: "POST",
        headers: {
          ...anthropicHeaders(),
          "content-length": String(Buffer.byteLength(streamBody)),
        },
        agent: false,
      },
      () => undefined,
    );
    req.on("error", () => undefined);
    req.end(streamBody);
    await upstreamReceived;
    req.destroy();
    const record = await waitForRecord(
      proxy,
      (candidate) => candidate.requestStatus === "aborted",
    );
    expect(record.errorCategory).toBe("client-disconnected");
    await waitUntil(() => upstreamClosed);
    expect(upstreamClosed).toBe(true);
  });

  it("propagates client cancellation to the upstream mid-stream and stays usable", async () => {
    let upstreamClosed = false;
    let interval: NodeJS.Timeout | undefined;
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.on("close", () => {
        upstreamClosed = true;
        if (interval !== undefined) {
          clearInterval(interval);
        }
      });
      res.write('event: content_block_delta\ndata: {"n":0}\n\n');
      let n = 1;
      interval = setInterval(() => {
        if (!res.destroyed) {
          res.write(`event: content_block_delta\ndata: {"n":${String(n)}}\n\n`);
          n += 1;
        }
      }, 15);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    let firstData = (): void => undefined;
    const gotFirst = new Promise<void>((resolve) => {
      firstData = resolve;
    });
    const stream = await openStream(url, {
      onResponse(res) {
        res.once("data", () => {
          firstData();
        });
      },
    });
    await gotFirst;
    stream.req.destroy();
    const record = await waitForRecord(
      proxy,
      (candidate) => candidate.requestStatus === "aborted",
    );
    expect(record.errorCategory).toBe("client-disconnected");
    expect(record.streaming).toBe(true);
    await waitUntil(() => upstreamClosed);
    expect(upstreamClosed).toBe(true);
    if (interval !== undefined) {
      clearInterval(interval);
    }

    // The proxy must remain healthy for subsequent requests.
    const upstream2 = await startMockUpstream();
    upstreams.push(upstream2);
    const healthy = await startTestProxy(upstream2.url);
    proxies.push(healthy.proxy);
    const response = await proxyRequest(healthy.url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(200);
  });

  it("reports an upstream stream that aborts mid-response", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n');
      setTimeout(() => {
        res.destroy();
      }, 20);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    const stream = await openStream(url);
    await Promise.race([stream.aborted, stream.ended]);
    const record = await waitForRecord(
      proxy,
      (candidate) => candidate.requestStatus === "failed",
    );
    expect(record.errorCategory).toBe("response-aborted");
    expect(record.streaming).toBe(true);
    expect(record.responseStatus).toBe(200);
    expect(record.responseBytes).toBeGreaterThan(0);
  });

  it("applies the upstream inactivity timeout during a stalled stream", async () => {
    let upstreamClosed = false;
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      res.on("close", () => {
        upstreamClosed = true;
      });
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      upstreamTimeoutMs: 80,
    });
    proxies.push(proxy);

    const stream = await openStream(url);
    await Promise.race([stream.aborted, stream.ended]);
    const record = await waitForRecord(
      proxy,
      (candidate) => candidate.requestStatus === "failed",
    );
    expect(record.errorCategory).toBe("upstream-timeout");
    await waitUntil(() => upstreamClosed);
    expect(upstreamClosed).toBe(true);
  });

  it("applies backpressure while a client is paused and delivers all bytes on resume", async () => {
    const totalChunks = 160;
    const chunkSize = 64 * 1024;
    const chunk = Buffer.alloc(chunkSize, 0x61);
    const totalBytes = totalChunks * chunkSize;
    let upstreamFinished = false;
    const upstream = await startMockUpstream(async (_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream");
      for (let index = 0; index < totalChunks; index += 1) {
        if (res.destroyed) {
          return;
        }
        if (!res.write(chunk)) {
          await new Promise<void>((resolve) => {
            const onDrain = (): void => {
              res.off("close", onClose);
              resolve();
            };
            const onClose = (): void => {
              res.off("drain", onDrain);
              resolve();
            };
            res.once("drain", onDrain);
            res.once("close", onClose);
          });
        }
      }
      upstreamFinished = true;
      res.end();
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    let receivedBytes = 0;
    let receivedChunks = 0;
    let digest = 0;
    let finishedWhilePaused = true;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        new URL("/v1/messages", url),
        {
          method: "POST",
          headers: {
            ...anthropicHeaders(),
            "content-length": String(Buffer.byteLength(streamBody)),
          },
          agent: false,
        },
        (res) => {
          res.pause();
          res.on("data", (data: Buffer) => {
            receivedChunks += 1;
            receivedBytes += data.length;
            for (let index = 0; index < data.length; index += 1) {
              digest = (digest + (data[index] ?? 0)) % 1_000_000_007;
            }
          });
          res.on("end", () => {
            resolve();
          });
          res.on("error", reject);
          setTimeout(() => {
            // While paused, the proxy must stop draining the upstream rather
            // than buffering the entire response in memory.
            finishedWhilePaused = upstreamFinished;
            res.resume();
          }, 150);
        },
      );
      req.on("error", reject);
      req.end(streamBody);
    });

    expect(finishedWhilePaused).toBe(false);
    expect(upstreamFinished).toBe(true);
    expect(receivedBytes).toBe(totalBytes);
    expect(receivedChunks).toBeGreaterThan(1);
    expect(digest % 1_000_000_007).toBe((0x61 * totalBytes) % 1_000_000_007);
    const record = await waitForRecord(proxy, () => true);
    expect(record.responseBytes).toBe(totalBytes);
    expect(record.requestStatus).toBe("completed");
  }, 15_000);
});
