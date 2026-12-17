import { request as httpRequest } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { LocalProxy } from "../src/proxy/local-proxy.js";
import { ProxyConfigurationError, ProxyStartupError } from "../src/proxy/errors.js";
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

describe("LocalProxy: configuration validation", () => {
  it.each(["0.0.0.0", "192.168.1.5", "example.com", "", "127.0.0.1:80", "[127.0.0.1]"])(
    "rejects non-loopback host %j",
    (host) => {
      expect(() => new LocalProxy({ host })).toThrow(ProxyConfigurationError);
      try {
        new LocalProxy({ host });
      } catch (error) {
        expect(error).toMatchObject({ code: "invalid-host" });
      }
    },
  );

  it.each([-1, 65_536, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid port %s",
    (port) => {
      expect(() => new LocalProxy({ port })).toThrow(ProxyConfigurationError);
      try {
        new LocalProxy({ port });
      } catch (error) {
        expect(error).toMatchObject({ code: "invalid-port" });
      }
    },
  );

  it.each([
    "not a url",
    "ftp://127.0.0.1:1234",
    "http://user:pass@127.0.0.1:1234",
    "http://127.0.0.1:1234/path",
    "http://127.0.0.1:1234?x=1",
    "http://127.0.0.1:1234#fragment",
  ])("rejects invalid upstream URL %j", (upstreamBaseUrl) => {
    expect(() => new LocalProxy({ upstreamBaseUrl })).toThrow(ProxyConfigurationError);
    try {
      new LocalProxy({ upstreamBaseUrl });
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid-upstream-url" });
    }
  });

  it("accepts loopback hosts and loopback upstream URLs", () => {
    expect(() => new LocalProxy({ host: "127.0.0.1" })).not.toThrow();
    expect(() => new LocalProxy({ host: "127.0.0.2" })).not.toThrow();
    expect(() => new LocalProxy({ host: "localhost" })).not.toThrow();
    expect(() => new LocalProxy({ host: "::1" })).not.toThrow();
    expect(() => new LocalProxy({ host: "[::1]" })).not.toThrow();
    expect(
      () => new LocalProxy({ upstreamBaseUrl: "https://api.anthropic.com" }),
    ).not.toThrow();
    expect(() => new LocalProxy({ port: 0 })).not.toThrow();
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid request size limit %s",
    (maxRequestBytes) => {
      expect(() => new LocalProxy({ maxRequestBytes })).toThrow(ProxyConfigurationError);
      try {
        new LocalProxy({ maxRequestBytes });
      } catch (error) {
        expect(error).toMatchObject({ code: "invalid-request-limit" });
      }
    },
  );

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])(
    "rejects invalid timeouts %s",
    (timeout) => {
      expect(() => new LocalProxy({ requestTimeoutMs: timeout })).toThrow(
        ProxyConfigurationError,
      );
      expect(() => new LocalProxy({ upstreamTimeoutMs: timeout })).toThrow(
        ProxyConfigurationError,
      );
      expect(() => new LocalProxy({ shutdownGraceMs: -1 })).toThrow(
        ProxyConfigurationError,
      );
    },
  );

  it("rejects invalid observability and optimization options", () => {
    expect(() => new LocalProxy({ observability: { maxRecords: 0 } })).toThrow(
      ProxyConfigurationError,
    );
    expect(
      () =>
        new LocalProxy({
          observability: { enabled: "yes" as unknown as boolean },
        }),
    ).toThrow(ProxyConfigurationError);
    expect(
      () =>
        new LocalProxy({
          observability: { onRecord: "nope" as unknown as () => void },
        }),
    ).toThrow(ProxyConfigurationError);
    expect(
      () =>
        new LocalProxy({
          optimization: {
            name: "rewrite",
            mode: "rewrite" as unknown as "observe-only",
            observe: () => ({
              mode: "observe-only",
              transformed: false,
              candidates: [],
              requestBytes: 0,
              engineConfigured: false,
            }),
          },
        }),
    ).toThrow(ProxyConfigurationError);
  });
});

describe("LocalProxy: lifecycle", () => {
  it("starts on loopback with an ephemeral port and reports actual runtime status", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const proxy = new LocalProxy({ port: 0, upstreamBaseUrl: upstream.url });
    proxies.push(proxy);

    expect(proxy.status()).toBeUndefined();
    const address = await proxy.start();
    expect(address.host).toBe("127.0.0.1");
    expect(address.port).toBeGreaterThan(0);
    expect(address.url).toBe(`http://127.0.0.1:${String(address.port)}`);
    expect(proxy.address).toEqual(address);
    expect(proxy.provider.id).toBe("anthropic");
    expect(proxy.mode).toBe("observe-only");

    const status = proxy.status();
    expect(status).toMatchObject({
      name: "skimroom",
      status: "running",
      provider: "anthropic",
      providerName: "Anthropic",
      address: address.url,
      mode: "observe-only",
      optimization: "none",
    });

    const response = await proxyRequest(address.url, {
      method: "GET",
      path: "/__skimroom/status",
      headers: {},
    });
    expect(response.statusCode).toBe(200);
    const payload: unknown = JSON.parse(response.bodyText);
    expect(payload).toMatchObject({
      name: "skimroom",
      status: "running",
      provider: "anthropic",
      providerName: "Anthropic",
      address: address.url,
      mode: "observe-only",
      optimization: "none",
    });
    const uptimeMs =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>)["uptimeMs"]
        : undefined;
    expect(typeof uptimeMs).toBe("number");
    // The internal status endpoint is diagnostic and is never recorded.
    expect(proxy.records).toHaveLength(0);
  });

  it("releases the listening port and resources on stop and can restart", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const proxy = new LocalProxy({ port: 0, upstreamBaseUrl: upstream.url });
    proxies.push(proxy);
    const address = await proxy.start();

    await proxy.stop();
    expect(proxy.address).toBeUndefined();
    expect(proxy.status()).toBeUndefined();
    await expect(
      proxyRequest(address.url, { path: "/__skimroom/status" }),
    ).rejects.toThrow();

    const restarted = await proxy.start();
    expect(restarted.port).toBeGreaterThan(0);
    const response = await proxyRequest(restarted.url, {
      method: "GET",
      path: "/__skimroom/status",
      headers: {},
    });
    expect(response.statusCode).toBe(200);
    await proxy.stop();
    await proxy.stop();
  });

  it("rejects a second start while running", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { proxy } = await startTestProxy(upstream.url);
    proxies.push(proxy);
    await expect(proxy.start()).rejects.toMatchObject({
      name: "ProxyStartupError",
      code: "already-started",
    });
  });

  it("serializes concurrent start calls and leaves a single listener", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const proxy = new LocalProxy({ port: 0, upstreamBaseUrl: upstream.url });
    proxies.push(proxy);

    const outcomes = await Promise.all([
      proxy.start().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      proxy.start().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ]);
    const successes = outcomes.filter((outcome) => outcome.ok);
    const failures = outcomes.filter((outcome) => !outcome.ok);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ error: { code: "already-started" } });
    const address = proxy.address;
    expect(address).toBeDefined();
    expect(address).toEqual(successes[0]?.value);

    await Promise.all([proxy.stop(), proxy.stop()]);
    expect(proxy.address).toBeUndefined();
    await expect(
      proxyRequest(address?.url ?? "", { path: "/__skimroom/status" }),
    ).rejects.toThrow();
    const restarted = await proxy.start();
    expect(restarted.port).toBeGreaterThan(0);
    await proxy.stop();
  });

  it("waits for a pending start before completing stop", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const proxy = new LocalProxy({ port: 0, upstreamBaseUrl: upstream.url });
    proxies.push(proxy);

    const starting = proxy.start();
    const stopping = proxy.stop();
    const address = await starting;
    await stopping;
    expect(proxy.address).toBeUndefined();
    await expect(
      proxyRequest(address.url, { path: "/__skimroom/status" }),
    ).rejects.toThrow();
  });

  it("handles a stop-start-stop sequence without leaving a listener running", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const proxy = new LocalProxy({ port: 0, upstreamBaseUrl: upstream.url });
    proxies.push(proxy);

    const firstStop = proxy.stop();
    const restarting = proxy.start();
    const secondStop = proxy.stop();
    const address = await restarting;
    await Promise.all([firstStop, secondStop]);
    expect(proxy.address).toBeUndefined();
    await expect(
      proxyRequest(address.url, { path: "/__skimroom/status" }),
    ).rejects.toThrow();
  });

  it("reports an occupied port as an address-in-use startup error", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const first = await startTestProxy(upstream.url);
    proxies.push(first.proxy);

    const second = new LocalProxy({
      port: first.address.port,
      upstreamBaseUrl: upstream.url,
    });
    proxies.push(second);
    await expect(second.start()).rejects.toBeInstanceOf(ProxyStartupError);
    await expect(second.start()).rejects.toMatchObject({ code: "address-in-use" });
    expect(second.address).toBeUndefined();

    const response = await proxyRequest(first.url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(response.statusCode).toBe(200);
  });

  it("drains an in-flight request during graceful shutdown", async () => {
    let releaseResponse: (() => void) | undefined;
    const upstream = await startMockUpstream(async (_req, res) => {
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ finished: true }));
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      shutdownGraceMs: 2000,
    });
    proxies.push(proxy);

    const pending = proxyRequest(url, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    while (upstream.requests.length === 0) {
      await wait(5);
    }

    let stopped = false;
    const stopping = proxy.stop().then(() => {
      stopped = true;
    });
    await wait(40);
    expect(stopped).toBe(false);

    releaseResponse?.();
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.bodyText).toBe('{"finished":true}');
    await stopping;
    expect(stopped).toBe(true);
    expect(proxy.address).toBeUndefined();
  });

  it("forces shutdown after the grace period and destroys active streams", async () => {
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
      res.write("data: first\n\n");
      interval = setInterval(() => {
        if (!res.destroyed) {
          res.write("data: tick\n\n");
        }
      }, 25);
    });
    upstreams.push(upstream);
    const { proxy, url } = await startTestProxy(upstream.url, {
      shutdownGraceMs: 60,
    });
    proxies.push(proxy);

    let clientClosed = false;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        new URL("/v1/messages", url),
        {
          method: "POST",
          headers: {
            ...anthropicHeaders({ "content-type": "application/json" }),
            "content-length": String(
              Buffer.byteLength(JSON.stringify({ ...VALID_MESSAGES_BODY, stream: true })),
            ),
          },
          agent: false,
        },
        (res) => {
          res.on("data", () => {
            resolve();
          });
          res.on("aborted", () => {
            clientClosed = true;
          });
          res.on("close", () => {
            clientClosed = true;
          });
          res.on("error", () => {
            clientClosed = true;
          });
        },
      );
      req.on("error", () => {
        clientClosed = true;
      });
      req.end(JSON.stringify({ ...VALID_MESSAGES_BODY, stream: true }));
      setTimeout(() => {
        reject(new Error("timed out waiting for first streamed chunk"));
      }, 2000);
    });
    const stopPromise = proxy.stop();
    await stopPromise;
    await wait(100);
    expect(proxy.address).toBeUndefined();
    expect(clientClosed).toBe(true);
    expect(upstreamClosed).toBe(true);
    if (interval !== undefined) {
      clearInterval(interval);
    }
  }, 10_000);
});
