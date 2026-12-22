/**
 * Loopback-only local HTTP server for the Skimroom dashboard.
 *
 * Serves a small typed JSON API under `/api/v1/*` and the bundled static
 * frontend assets. Read-only in this release: no endpoint here ever mutates
 * state, executes a shell command, or returns file-system paths outside the
 * single configured storage directory the user already chose.
 *
 * Security posture (matches `proxy/local-proxy.ts`'s loopback discipline):
 * - Binds to a loopback host only; a non-loopback `host` is rejected.
 * - Every request's `Host` header is checked against the bound loopback
 *   address to block DNS-rebinding attacks.
 * - No CORS headers are ever sent; cross-origin requests cannot read
 *   responses from a browser even if they reach the server.
 * - Only `GET` is accepted; every other method gets `405` with `Allow`.
 * - Static assets are served from one fixed, bundled directory with
 *   normalized-path containment checks, rejecting any `..` traversal.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";

import { isLoopbackHost } from "../proxy/local-proxy.js";
import {
  getActivity,
  getHealth,
  getIntegrations,
  getOverview,
  getStorage,
  getStorageReferences,
  getTimeSeries,
  type ApiResult,
  type DashboardApiContext,
} from "./api.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7878;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** Configuration accepted by {@link DashboardServer}. */
export interface DashboardServerOptions {
  readonly host?: string;
  readonly port?: number;
  /** Directory containing the built static frontend (`index.html`, etc.). */
  readonly staticDirectory: string;
  readonly storageDirectory?: string;
}

/** Thrown when the server is configured with an unsafe or invalid host. */
export class DashboardConfigurationError extends Error {
  override readonly name = "DashboardConfigurationError";
}

function isLoopbackHostHeader(value: string | undefined, boundHost: string): boolean {
  if (value === undefined) {
    return false;
  }
  const hostname = value.split(":")[0]?.trim() ?? "";
  if (hostname.length === 0) {
    return false;
  }
  return isLoopbackHost(hostname) || hostname === boundHost;
}

function jsonResponse(res: ServerResponse, result: ApiResult): void {
  const body = JSON.stringify(result.body);
  res.writeHead(result.status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message: "Not found" } }));
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, { allow, "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message: "Method not allowed" } }));
}

/** The local dashboard HTTP server. */
export class DashboardServer {
  private readonly host: string;
  private readonly port: number;
  private readonly staticDirectory: string;
  private readonly context: DashboardApiContext;
  private server: Server | undefined;
  private listeningAddress: { readonly host: string; readonly port: number } | undefined;

  constructor(options: DashboardServerOptions) {
    const host = options.host ?? DEFAULT_HOST;
    if (!isLoopbackHost(host)) {
      throw new DashboardConfigurationError(
        `host must be a loopback address (127.0.0.1, ::1, or localhost); got "${host}"`,
      );
    }
    this.host = host;
    this.port = options.port ?? DEFAULT_PORT;
    this.staticDirectory = resolve(options.staticDirectory);
    this.context = {
      startedAt: Date.now(),
      ...(options.storageDirectory === undefined
        ? {}
        : { storageDirectory: options.storageDirectory }),
    };
  }

  /** Starts listening and resolves with the bound address. */
  async start(): Promise<{
    readonly host: string;
    readonly port: number;
    readonly url: string;
  }> {
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once("error", rejectPromise);
      server.listen({ host: this.host, port: this.port, exclusive: true }, () => {
        server.removeListener("error", rejectPromise);
        resolvePromise();
      });
    });
    const address = server.address();
    const boundPort =
      address !== null && typeof address === "object" ? address.port : this.port;
    this.listeningAddress = { host: this.host, port: boundPort };
    return {
      host: this.host,
      port: boundPort,
      url: `http://${this.host}:${String(boundPort)}`,
    };
  }

  /** Gracefully stops the server. */
  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) {
      return;
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.close((error) => {
        if (error) {
          rejectPromise(error);
        } else {
          resolvePromise();
        }
      });
    });
    this.server = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const boundHost = this.listeningAddress?.host ?? this.host;
    if (!isLoopbackHostHeader(req.headers.host, boundHost)) {
      res.writeHead(421, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { message: "Misdirected request" } }));
      return;
    }
    // No CORS headers are ever set: the absence of Access-Control-Allow-*
    // means a browser blocks any cross-origin page from reading the
    // response, even though the request itself reaches this loopback server.
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      methodNotAllowed(res, "GET");
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${boundHost}`);
    } catch {
      notFound(res);
      return;
    }

    if (url.pathname.startsWith("/api/v1/")) {
      await this.handleApi(url, res);
      return;
    }
    await this.handleStatic(url.pathname, res);
  }

  private async handleApi(url: URL, res: ServerResponse): Promise<void> {
    const route = url.pathname.slice("/api/v1".length) || "/";
    try {
      switch (route) {
        case "/health":
          jsonResponse(res, getHealth(this.context));
          return;
        case "/overview":
          jsonResponse(res, await getOverview(this.context, url.searchParams));
          return;
        case "/timeseries":
          jsonResponse(res, await getTimeSeries(this.context, url.searchParams));
          return;
        case "/activity":
          jsonResponse(res, await getActivity(this.context, url.searchParams));
          return;
        case "/integrations":
          jsonResponse(res, getIntegrations());
          return;
        case "/storage":
          jsonResponse(res, await getStorage(this.context));
          return;
        case "/storage/references":
          jsonResponse(res, await getStorageReferences(this.context, url.searchParams));
          return;
        default:
          notFound(res);
          return;
      }
    } catch {
      // Never leak raw runtime errors to the browser.
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { message: "Internal error" } }));
    }
  }

  private async handleStatic(pathname: string, res: ServerResponse): Promise<void> {
    const relative = pathname === "/" ? "/index.html" : pathname;
    // Normalize and resolve, then require containment within staticDirectory
    // so no "../" sequence (encoded or not; URL already decodes %2e etc.)
    // can escape the bundled asset directory.
    const normalized = normalize(relative).replace(/^(\.\.[/\\])+/, "");
    const candidate = resolve(join(this.staticDirectory, normalized));
    const withinRoot =
      candidate === this.staticDirectory ||
      candidate.startsWith(this.staticDirectory + sep);
    if (!withinRoot) {
      notFound(res);
      return;
    }
    try {
      const info = await stat(candidate);
      if (!info.isFile()) {
        notFound(res);
        return;
      }
      const body = await readFile(candidate);
      const type =
        MIME_TYPES[extname(candidate).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "content-type": type,
        "content-length": body.length,
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
      });
      res.end(body);
    } catch {
      notFound(res);
    }
  }
}
