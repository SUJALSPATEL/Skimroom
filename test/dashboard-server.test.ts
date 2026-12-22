import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resetDashboardApiCacheForTests } from "../src/dashboard/api.js";
import { DashboardConfigurationError, DashboardServer } from "../src/dashboard/server.js";

const directories: string[] = [];
const servers: DashboardServer[] = [];

function makeStaticDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skimroom-dashboard-static-"));
  directories.push(dir);
  writeFileSync(join(dir, "index.html"), "<html>ok</html>", "utf8");
  writeFileSync(join(dir, "app.js"), "console.log('ok');", "utf8");
  return dir;
}

afterEach(async () => {
  resetDashboardApiCacheForTests();
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface SimpleResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function get(
  url: string,
  options: { readonly method?: string; readonly headers?: Record<string, string> } = {},
): Promise<SimpleResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL(url);
    const req = httpRequest(
      target,
      { method: options.method ?? "GET", headers: options.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectPromise);
    req.end();
  });
}

/**
 * Like `get`, but sends `rawPath` as the literal HTTP request-line path
 * rather than passing it through `new URL(...)`, whose WHATWG parser
 * normalizes `..` segments client-side before a request is ever sent. A
 * real path-traversal attempt arrives at the server with the literal
 * unnormalized path, so the server's own containment check must be what
 * stops it -- this must not rely on the test's own HTTP client doing that
 * normalization for it.
 */
function getRawPath(baseUrl: string, rawPath: string): Promise<SimpleResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL(baseUrl);
    const req = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: rawPath,
        method: "GET",
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectPromise);
    req.end();
  });
}

describe("DashboardServer: configuration", () => {
  it("rejects a non-loopback host", () => {
    expect(
      () => new DashboardServer({ host: "0.0.0.0", staticDirectory: makeStaticDir() }),
    ).toThrow(DashboardConfigurationError);
  });

  it("accepts loopback hosts", () => {
    expect(
      () => new DashboardServer({ host: "127.0.0.1", staticDirectory: makeStaticDir() }),
    ).not.toThrow();
  });
});

describe("DashboardServer: security", () => {
  it("binds to an ephemeral loopback port and serves health", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    expect(address.host).toBe("127.0.0.1");
    const res = await get(`${address.url}/api/v1/health`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { status: string };
    expect(body.status).toBe("ok");
  });

  it("rejects a request with a spoofed Host header (DNS rebinding protection)", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/health`, {
      headers: { host: "evil.example.com" },
    });
    expect(res.status).toBe(421);
  });

  it("never sends CORS headers", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/health`);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rejects non-GET methods with 405 and an Allow header", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/health`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET");
  });

  it("blocks path traversal out of the static asset directory", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    // Sent as a literal, unnormalized request-line path: `get()`'s use of
    // `new URL(...)` would collapse "../" client-side before the request
    // ever reaches the server, which would make this assertion vacuous.
    const res = await getRawPath(address.url, "/../../package.json");
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("skimroom");
  });

  it("returns 404 for an unknown API route rather than leaking a stack trace", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/does-not-exist`);
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("at ");
  });
});

describe("DashboardServer: static assets", () => {
  it("serves index.html at the root", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(address.url);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("ok");
  });

  it("serves a nested static asset with the correct content type", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("javascript");
  });
});

describe("DashboardServer: API responses", () => {
  it("validates the range query parameter", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/overview?range=nonsense`);
    expect(res.status).toBe(400);
  });

  it("validates activity pagination bounds", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const tooLarge = await get(`${address.url}/api/v1/activity?limit=99999`);
    expect(tooLarge.status).toBe(400);
    const negative = await get(`${address.url}/api/v1/activity?offset=-1`);
    expect(negative.status).toBe(400);
  });

  it("reports integrations without executing any shell command (static detection only)", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/integrations`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      integrations: { connectivityVerified: boolean }[];
    };
    expect(body.integrations.every((i) => !i.connectivityVerified)).toBe(true);
  });

  it("reports storage as not configured when no directory is set", async () => {
    const server = new DashboardServer({ port: 0, staticDirectory: makeStaticDir() });
    servers.push(server);
    const address = await server.start();
    const res = await get(`${address.url}/api/v1/storage`);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { storage: { configured: boolean } };
    expect(body.storage.configured).toBe(false);
  });
});
