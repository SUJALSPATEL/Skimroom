/**
 * Loopback-only local HTTP proxy transport.
 *
 * Built on Node's native `node:http`/`node:https` modules: no runtime
 * dependencies are needed for forwarding, streaming, backpressure, timeouts,
 * or lifecycle management. The proxy is provider-independent and delegates
 * provider-specific behavior to a {@link ProviderAdapter}.
 */
import { randomUUID } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { performance } from "node:perf_hooks";

import { anthropicAdapter } from "../providers/anthropic.js";
import { createAnthropicToolResultTransformer } from "../providers/anthropic-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../providers/openai-transform.js";
import { createGeminiFunctionResponseTransformer } from "../providers/gemini-transform.js";
import {
  sanitizeDownstreamResponseHeaders,
  type OutgoingHeaders,
} from "../providers/headers.js";
import type {
  ProviderAdapter,
  ProviderErrorResponse,
  ProviderRequestMetadata,
  ValidatedProviderRequest,
} from "../providers/provider.js";
import { VERSION } from "../version.js";
import { ProxyConfigurationError, ProxyStartupError } from "./errors.js";
import { createProxyObservability, type ProxyObservability } from "./observability.js";
import {
  defaultOptimizationMiddleware,
  type ProxyOptimizationMiddleware,
} from "./optimization.js";
import {
  resolveTransformationMiddleware,
  resolveTransformationOptions,
} from "./transformation.js";
import type {
  ProviderRequestTransformer,
  ProxyTransformationMiddleware,
  ProxyTransformationOptions,
  ResolvedToolResultConfig,
  ResolvedTransformation,
} from "./transformation-types.js";
import type {
  ProxyAddress,
  ProxyErrorCategory,
  ProxyMode,
  ProxyObservabilityOptions,
  ProxyRequestRecord,
  ProxyRequestStatus,
  ProxyStatus,
  ProxyTransformationRecord,
} from "./types.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;
const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_RECORDED_MODEL_LENGTH = 256;
const MAX_RECORDED_CANDIDATE_LENGTH = 64;
const UNSUPPORTED_ENDPOINT = "(unsupported)";

/** Internal, loopback-only diagnostic status route. */
export const PROXY_STATUS_PATH = "/__skimroom/status";

export type { ProxyMode } from "./types.js";

/** Configuration for a {@link LocalProxy} instance. */
export interface LocalProxyOptions {
  /** Loopback bind host. Defaults to `127.0.0.1`; non-loopback hosts are rejected. */
  readonly host?: string;
  /** TCP port. Defaults to `8787`; `0` requests an ephemeral port. */
  readonly port?: number;
  /** Provider adapter. Defaults to the Anthropic adapter. */
  readonly provider?: ProviderAdapter;
  /**
   * Trusted upstream base URL. Defaults to the provider's official base URL.
   * Must be an `http:` or `https:` origin with no credentials, path, query, or
   * fragment. Client input can never change this destination.
   */
  readonly upstreamBaseUrl?: string;
  /** Maximum accepted request body size in bytes. Defaults to 32 MiB. */
  readonly maxRequestBytes?: number;
  /** Maximum time to receive a client request body. Defaults to 5 minutes. */
  readonly requestTimeoutMs?: number;
  /**
   * Upstream socket inactivity timeout, including waiting for response headers
   * and gaps during streaming. Defaults to 10 minutes. No automatic retries.
   */
  readonly upstreamTimeoutMs?: number;
  /** Grace period for in-flight requests during `stop()`. Defaults to 5 seconds. */
  readonly shutdownGraceMs?: number;
  readonly observability?: ProxyObservabilityOptions;
  /**
   * Observe-only optimization middleware. Defaults to the built-in observer.
   * This middleware never receives request bodies.
   */
  readonly optimization?: ProxyOptimizationMiddleware;
  /**
   * Explicit, opt-in live request transformation configuration. Omitted (or
   * `mode: "disabled"`) keeps the proxy observe-only.
   */
  readonly transformation?: ProxyTransformationOptions;
}

interface ResolvedConfig {
  readonly host: string;
  readonly port: number;
  readonly provider: ProviderAdapter;
  readonly upstreamBaseUrl: URL;
  readonly maxRequestBytes: number;
  readonly requestTimeoutMs: number;
  readonly upstreamTimeoutMs: number;
  readonly shutdownGraceMs: number;
  readonly optimization: ProxyOptimizationMiddleware;
  readonly transformation: ResolvedTransformation;
  readonly transformer?: ProviderRequestTransformer;
}

interface RequestState {
  readonly requestId: string;
  readonly method: string;
  readonly startedAt: string;
  endpoint: string;
  supportedEndpoint: boolean;
  readonly provider: string;
  model?: string;
  streaming: boolean;
  requestBytes: number;
  responseBytes: number;
  responseStatus?: number;
  firstByteAt?: number;
  requestStatus: ProxyRequestStatus;
  errorCategory?: ProxyErrorCategory;
  optimizationCandidates: readonly string[];
  transformed: boolean;
  transformation?: ProxyTransformationRecord;
  readonly abortController: AbortController;
  upstreamTeardown?: () => void;
  finalized: boolean;
}

type BodyReadResult =
  | { readonly kind: "ok"; readonly body: Buffer; readonly bytesRead: number }
  | { readonly kind: "too-large"; readonly bytesRead: number }
  | { readonly kind: "timeout"; readonly bytesRead: number }
  | { readonly kind: "aborted"; readonly bytesRead: number };

function unwrapIpv6Host(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    if (inner.includes(":")) {
      return inner;
    }
  }
  return host;
}

/**
 * Returns whether `host` is a loopback hostname or address. Brackets around
 * IPv6 literals are accepted.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = unwrapIpv6Host(host);
  const lowered = normalized.toLowerCase();
  if (lowered === "localhost" || lowered === "::1") {
    return true;
  }
  return isIP(lowered) === 4 && lowered.startsWith("127.");
}

function isValidHostPort(port: string): boolean {
  return /^\d{1,5}$/.test(port) && Number(port) <= 65_535;
}

/**
 * Validates a `Host` header value as a loopback address (optionally with a
 * port), correctly handling bracketed IPv6 literals (`[::1]:7878`). Shared
 * with the dashboard server so DNS-rebinding protection has one correct
 * implementation rather than a second, weaker one.
 */
export function isLoopbackHostHeader(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === "" || /[/\\@\s]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing === -1) {
      return false;
    }
    const rest = trimmed.slice(closing + 1);
    if (rest !== "" && !(rest.startsWith(":") && isValidHostPort(rest.slice(1)))) {
      return false;
    }
    return isLoopbackHost(trimmed.slice(0, closing + 1));
  }
  const colon = trimmed.indexOf(":");
  if (colon === -1) {
    return isLoopbackHost(trimmed);
  }
  if (trimmed.indexOf(":", colon + 1) !== -1) {
    return false;
  }
  return (
    isValidHostPort(trimmed.slice(colon + 1)) && isLoopbackHost(trimmed.slice(0, colon))
  );
}

function readIntegerOption(
  value: number | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
  code: ProxyConfigurationError["code"],
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new ProxyConfigurationError(
      code,
      `${name} must be an integer between ${String(minimum)} and ${String(maximum)}`,
    );
  }
  return resolved;
}

function resolveUpstreamBaseUrl(provider: ProviderAdapter, override?: string): URL {
  const raw = override ?? provider.defaultBaseUrl;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ProxyConfigurationError(
      "invalid-upstream-url",
      "upstreamBaseUrl must be a valid http(s) URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProxyConfigurationError(
      "invalid-upstream-url",
      "upstreamBaseUrl must use http: or https:",
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ProxyConfigurationError(
      "invalid-upstream-url",
      "upstreamBaseUrl must not include credentials",
    );
  }
  if (
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new ProxyConfigurationError(
      "invalid-upstream-url",
      "upstreamBaseUrl must be an origin without a path, query, or fragment",
    );
  }
  return new URL(parsed.origin);
}

function resolveOptimization(
  middleware: ProxyOptimizationMiddleware | undefined,
): ProxyOptimizationMiddleware {
  if (middleware === undefined) {
    return defaultOptimizationMiddleware;
  }
  const candidate: unknown = middleware;
  if (typeof candidate !== "object" || candidate === null) {
    throw new ProxyConfigurationError(
      "invalid-optimization",
      "optimization middleware must implement the observe-only contract",
    );
  }
  const record = candidate as Record<string, unknown>;
  if (record["mode"] === "tool-results") {
    // Live transformation middleware is validated by resolveOptionTransformation
    // and is not used as an observe-only observer.
    return defaultOptimizationMiddleware;
  }
  if (
    record["mode"] !== "observe-only" ||
    typeof record["name"] !== "string" ||
    typeof record["observe"] !== "function"
  ) {
    throw new ProxyConfigurationError(
      "invalid-optimization",
      "optimization middleware must implement the observe-only contract",
    );
  }
  return middleware;
}

/**
 * Resolves live transformation configuration. The explicit `transformation`
 * option and a legacy `optimization` middleware that requests live
 * transformation cannot both be supplied.
 */
function resolveOptionTransformation(
  optimization: ProxyOptimizationMiddleware | ProxyTransformationMiddleware | undefined,
  transformation: ProxyTransformationOptions | undefined,
): ResolvedTransformation {
  if (
    optimization !== undefined &&
    (optimization as unknown as Record<string, unknown>)["mode"] === "tool-results" &&
    transformation !== undefined
  ) {
    throw new ProxyConfigurationError(
      "invalid-transformation",
      "transformation must not be configured through both optimization and transformation options",
    );
  }
  if (optimization !== undefined && transformation === undefined) {
    const viaMiddleware = resolveTransformationMiddleware(optimization);
    if (viaMiddleware !== undefined) {
      return viaMiddleware;
    }
  }
  return resolveTransformationOptions(transformation);
}

function readOptimizationCandidates(observation: unknown): readonly string[] {
  if (typeof observation !== "object" || observation === null) {
    return [];
  }
  const record = observation as Record<string, unknown>;
  if (record["mode"] !== "observe-only" || !Array.isArray(record["candidates"])) {
    return [];
  }
  return record["candidates"]
    .filter((candidate): candidate is string => typeof candidate === "string")
    .slice(0, 16)
    .map((candidate) => candidate.slice(0, MAX_RECORDED_CANDIDATE_LENGTH));
}

function hasDotSegments(rawTarget: string): boolean {
  const pathEnd = rawTarget.indexOf("?");
  const rawPath = pathEnd === -1 ? rawTarget : rawTarget.slice(0, pathEnd);
  for (const segment of rawPath.split("/")) {
    if (segment === "." || segment === "..") {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return true;
    }
  }
  return false;
}

function parseRequestTarget(
  rawUrl: string,
): { readonly pathname: string; readonly search: string } | undefined {
  if (
    !rawUrl.startsWith("/") ||
    rawUrl.startsWith("//") ||
    rawUrl.includes("\\") ||
    rawUrl.includes("#") ||
    hasDotSegments(rawUrl)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    return { pathname: parsed.pathname, search: parsed.search };
  } catch {
    return undefined;
  }
}

function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
  onBytes?: (bytesRead: number) => void,
): Promise<BodyReadResult> {
  return new Promise((resolve) => {
    const contentLength = req.headers["content-length"];
    if (typeof contentLength === "string" && /^\d+$/.test(contentLength)) {
      const declared = Number(contentLength);
      if (Number.isSafeInteger(declared) && declared > maxBytes) {
        req.pause();
        resolve({ kind: "too-large", bytesRead: 0 });
        return;
      }
    }

    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAborted);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const finish = (result: BodyReadResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const onData = (chunk: Buffer): void => {
      bytesRead += chunk.length;
      onBytes?.(bytesRead);
      if (bytesRead > maxBytes) {
        req.pause();
        finish({ kind: "too-large", bytesRead });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      finish({ kind: "ok", body: Buffer.concat(chunks, bytesRead), bytesRead });
    };
    const onAborted = (): void => {
      finish({ kind: "aborted", bytesRead });
    };
    const onError = (): void => {
      finish({ kind: "aborted", bytesRead });
    };
    const onClose = (): void => {
      if (!req.complete) {
        finish({ kind: "aborted", bytesRead });
      }
    };

    timer = setTimeout(() => {
      req.pause();
      finish({ kind: "timeout", bytesRead });
    }, timeoutMs);
    timer.unref();

    req.on("data", onData);
    req.once("end", onEnd);
    req.once("aborted", onAborted);
    req.once("error", onError);
    req.once("close", onClose);
  });
}

function sendErrorResponse(
  res: ServerResponse,
  response: ProviderErrorResponse,
  requestId: string,
  closeConnection = false,
): number {
  if (res.headersSent || res.destroyed) {
    return 0;
  }
  const body = Buffer.from(response.body, "utf8");
  const headers: OutgoingHttpHeaders = {
    ...response.headers,
    "content-length": String(body.length),
    "x-skimroom-request-id": requestId,
  };
  if (closeConnection) {
    headers["connection"] = "close";
    res.shouldKeepAlive = false;
  }
  res.writeHead(response.statusCode, headers);
  res.end(body);
  return body.length;
}

/**
 * A running or stoppable local proxy.
 *
 * The proxy listens on loopback only, forwards a provider's supported routes
 * through a trusted upstream adapter, and never rewrites request or response
 * payloads. Streaming responses are piped with backpressure and without
 * parsing or buffering complete events.
 */
export class LocalProxy {
  private readonly config: ResolvedConfig;
  private readonly observability: ProxyObservability;
  private transformer: ProviderRequestTransformer | undefined;
  private storageReady = false;
  private server: Server | undefined;
  private startPromise: Promise<ProxyAddress> | undefined;
  private stopPromise: Promise<void> | undefined;
  private listening: ProxyAddress | undefined;
  private startedAtMs = 0;
  private stopping = false;
  private readonly sockets = new Set<Socket>();
  private readonly upstreamRequests = new Set<ClientRequest>();
  private readonly activeAborts = new Set<AbortController>();

  constructor(options: LocalProxyOptions = {}) {
    const provider = options.provider ?? anthropicAdapter;

    const rawHost = options.host ?? DEFAULT_HOST;
    if (!isLoopbackHost(rawHost)) {
      throw new ProxyConfigurationError(
        "invalid-host",
        "Proxy host must be a loopback address (127.0.0.1, ::1, or localhost)",
      );
    }
    const host = unwrapIpv6Host(rawHost);

    const port = readIntegerOption(
      options.port,
      DEFAULT_PORT,
      "port",
      0,
      65_535,
      "invalid-port",
    );
    const maxRequestBytes = readIntegerOption(
      options.maxRequestBytes,
      DEFAULT_MAX_REQUEST_BYTES,
      "maxRequestBytes",
      1,
      Number.MAX_SAFE_INTEGER,
      "invalid-request-limit",
    );
    const requestTimeoutMs = readIntegerOption(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
      "requestTimeoutMs",
      1,
      MAX_TIMER_MS,
      "invalid-timeout",
    );
    const upstreamTimeoutMs = readIntegerOption(
      options.upstreamTimeoutMs,
      DEFAULT_UPSTREAM_TIMEOUT_MS,
      "upstreamTimeoutMs",
      1,
      MAX_TIMER_MS,
      "invalid-timeout",
    );
    const shutdownGraceMs = readIntegerOption(
      options.shutdownGraceMs,
      DEFAULT_SHUTDOWN_GRACE_MS,
      "shutdownGraceMs",
      0,
      MAX_TIMER_MS,
      "invalid-timeout",
    );
    const upstreamBaseUrl = resolveUpstreamBaseUrl(provider, options.upstreamBaseUrl);
    const optimization = resolveOptimization(options.optimization);
    const transformation = resolveOptionTransformation(
      options.optimization,
      options.transformation,
    );
    this.observability = createProxyObservability(options.observability ?? {});
    this.config = {
      host,
      port,
      provider,
      upstreamBaseUrl,
      maxRequestBytes,
      requestTimeoutMs,
      upstreamTimeoutMs,
      shutdownGraceMs,
      optimization,
      transformation,
    };
  }

  /** Provider adapter used by this proxy. */
  get provider(): ProviderAdapter {
    return this.config.provider;
  }

  /** Current proxy mode. Defaults to observe-only unless explicitly enabled. */
  get mode(): ProxyMode {
    return this.config.transformation.mode === "enabled"
      ? "tool-results"
      : "observe-only";
  }

  /** True when live tool-result transformation is configured. */
  get transformationEnabled(): boolean {
    return this.config.transformation.mode === "enabled";
  }

  /** Resolved tool-result transformation configuration, when enabled. */
  get toolResultConfig(): ResolvedToolResultConfig | undefined {
    return this.config.transformation.mode === "enabled"
      ? this.config.transformation.toolResults
      : undefined;
  }

  /** Actual listening address, or `undefined` when stopped. */
  get address(): ProxyAddress | undefined {
    return this.listening;
  }

  /** Snapshot of retained content-free observability records. */
  get records(): readonly ProxyRequestRecord[] {
    return this.observability.records();
  }

  /** Diagnostic status for the running proxy, or `undefined` when stopped. */
  status(): ProxyStatus | undefined {
    if (this.listening === undefined) {
      return undefined;
    }
    const mode = this.mode;
    return {
      name: "skimroom",
      version: VERSION,
      status: "running",
      provider: this.config.provider.id,
      providerName: this.config.provider.displayName,
      address: this.listening.url,
      mode,
      optimization: mode === "tool-results" ? "tool-results" : "none",
      uptimeMs: Date.now() - this.startedAtMs,
    };
  }

  /** Starts listening on the configured loopback address. */
  async start(): Promise<ProxyAddress> {
    if (this.server !== undefined || this.startPromise !== undefined) {
      throw new ProxyStartupError(
        "already-started",
        "Skimroom Local Proxy is already running",
      );
    }

    const operation = this.listen();
    this.startPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.startPromise === operation) {
        this.startPromise = undefined;
      }
    }
  }

  private async listen(): Promise<ProxyAddress> {
    await this.prepareTransformation();
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.on("connection", (socket: Socket) => {
      this.sockets.add(socket);
      socket.on("close", () => {
        this.sockets.delete(socket);
      });
    });
    server.on("clientError", (_error, socket: Socket) => {
      if (socket.writable && !socket.destroyed) {
        socket.end(
          "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
      } else {
        socket.destroy();
      }
    });
    server.headersTimeout = Math.min(60_000, this.config.requestTimeoutMs);
    server.requestTimeout = 0;
    server.keepAliveTimeout = 5_000;
    server.maxHeadersCount = 200;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off("listening", onListening);
          reject(this.toStartupError(error));
        };
        const onListening = (): void => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({
          host: this.config.host,
          port: this.config.port,
          exclusive: true,
        });
      });
    } catch (error) {
      server.on("error", () => undefined);
      throw error;
    }

    server.on("error", () => undefined);
    const address = server.address();
    if (address === null || typeof address === "string") {
      server.close();
      throw new ProxyStartupError(
        "listen-failed",
        "Skimroom Local Proxy did not expose a TCP listening address",
      );
    }

    const hostForUrl = address.address.includes(":")
      ? `[${address.address}]`
      : address.address;
    this.listening = {
      host: address.address,
      port: address.port,
      url: `http://${hostForUrl}:${String(address.port)}`,
    };
    this.server = server;
    this.startedAtMs = Date.now();
    this.stopping = false;
    return this.listening;
  }

  /**
   * Stops listening and drains in-flight requests up to `shutdownGraceMs`.
   * Remaining connections, pending observations, and upstream requests are
   * cancelled after the grace period; resources and listeners are always
   * released.
   */
  stop(): Promise<void> {
    if (this.stopPromise !== undefined) {
      const pendingStop = this.stopPromise;
      if (this.startPromise === undefined) {
        return pendingStop;
      }
      // A new start began before the cached stop settled; stop it as well.
      return pendingStop.then(() => this.stop());
    }
    const operation = this.performStop();
    this.stopPromise = operation;
    return operation.finally(() => {
      if (this.stopPromise === operation) {
        this.stopPromise = undefined;
      }
    });
  }

  private async performStop(): Promise<void> {
    const pendingStart = this.startPromise;
    if (pendingStart !== undefined) {
      try {
        await pendingStart;
      } catch {
        return;
      }
    }
    const server = this.server;
    if (server === undefined) {
      return;
    }
    this.stopping = true;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        // Cancel pending observers/requests first so no new upstream work can
        // start after shutdown; the abort handlers finalize their records.
        for (const controller of [...this.activeAborts]) {
          controller.abort();
        }
        for (const upstream of this.upstreamRequests) {
          if (!upstream.destroyed) {
            upstream.destroy();
          }
        }
        server.closeAllConnections();
        for (const socket of this.sockets) {
          if (!socket.destroyed) {
            socket.destroy();
          }
        }
        this.sockets.clear();
        done();
      }, this.config.shutdownGraceMs);
      timer.unref();
      server.close(() => {
        clearTimeout(timer);
        done();
      });
      server.closeIdleConnections();
    });

    this.stopping = false;
    this.server = undefined;
    this.listening = undefined;
  }

  private async prepareTransformation(): Promise<void> {
    this.transformer = undefined;
    this.storageReady = false;
    if (this.config.transformation.mode !== "enabled") {
      return;
    }
    const toolResults = this.config.transformation.toolResults;
    if (toolResults.storage !== undefined) {
      const storage = toolResults.storage as {
        initialize?: () => Promise<void> | void;
      };
      if (typeof storage.initialize === "function") {
        try {
          await storage.initialize();
          this.storageReady = true;
        } catch {
          // Durable storage is unavailable. Keep serving requests; lossy
          // transformations cannot be applied without guaranteed retention.
          this.storageReady = false;
        }
      } else {
        // A custom store without an initialize hook is assumed ready.
        this.storageReady = true;
      }
    }
    const effectiveConfig =
      this.storageReady || toolResults.storage === undefined
        ? toolResults
        : {
            strategies: toolResults.strategies,
            minInputBytes: toolResults.minInputBytes,
            minSavingsBytes: toolResults.minSavingsBytes,
            minSavingsRatio: toolResults.minSavingsRatio,
          };
    if (this.config.provider.id === "anthropic") {
      this.transformer = createAnthropicToolResultTransformer(effectiveConfig);
    } else if (this.config.provider.id === "openai") {
      this.transformer = createOpenAiFunctionOutputTransformer(effectiveConfig);
    } else if (this.config.provider.id === "gemini") {
      this.transformer = createGeminiFunctionResponseTransformer(effectiveConfig);
    }
  }

  /** Builds the transformer for the active provider from resolved config. */
  private createTransformerFor(
    config: ResolvedToolResultConfig,
  ): ProviderRequestTransformer | undefined {
    if (this.config.provider.id === "anthropic") {
      return createAnthropicToolResultTransformer(config);
    }
    if (this.config.provider.id === "openai") {
      return createOpenAiFunctionOutputTransformer(config);
    }
    if (this.config.provider.id === "gemini") {
      return createGeminiFunctionResponseTransformer(config);
    }
    return undefined;
  }

  private async transformRequest(
    state: RequestState,
    validated: ValidatedProviderRequest,
  ): Promise<{ readonly body: Buffer; readonly record?: ProxyTransformationRecord }> {
    const original: {
      readonly body: Buffer;
      readonly record?: ProxyTransformationRecord;
    } = {
      body: validated.body,
    };
    if (this.config.transformation.mode !== "enabled") {
      return original;
    }
    const transformer = this.transformer;
    if (transformer === undefined || !transformer.supportsRoute(validated.route.id)) {
      return original;
    }
    const toolResults = this.config.transformation.toolResults;
    // When a configured store failed initialization, lossy strategies are
    // unavailable. Lossless JSON compaction may still run.
    const effectiveConfig =
      this.storageReady || toolResults.storage === undefined
        ? toolResults
        : {
            strategies: toolResults.strategies,
            minInputBytes: toolResults.minInputBytes,
            minSavingsBytes: toolResults.minSavingsBytes,
            minSavingsRatio: toolResults.minSavingsRatio,
          };
    const effectiveTransformer =
      effectiveConfig === toolResults
        ? transformer
        : (this.createTransformerFor(effectiveConfig) ?? transformer);
    const started = performance.now();
    try {
      const outcome = await effectiveTransformer.transform(validated.body, {
        requestId: state.requestId,
        requestBytes: validated.body.length,
        signal: state.abortController.signal,
      });
      if (state.finalized || state.abortController.signal.aborted) {
        return original;
      }
      if (outcome.kind === "transformed") {
        const record: ProxyTransformationRecord = {
          ...outcome.record,
          requestBytesAfter: outcome.body.length,
        };
        state.transformed = true;
        state.transformation = record;
        return { body: outcome.body, record };
      }
      state.transformation = outcome.record;
      return { body: validated.body, record: outcome.record };
    } catch {
      // Transformation failures are fail-open: forward the original bytes.
      const elapsed = Math.max(0, performance.now() - started);
      if (state.finalized || state.abortController.signal.aborted) {
        return original;
      }
      const record = effectiveTransformer.emptyRecord(elapsed);
      state.transformation = record;
      return { body: validated.body, record };
    }
  }

  private toStartupError(error: Error): ProxyStartupError {
    const code = (error as NodeJS.ErrnoException).code;
    const target = `${this.config.host}:${String(this.config.port)}`;
    if (code === "EADDRINUSE") {
      return new ProxyStartupError(
        "address-in-use",
        `Address ${target} is already in use`,
        error,
      );
    }
    if (code === "EACCES") {
      return new ProxyStartupError(
        "permission-denied",
        `Permission denied when binding ${target}`,
        error,
      );
    }
    if (code === "EADDRNOTAVAIL") {
      return new ProxyStartupError(
        "address-unavailable",
        `Address ${target} is not available on this machine`,
        error,
      );
    }
    return new ProxyStartupError("listen-failed", `Unable to listen on ${target}`, error);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = performance.now();
    const requestId = `req_${randomUUID()}`;
    const method = (req.method ?? "GET").toUpperCase();
    const abortController = new AbortController();
    this.activeAborts.add(abortController);
    const state: RequestState = {
      requestId,
      method,
      startedAt: new Date().toISOString(),
      endpoint: UNSUPPORTED_ENDPOINT,
      supportedEndpoint: false,
      provider: this.config.provider.id,
      streaming: false,
      requestBytes: 0,
      responseBytes: 0,
      requestStatus: "completed",
      optimizationCandidates: [],
      transformed: false,
      abortController,
      finalized: false,
    };

    // Keep connection-level errors from surfacing as uncaught exceptions.
    req.on("error", () => undefined);
    res.on("error", () => undefined);
    res.on("finish", () => {
      if (this.stopping) {
        res.socket?.end();
      }
    });

    try {
      await this.processRequest(req, res, state, startedAt);
    } catch {
      if (state.finalized) {
        return;
      }
      state.requestStatus = "failed";
      state.errorCategory = "proxy-error";
      if (!res.headersSent && !res.destroyed) {
        const response = this.config.provider.createErrorResponse({
          statusCode: 500,
          errorType: "api_error",
          message: "Local proxy encountered an unexpected error",
          requestId,
        });
        const bytes = sendErrorResponse(res, response, requestId, true);
        state.responseStatus = 500;
        state.responseBytes = bytes;
      } else if (!res.destroyed) {
        res.destroy();
      }
      this.finalize(state, startedAt);
    }
  }

  private async processRequest(
    req: IncomingMessage,
    res: ServerResponse,
    state: RequestState,
    startedAt: number,
  ): Promise<void> {
    if (!isLoopbackHostHeader(req.headers.host)) {
      this.rejectRequest(
        res,
        state,
        startedAt,
        400,
        "invalid_request_error",
        "Invalid Host header",
        "invalid-request",
        true,
      );
      req.resume();
      return;
    }

    const target = parseRequestTarget(req.url ?? "/");
    if (target === undefined) {
      this.rejectRequest(
        res,
        state,
        startedAt,
        400,
        "invalid_request_error",
        "Invalid request target",
        "invalid-request",
        true,
      );
      req.resume();
      return;
    }

    if (target.pathname === PROXY_STATUS_PATH) {
      this.handleStatusRequest(req, res, state.requestId);
      this.activeAborts.delete(state.abortController);
      return;
    }

    const abortSignal = state.abortController.signal;
    abortSignal.addEventListener(
      "abort",
      () => {
        if (state.finalized) {
          return;
        }
        state.requestStatus = "aborted";
        state.errorCategory = "client-disconnected";
        // Finalize before teardown so re-entrant close/error events cannot
        // overwrite the recorded cancellation category.
        this.finalize(state, startedAt);
        state.upstreamTeardown?.();
        if (!res.destroyed) {
          res.destroy();
        }
      },
      { once: true },
    );
    res.on("close", () => {
      if (!res.writableFinished) {
        state.abortController.abort();
      }
    });

    const adapter = this.config.provider;
    const route = adapter.matchRoute(state.method, target.pathname);
    if (route === undefined) {
      // Route paths may be literal (Anthropic/OpenAI) or templated
      // placeholders (Gemini's `/{version}/models/{model}:action`), so a
      // route match for method-rejection purposes always goes through the
      // adapter's own matcher with the candidate's declared method, never a
      // literal string comparison against `target.pathname`.
      const matchingRoute = adapter.routes.find(
        (candidate) =>
          adapter.matchRoute(candidate.method, target.pathname) !== undefined,
      );
      if (matchingRoute !== undefined) {
        state.endpoint = matchingRoute.path;
        this.rejectRequest(
          res,
          state,
          startedAt,
          405,
          "invalid_request_error",
          "Method not allowed",
          "method-not-allowed",
          true,
          { allow: matchingRoute.method },
        );
      } else {
        this.rejectRequest(
          res,
          state,
          startedAt,
          404,
          "not_found_error",
          "Unsupported endpoint",
          "not-found",
          true,
        );
      }
      req.resume();
      return;
    }

    state.endpoint = route.path;
    state.supportedEndpoint = true;
    const read = await readRequestBody(
      req,
      this.config.maxRequestBytes,
      this.config.requestTimeoutMs,
      (bytesRead) => {
        state.requestBytes = bytesRead;
      },
    );
    state.requestBytes = read.bytesRead;

    if (read.kind === "aborted") {
      state.requestStatus = "aborted";
      state.errorCategory = "client-disconnected";
      this.finalize(state, startedAt);
      if (!res.destroyed) {
        res.destroy();
      }
      return;
    }

    if (read.kind !== "ok") {
      const tooLarge = read.kind === "too-large";
      const statusCode = tooLarge ? 413 : 408;
      state.requestStatus = tooLarge ? "rejected" : "failed";
      state.errorCategory = tooLarge ? "request-too-large" : "request-timeout";
      const response = adapter.createErrorResponse({
        statusCode,
        errorType: tooLarge ? "request_too_large" : "invalid_request_error",
        message: tooLarge
          ? "Request body exceeds the configured size limit"
          : "Timed out while reading the request body",
        requestId: state.requestId,
      });
      state.responseStatus = statusCode;
      state.responseBytes = sendErrorResponse(res, response, state.requestId, true);
      if (res.writableFinished) {
        req.destroy();
      } else {
        res.once("finish", () => {
          req.destroy();
        });
      }
      this.finalize(state, startedAt);
      return;
    }

    const validation = adapter.validateRequest({
      route,
      method: state.method,
      pathname: target.pathname,
      search: target.search,
      headers: req.headers,
      body: read.body,
      requestId: state.requestId,
    });

    if (!validation.ok) {
      state.requestStatus = "rejected";
      state.responseStatus = validation.response.statusCode;
      state.errorCategory = adapter.errorCategory(validation.response.statusCode);
      state.responseBytes = sendErrorResponse(res, validation.response, state.requestId);
      this.finalize(state, startedAt);
      return;
    }

    const validated = validation.request;
    if (validated.metadata.model !== undefined) {
      state.model = validated.metadata.model.slice(0, MAX_RECORDED_MODEL_LENGTH);
    }
    state.streaming = validated.metadata.streaming;

    await this.observeOptimization(state, validated.route.id, validated.metadata);

    if (state.finalized || state.abortController.signal.aborted || res.destroyed) {
      if (!state.finalized) {
        state.requestStatus = "aborted";
        state.errorCategory = "client-disconnected";
        this.finalize(state, startedAt);
      }
      if (!res.destroyed) {
        res.destroy();
      }
      return;
    }

    const transformed = await this.transformRequest(state, validated);
    if (this.isRequestCancelled(state, res)) {
      this.finishCancelledRequest(res, state, startedAt);
      return;
    }

    this.forwardToUpstream(res, state, startedAt, validated, transformed.body);
  }

  /**
   * Re-reads mutable lifecycle state through a helper so the compiler cannot
   * assume it is unchanged across an `await`: abort listeners and response
   * handlers may have finalized the request while transformation was running.
   */
  private isRequestCancelled(state: RequestState, res: ServerResponse): boolean {
    const current: { finalized: boolean; aborted: boolean } = {
      finalized: state.finalized,
      aborted: state.abortController.signal.aborted,
    };
    return current.finalized || current.aborted || res.destroyed;
  }

  private finishCancelledRequest(
    res: ServerResponse,
    state: RequestState,
    startedAt: number,
  ): void {
    if (!state.finalized) {
      state.requestStatus = "aborted";
      state.errorCategory = "client-disconnected";
      this.finalize(state, startedAt);
    }
    if (!res.destroyed) {
      res.destroy();
    }
  }

  private handleStatusRequest(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
  ): void {
    if ((req.method ?? "GET").toUpperCase() !== "GET") {
      const response = this.config.provider.createErrorResponse({
        statusCode: 405,
        errorType: "invalid_request_error",
        message: "Method not allowed",
        requestId,
        headers: { allow: "GET" },
      });
      sendErrorResponse(res, response, requestId, true);
      req.resume();
      return;
    }
    const status = this.status();
    if (status === undefined) {
      const response = this.config.provider.createErrorResponse({
        statusCode: 503,
        errorType: "api_error",
        message: "Local proxy is not running",
        requestId,
      });
      sendErrorResponse(res, response, requestId, true);
      return;
    }
    const body = Buffer.from(JSON.stringify(status), "utf8");
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
      "x-skimroom-request-id": requestId,
    });
    res.end(body);
    req.resume();
  }

  private rejectRequest(
    res: ServerResponse,
    state: RequestState,
    startedAt: number,
    statusCode: number,
    errorType: string,
    message: string,
    category: ProxyErrorCategory,
    closeConnection: boolean,
    extraHeaders?: Readonly<Record<string, string>>,
  ): void {
    state.requestStatus = "rejected";
    state.errorCategory = category;
    state.responseStatus = statusCode;
    const response = this.config.provider.createErrorResponse({
      statusCode,
      errorType,
      message,
      requestId: state.requestId,
      ...(extraHeaders === undefined ? {} : { headers: extraHeaders }),
    });
    state.responseBytes = sendErrorResponse(
      res,
      response,
      state.requestId,
      closeConnection,
    );
    this.finalize(state, startedAt);
  }

  private async observeOptimization(
    state: RequestState,
    routeId: string,
    metadata: ProviderRequestMetadata,
  ): Promise<void> {
    const signal = state.abortController.signal;
    const isCancelled = (): boolean => state.finalized || signal.aborted;
    if (isCancelled()) {
      return;
    }
    let observation: unknown;
    try {
      const pending: Promise<unknown> = Promise.resolve().then(() =>
        this.config.optimization.observe({
          requestId: state.requestId,
          provider: state.provider,
          routeId,
          method: state.method,
          requestBytes: state.requestBytes,
          metadata,
        }),
      );
      observation = await new Promise<unknown>((resolve) => {
        const onAbort = (): void => {
          resolve(undefined);
        };
        const settle = (value: unknown): void => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        };
        if (isCancelled()) {
          settle(undefined);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        pending.then(
          (value: unknown) => {
            settle(value);
          },
          () => {
            settle(undefined);
          },
        );
      });
    } catch {
      // Observation is best-effort and must never block forwarding.
      return;
    }
    if (isCancelled()) {
      return;
    }
    state.optimizationCandidates = readOptimizationCandidates(observation);
  }

  private forwardToUpstream(
    res: ServerResponse,
    state: RequestState,
    startedAt: number,
    validated: ValidatedProviderRequest,
    body: Buffer = validated.body,
  ): void {
    const adapter = this.config.provider;
    const target = new URL(validated.upstreamPath, this.config.upstreamBaseUrl);
    const headers: OutgoingHeaders = {
      ...validated.headers,
      "content-length": String(body.length),
    };
    const requestOptions = {
      method: validated.route.method,
      headers,
      agent: false,
      timeout: this.config.upstreamTimeoutMs,
    };

    let responseStarted = false;
    let timedOut = false;
    let upstreamResponse: IncomingMessage | undefined;

    const onUpstreamResponse = (response: IncomingMessage): void => {
      if (state.finalized || res.destroyed) {
        if (!state.finalized) {
          state.requestStatus = "aborted";
          state.errorCategory = "client-disconnected";
          this.finalize(state, startedAt);
        }
        response.destroy();
        return;
      }
      responseStarted = true;
      upstreamResponse = response;
      const statusCode = response.statusCode ?? 502;
      state.responseStatus = statusCode;
      if (statusCode >= 400) {
        state.errorCategory = adapter.errorCategory(statusCode);
      }
      const contentType = response.headers["content-type"];
      if (
        typeof contentType === "string" &&
        contentType.toLowerCase().startsWith("text/event-stream")
      ) {
        state.streaming = true;
      }

      const responseHeaders = sanitizeDownstreamResponseHeaders(response.headers);
      responseHeaders["x-skimroom-request-id"] = state.requestId;
      if (this.stopping) {
        responseHeaders["connection"] = "close";
        res.shouldKeepAlive = false;
      }

      res.writeHead(statusCode, responseHeaders);
      res.flushHeaders();
      res.socket?.setNoDelay(true);

      response.on("data", (chunk: Buffer) => {
        if (state.firstByteAt === undefined) {
          state.firstByteAt = performance.now();
        }
        state.responseBytes += chunk.length;
      });

      const failUpstreamStream = (): void => {
        if (state.finalized) {
          return;
        }
        // Finalize before destroying the downstream response so re-entrant
        // close/error events cannot overwrite the recorded category.
        this.upstreamRequests.delete(upstreamReq);
        state.requestStatus = "failed";
        state.errorCategory = timedOut ? "upstream-timeout" : "response-aborted";
        this.finalize(state, startedAt);
        if (!res.destroyed) {
          res.destroy();
        }
      };

      response.on("aborted", failUpstreamStream);
      response.on("error", failUpstreamStream);
      response.on("close", () => {
        if (response.complete) {
          return;
        }
        failUpstreamStream();
      });

      res.on("finish", () => {
        if (state.finalized) {
          return;
        }
        this.upstreamRequests.delete(upstreamReq);
        if (state.firstByteAt === undefined) {
          state.firstByteAt = performance.now();
        }
        state.requestStatus = "completed";
        this.finalize(state, startedAt);
      });

      // Piping preserves backpressure and never parses or re-serializes bytes.
      response.pipe(res);
    };

    const upstreamReq =
      target.protocol === "https:"
        ? httpsRequest(target, requestOptions, onUpstreamResponse)
        : httpRequest(target, requestOptions, onUpstreamResponse);

    this.upstreamRequests.add(upstreamReq);
    state.upstreamTeardown = () => {
      if (upstreamResponse !== undefined && !upstreamResponse.destroyed) {
        upstreamResponse.destroy();
      }
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    };
    upstreamReq.on("close", () => {
      this.upstreamRequests.delete(upstreamReq);
    });
    upstreamReq.on("timeout", () => {
      timedOut = true;
      upstreamReq.destroy(new Error("Upstream request timed out"));
    });

    upstreamReq.on("error", (error: Error) => {
      if (state.finalized) {
        return;
      }
      state.requestStatus = "failed";
      if (!responseStarted) {
        const isTimeout =
          timedOut || (error as NodeJS.ErrnoException).code === "ETIMEDOUT";
        state.errorCategory = isTimeout ? "upstream-timeout" : "upstream-unavailable";
        const statusCode = isTimeout ? 504 : 502;
        const response = adapter.createErrorResponse({
          statusCode,
          errorType: "api_error",
          message: isTimeout
            ? "Upstream provider timed out"
            : "Upstream provider is unavailable",
          requestId: state.requestId,
        });
        if (!res.headersSent && !res.destroyed) {
          state.responseStatus = statusCode;
          state.responseBytes = sendErrorResponse(res, response, state.requestId, true);
        }
      } else {
        state.errorCategory = timedOut ? "upstream-timeout" : "response-aborted";
      }
      this.upstreamRequests.delete(upstreamReq);
      this.finalize(state, startedAt);
      if (responseStarted && !res.destroyed) {
        res.destroy();
      }
    });

    upstreamReq.end(body);
  }

  private finalize(state: RequestState, startedAt: number): void {
    if (state.finalized) {
      return;
    }
    state.finalized = true;
    this.activeAborts.delete(state.abortController);
    const durationMs = Math.max(0, performance.now() - startedAt);
    const timeToFirstByteMs =
      state.firstByteAt === undefined
        ? undefined
        : Math.max(0, state.firstByteAt - startedAt);
    const record: ProxyRequestRecord = {
      requestId: state.requestId,
      provider: state.provider,
      method: state.method,
      endpoint: state.endpoint,
      supportedEndpoint: state.supportedEndpoint,
      requestStatus: state.requestStatus,
      requestBytes: state.requestBytes,
      responseBytes: state.responseBytes,
      durationMs,
      streaming: state.streaming,
      optimizationMode: this.mode,
      transformed: state.transformed,
      optimizationCandidates: state.optimizationCandidates,
      startedAt: state.startedAt,
      ...(state.transformation === undefined
        ? {}
        : { transformation: state.transformation }),
      ...(state.model === undefined ? {} : { model: state.model }),
      ...(state.responseStatus === undefined
        ? {}
        : { responseStatus: state.responseStatus }),
      ...(timeToFirstByteMs === undefined ? {} : { timeToFirstByteMs }),
      ...(state.errorCategory === undefined
        ? {}
        : { errorCategory: state.errorCategory }),
    };
    this.observability.record(record);
  }
}

/** Creates a local proxy with validated configuration. */
export function createLocalProxy(options: LocalProxyOptions = {}): LocalProxy {
  return new LocalProxy(options);
}
