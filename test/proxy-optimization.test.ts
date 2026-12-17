import { request as httpRequest } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import {
  createObserveOnlyOptimizationMiddleware,
  type ProxyOptimizationContext,
  type ProxyOptimizationMiddleware,
  type ProxyOptimizationObservation,
} from "../src/proxy/optimization.js";
import type { LocalProxy } from "../src/proxy/local-proxy.js";
import { createSkimroom } from "../src/skimroom.js";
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

describe("LocalProxy: observe-only optimization integration", () => {
  it("reports content-free candidate areas and forwards the original bytes unchanged", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("request-id", "up_opt");
      res.end('{\n  "id": "msg_1",\n  "raw": "  spacing preserved  "\n}');
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    // Whitespace, duplicate spacing, escapes, and field order must survive.
    const rawBody =
      '{\n  "model": "claude-sonnet-5",\n  "messages": [ {"role": "user", "content": "a\\\\u0041 b"} ],\n  "system": [{"type": "text", "text": "keep system intact"}],\n  "tools": [{"name": "t", "input_schema": {"type": "object"}}],\n  "max_tokens": 32\n}';
    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: rawBody,
    });
    expect(response.statusCode).toBe(200);
    expect(response.bodyText).toBe(
      '{\n  "id": "msg_1",\n  "raw": "  spacing preserved  "\n}',
    );
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]?.body.equals(Buffer.from(rawBody, "utf8"))).toBe(true);

    const record = proxy.records[0];
    expect(record).toMatchObject({
      optimizationMode: "observe-only",
      transformed: false,
      optimizationCandidates: ["system", "messages", "tools"],
      requestBytes: Buffer.byteLength(rawBody),
    });
  });

  it("omits candidate areas that are absent from the request metadata", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url);
    proxies.push(proxy);

    await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify({
        model: "claude-sonnet-5",
        messages: [{ role: "user", content: "text only" }],
      }),
    });
    expect(proxy.records[0]?.optimizationCandidates).toEqual(["messages"]);

    await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify({
        model: "claude-sonnet-5",
        messages: [],
      }),
    });
    expect(proxy.records[1]?.optimizationCandidates).toEqual([]);

    await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify({ ...VALID_MESSAGES_BODY, stream: true }),
    });
    expect(proxy.records[2]?.optimizationCandidates).toEqual([
      "system",
      "messages",
      "tools",
    ]);
  });

  it("passes only content-free metadata to custom middleware", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const contexts: ProxyOptimizationContext[] = [];
    const observations: ProxyOptimizationObservation[] = [];
    const middleware: ProxyOptimizationMiddleware = {
      name: "recording-observer",
      mode: "observe-only",
      observe(context) {
        contexts.push(context);
        const observation: ProxyOptimizationObservation = {
          mode: "observe-only",
          transformed: false,
          candidates: ["custom-candidate"],
          requestBytes: context.requestBytes,
          engineConfigured: false,
        };
        observations.push(observation);
        return observation;
      },
    };
    const { proxy, url } = await startTestProxy(upstream.url, {
      optimization: middleware,
    });
    proxies.push(proxy);

    const secretPrompt = "do not expose this prompt to observers";
    const body = JSON.stringify({
      ...VALID_MESSAGES_BODY,
      messages: [{ role: "user", content: secretPrompt }],
    });
    const response = await proxyRequest(url, {
      headers: anthropicHeaders({ "x-api-key": "observer-must-not-see" }),
      body,
    });
    expect(response.statusCode).toBe(200);
    expect(contexts).toHaveLength(1);
    const context = contexts[0];
    expect(context).toEqual({
      requestId: response.headers["x-skimroom-request-id"],
      provider: "anthropic",
      routeId: "messages",
      method: "POST",
      requestBytes: Buffer.byteLength(body),
      metadata: {
        model: "claude-sonnet-5",
        streaming: false,
        messageCount: 1,
        hasSystem: true,
        toolCount: 1,
      },
    });
    expect(Object.keys(context ?? {})).not.toContain("body");
    expect(Object.keys(context ?? {})).not.toContain("headers");
    const serialized = JSON.stringify({ contexts, observations });
    expect(serialized).not.toContain(secretPrompt);
    expect(serialized).not.toContain("observer-must-not-see");
    expect(proxy.records[0]?.optimizationCandidates).toEqual(["custom-candidate"]);
    expect(proxy.records[0]?.transformed).toBe(false);
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(body);
  });

  it("never invokes an attached Skimroom engine and tolerates failing observers", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const engine = createSkimroom();
    let optimizeCalls = 0;
    const originalOptimize = engine.optimize.bind(engine);
    engine.optimize = (...args) => {
      optimizeCalls += 1;
      return originalOptimize(...args);
    };
    const builtIn = createObserveOnlyOptimizationMiddleware({ skimroom: engine });
    let engineConfigured = false;
    const observed: ProxyOptimizationMiddleware = {
      name: builtIn.name,
      mode: builtIn.mode,
      ...(builtIn.engine === undefined ? {} : { engine: builtIn.engine }),
      observe(context) {
        const observation = builtIn.observe(context) as ProxyOptimizationObservation;
        engineConfigured = observation.engineConfigured;
        return observation;
      },
    };
    const { proxy, url } = await startTestProxy(upstream.url, {
      optimization: observed,
    });
    proxies.push(proxy);

    const body = JSON.stringify(VALID_MESSAGES_BODY);
    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body,
    });
    expect(response.statusCode).toBe(200);
    expect(engineConfigured).toBe(true);
    expect(optimizeCalls).toBe(0);
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(body);

    const failing = await startTestProxy(upstream.url, {
      optimization: {
        name: "failing",
        mode: "observe-only",
        observe() {
          throw new Error("observer exploded");
        },
      },
    });
    proxies.push(failing.proxy);
    const stillWorks = await proxyRequest(failing.url, {
      headers: anthropicHeaders(),
      body,
    });
    expect(stillWorks.statusCode).toBe(200);
    expect(failing.proxy.records[0]).toMatchObject({
      requestStatus: "completed",
      transformed: false,
      optimizationCandidates: [],
    });
    expect(upstream.requests.at(-1)?.body).toEqual(Buffer.from(body, "utf8"));
  });

  it("ignores malformed observation results and caps candidate strings", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      optimization: {
        name: "malformed",
        mode: "observe-only",
        observe() {
          return {
            mode: "observe-only",
            transformed: true,
            candidates: [
              1,
              "ok",
              null,
              "x".repeat(500),
              ...Array.from({ length: 30 }, () => "many"),
            ],
          } as unknown as ProxyOptimizationObservation;
        },
      },
    });
    proxies.push(proxy);

    const response = await proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(200);
    const record = proxy.records[0];
    expect(record?.transformed).toBe(false);
    expect(record?.optimizationCandidates.length).toBeLessThanOrEqual(16);
    expect(
      record?.optimizationCandidates.every(
        (entry) => typeof entry === "string" && entry.length <= 64,
      ),
    ).toBe(true);
  });

  it("cancels a pending async observer when the client disconnects", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    let release: ((value: ProxyOptimizationObservation) => void) | undefined;
    let markObserved: (() => void) | undefined;
    const observed = new Promise<void>((resolve) => {
      markObserved = resolve;
    });
    const { proxy, url } = await startTestProxy(upstream.url, {
      optimization: {
        name: "pending",
        mode: "observe-only",
        observe() {
          markObserved?.();
          return new Promise<ProxyOptimizationObservation>((resolve) => {
            release = resolve;
          });
        },
      },
    });
    proxies.push(proxy);

    const body = JSON.stringify(VALID_MESSAGES_BODY);
    const req = httpRequest(new URL("/v1/messages", url), {
      method: "POST",
      headers: {
        ...anthropicHeaders(),
        "content-length": String(Buffer.byteLength(body)),
      },
      agent: false,
    });
    req.on("error", () => undefined);
    req.end(body);
    await observed;
    req.destroy();

    while (proxy.records.length === 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    expect(proxy.records[0]).toMatchObject({
      requestStatus: "aborted",
      errorCategory: "client-disconnected",
      transformed: false,
      optimizationCandidates: [],
    });

    release?.({
      mode: "observe-only",
      transformed: false,
      candidates: ["late"],
      requestBytes: Buffer.byteLength(body),
      engineConfigured: false,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(upstream.requests).toHaveLength(0);
    expect(proxy.records[0]?.optimizationCandidates).toEqual([]);
  });

  it("does not forward a late observer result after forced shutdown", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    let release: ((value: ProxyOptimizationObservation) => void) | undefined;
    let markObserved: (() => void) | undefined;
    const observed = new Promise<void>((resolve) => {
      markObserved = resolve;
    });
    const { proxy, url } = await startTestProxy(upstream.url, {
      shutdownGraceMs: 40,
      optimization: {
        name: "pending",
        mode: "observe-only",
        observe() {
          markObserved?.();
          return new Promise<ProxyOptimizationObservation>((resolve) => {
            release = resolve;
          });
        },
      },
    });
    proxies.push(proxy);

    const body = JSON.stringify(VALID_MESSAGES_BODY);
    const req = httpRequest(new URL("/v1/messages", url), {
      method: "POST",
      headers: {
        ...anthropicHeaders(),
        "content-length": String(Buffer.byteLength(body)),
      },
      agent: false,
    });
    req.on("error", () => undefined);
    req.end(body);
    await observed;

    await proxy.stop();
    expect(proxy.address).toBeUndefined();
    expect(proxy.records[0]).toMatchObject({
      requestStatus: "aborted",
      errorCategory: "client-disconnected",
    });

    release?.({
      mode: "observe-only",
      transformed: false,
      candidates: ["late"],
      requestBytes: Buffer.byteLength(body),
      engineConfigured: false,
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(upstream.requests).toHaveLength(0);

    const restarted = await proxy.start();
    expect(restarted.port).toBeGreaterThan(0);
    await proxy.stop();
  });
});
