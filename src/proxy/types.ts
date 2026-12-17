import type { ProviderErrorCategory } from "../providers/provider.js";

/** The only proxy mode implemented in this foundation. */
export type ProxyOptimizationMode = "observe-only";

/** Alias for the current proxy operating mode. */
export type ProxyMode = ProxyOptimizationMode;

/** Categories recorded for failed or rejected proxy requests. */
export type ProxyErrorCategory =
  | ProviderErrorCategory
  | "method-not-allowed"
  | "request-timeout"
  | "upstream-unavailable"
  | "upstream-timeout"
  | "response-aborted"
  | "client-disconnected"
  | "proxy-error";

/** Final lifecycle state of one proxy request. */
export type ProxyRequestStatus = "completed" | "rejected" | "failed" | "aborted";

/** Actual listening address exposed after `start()`. */
export interface ProxyAddress {
  readonly host: string;
  readonly port: number;
  /** Loopback URL clients should use, for example `http://127.0.0.1:8787`. */
  readonly url: string;
}

/**
 * Content-free observability record for one proxied request.
 *
 * Records never contain prompts, responses, headers, credentials, or request
 * bodies. They carry only sizes, timings, routing information, status, and
 * content-free optimization metadata.
 */
export interface ProxyRequestRecord {
  readonly requestId: string;
  readonly provider: string;
  readonly model?: string;
  readonly method: string;
  /**
   * Matched provider route path, or a fixed placeholder for unsupported
   * requests; arbitrary request-path text and query strings are not recorded.
   */
  readonly endpoint: string;
  readonly supportedEndpoint: boolean;
  readonly requestStatus: ProxyRequestStatus;
  readonly responseStatus?: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly timeToFirstByteMs?: number;
  readonly durationMs: number;
  readonly streaming: boolean;
  readonly errorCategory?: ProxyErrorCategory;
  readonly optimizationMode: ProxyOptimizationMode;
  readonly transformed: false;
  /** Content-free candidate areas identified for future optimization work. */
  readonly optimizationCandidates: readonly string[];
  readonly startedAt: string;
}

/** In-memory observability configuration. */
export interface ProxyObservabilityOptions {
  /** Defaults to `true`. Set `false` to disable record collection and callbacks. */
  readonly enabled?: boolean;
  /** Maximum retained records in the in-memory ring buffer. Defaults to 1000. */
  readonly maxRecords?: number;
  /**
   * Optional callback invoked for each completed request. It receives only the
   * content-free record shape above. Callback failures are ignored.
   */
  readonly onRecord?: (record: ProxyRequestRecord) => void;
}

/** Diagnostic snapshot served on the internal status endpoint. */
export interface ProxyStatus {
  readonly name: "skimroom";
  readonly version: string;
  readonly status: "running";
  readonly provider: string;
  readonly providerName: string;
  readonly address: string;
  readonly mode: ProxyOptimizationMode;
  readonly optimization: "none";
  readonly uptimeMs: number;
}
