import type { ProviderErrorCategory } from "../providers/provider.js";

/**
 * Proxy operating mode.
 *
 * `observe-only` (the default) forwards every request byte-for-byte and only
 * records content-free metadata. `tool-results` is explicitly opt-in and
 * enables live, reversible optimization of eligible Anthropic tool-result
 * content before forwarding.
 */
export type ProxyOptimizationMode = "observe-only" | "tool-results";

/** Alias for the current proxy operating mode. */
export type ProxyMode = ProxyOptimizationMode;

/** Summary of the active request optimization configuration. */
export type ProxyOptimizationStatus = "none" | "tool-results";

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

/** Live strategies that can be selected for tool-result content. */
export type ToolResultTransformationStrategy = "json-compaction" | "log-compaction";

/** Why an eligible tool-result block was left unchanged. */
export type ToolResultSkipReason =
  | "strategy-disabled"
  | "content-type-unsupported"
  | "invalid-json"
  | "no-optimization-benefit"
  | "storage-unavailable"
  | "retention-failed"
  | "below-savings-threshold"
  | "strategy-error"
  | "cancelled";

/**
 * Content-free outcome for one eligible tool-result block.
 *
 * Indices identify the block inside the request without revealing content.
 * `retrievalReferenceAvailable` is true only when a retrieval reference was
 * delivered to the provider; the reference itself is never recorded here.
 */
export interface ToolResultOutcomeRecord {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly status: "optimized" | "skipped";
  readonly strategy?: ToolResultTransformationStrategy;
  readonly originalBytes: number;
  /** Bytes of the delivered content (notice plus optimized content). */
  readonly optimizedBytes?: number;
  readonly bytesSaved?: number;
  readonly skipReason?: ToolResultSkipReason;
  /** Whether the exact original is retrievable from durable storage. */
  readonly originalRetained?: boolean;
  readonly retrievalReferenceAvailable?: boolean;
}

/** Bounded counts of tool-result blocks that were structurally ineligible. */
export interface IneligibleToolResultCounts {
  /** Blocks with `is_error: true` (failed tool results). */
  readonly failed: number;
  /** Blocks whose `content` is an array of content blocks or absent. */
  readonly nonStringContent: number;
  /** Blocks with unexpected field types that were left untouched. */
  readonly unsupported: number;
  /** Eligible strings shorter than the configured minimum input size. */
  readonly belowMinInputBytes: number;
  /** Strings that already contain a Skimroom optimization marker/reference. */
  readonly alreadyOptimized: number;
}

/**
 * Content-free summary of the tool-result transformation stage for one
 * request. No tool output, optimized output, notice text, reference, header,
 * or credential is ever included.
 */
export interface ProxyTransformationRecord {
  readonly kind: "tool-results";
  readonly examinedToolResults: number;
  readonly ineligibleToolResults: IneligibleToolResultCounts;
  readonly eligibleToolResults: number;
  readonly optimizedToolResults: number;
  /** Per-result outcomes for eligible blocks, bounded and in request order. */
  readonly outcomes: readonly ToolResultOutcomeRecord[];
  /** True when `outcomes` omits additional eligible results beyond the bound. */
  readonly outcomesTruncated: boolean;
  /** Wall-clock duration of the transformation stage. */
  readonly durationMs: number;
  /** Forwarded request body size, present only when a rewrite occurred. */
  readonly requestBytesAfter?: number;
  /** Total delivered bytes saved across optimized tool results. */
  readonly bytesSaved?: number;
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
  /** True only when the forwarded request body was rewritten by Skimroom. */
  readonly transformed: boolean;
  /** Content-free candidate areas identified by the observe-only observer. */
  readonly optimizationCandidates: readonly string[];
  /**
   * Present only when live tool-result transformation is enabled and the
   * request reached the transformation stage.
   */
  readonly transformation?: ProxyTransformationRecord;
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
  readonly optimization: ProxyOptimizationStatus;
  readonly uptimeMs: number;
}
