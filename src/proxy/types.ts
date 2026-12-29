import type { ProviderErrorCategory } from "../providers/provider.js";
import type { ToolResultStrategyName } from "./transformation-types.js";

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
export type ToolResultTransformationStrategy = ToolResultStrategyName;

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
  /** Position of the text block when the result's `content` is an array. */
  readonly contentIndex?: number;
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

/**
 * Bounded counts of tool results, or of single text blocks inside an array
 * `content`, that were structurally ineligible.
 */
export interface IneligibleToolResultCounts {
  /** Blocks with `is_error: true` (failed tool results). */
  readonly failed: number;
  /** Results with no text: `content` is absent, empty, or has no text block. */
  readonly nonStringContent: number;
  /**
   * Results with an unexpected field type or a content block of unknown shape,
   * text blocks with citations or unknown fields, and unclassifiable text.
   */
  readonly unsupported: number;
  /** Eligible strings shorter than the configured minimum input size. */
  readonly belowMinInputBytes: number;
  /** Items Skimroom already optimized, or returned through `retrieve_original`. */
  readonly alreadyOptimized: number;
}

/**
 * Bounded counts of OpenAI Responses `function_call_output` items that were
 * structurally ineligible for optimization. Tracked separately from
 * `IneligibleToolResultCounts` because Responses API items have no `is_error`
 * flag and can carry an array-valued `output`, of which only arrays made up
 * entirely of `input_text` blocks are eligible.
 */
export interface IneligibleFunctionOutputCounts {
  /** Items whose `output` array is empty or has a block other than `input_text`. */
  readonly arrayOutput: number;
  /** Items with no `output` field at all. */
  readonly missingOutput: number;
  /** Items whose `output` is present but neither a string nor an array. */
  readonly nonStringOutput: number;
  /** String outputs with an unsupported or unclassifiable content shape. */
  readonly unsupported: number;
  /** Eligible strings shorter than the configured minimum input size. */
  readonly belowMinInputBytes: number;
  /** Items Skimroom already optimized, or returned through `retrieve_original`. */
  readonly alreadyOptimized: number;
}

/**
 * Content-free outcome for one eligible `function_call_output` string: the
 * item's `output`, or one block of an array-valued `output`.
 *
 * `itemIndex` identifies the item's position in the request's `input` array
 * without revealing content. `retrievalReferenceAvailable` is true only when
 * a retrieval reference was delivered to the provider; the reference itself
 * is never recorded here.
 */
export interface FunctionOutputOutcomeRecord {
  readonly itemIndex: number;
  /** Position of the `input_text` block when the item's `output` is an array. */
  readonly contentIndex?: number;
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

/**
 * Bounded counts of OpenAI Responses `custom_tool_call_output` items (or
 * their individual `input_text` blocks) that were structurally ineligible
 * for optimization. Tracked separately from `IneligibleFunctionOutputCounts`
 * because `custom_tool_call_output.output` is always an array of typed
 * blocks (never a plain string), and a single malformed or unsupported
 * block type conservatively disqualifies the whole item rather than being
 * skipped on its own.
 */
export interface IneligibleCustomToolOutputCounts {
  /** Items with no `output` field at all. */
  readonly missingOutput: number;
  /** Items whose `output` is present but not an array. */
  readonly nonArrayOutput: number;
  /**
   * Items whose `output` array contains at least one block that is not a
   * well-formed `{ type: "input_text", text: string }` block (for example a
   * multimodal/image block, or a malformed `input_text` block); the entire
   * item is left unchanged rather than guessing at partial semantics.
   */
  readonly malformedBlocks: number;
  /** Eligible `input_text` blocks shorter than the configured minimum input size. */
  readonly belowMinInputBytes: number;
  /** Items Skimroom already optimized, or returned through `retrieve_original`. */
  readonly alreadyOptimized: number;
  /** Blocks with text content that is unsupported or unclassifiable. */
  readonly unsupported: number;
}

/**
 * Content-free outcome for one eligible `input_text` block inside a
 * `custom_tool_call_output` item's `output` array.
 *
 * `itemIndex` identifies the item's position in the request's `input`
 * array; `blockIndex` identifies the block's position within that item's
 * `output` array. Neither reveals content.
 */
export interface CustomToolOutputOutcomeRecord {
  readonly itemIndex: number;
  readonly blockIndex: number;
  readonly status: "optimized" | "skipped";
  readonly strategy?: ToolResultTransformationStrategy;
  readonly originalBytes: number;
  readonly optimizedBytes?: number;
  readonly bytesSaved?: number;
  readonly skipReason?: ToolResultSkipReason;
  readonly originalRetained?: boolean;
  readonly retrievalReferenceAvailable?: boolean;
}

/**
 * Bounded counts of Gemini `functionResponse` parts, or of single text blocks
 * inside them, that were structurally ineligible for optimization. Tracked
 * separately because Gemini nests the output a level deeper
 * (`parts[].functionResponse.response`) and `response` has no fixed shape.
 */
export interface IneligibleFunctionResponseCounts {
  /** Failed responses (`error` or `isError: true`); present only when any exist. */
  readonly failed?: number;
  /** `functionResponse.response` present but with no `output` or `content` list. */
  readonly missingOutput: number;
  /** `output` is not a plain string, or `content` has no text block. */
  readonly nonStringOutput: number;
  /** Blocks or lists of unknown shape, and unclassifiable text. */
  readonly unsupported: number;
  /** Eligible strings shorter than the configured minimum input size. */
  readonly belowMinInputBytes: number;
  /** Items Skimroom already optimized, or returned through `retrieve_original`. */
  readonly alreadyOptimized: number;
}

/**
 * Content-free outcome for one eligible Gemini `functionResponse` part.
 *
 * `contentIndex`/`partIndex` identify the part's position within the
 * request's `contents` array without revealing content. `contentIndex` is the
 * position in `contents`, not in a response's own `content` list.
 */
export interface FunctionResponseOutcomeRecord {
  readonly contentIndex: number;
  readonly partIndex: number;
  /** List holding the text, when it is not the `response.output` string. */
  readonly blockList?: "content" | "parts";
  /** Position of the text within `blockList`. */
  readonly blockIndex?: number;
  readonly status: "optimized" | "skipped";
  readonly strategy?: ToolResultTransformationStrategy;
  readonly originalBytes: number;
  readonly optimizedBytes?: number;
  readonly bytesSaved?: number;
  readonly skipReason?: ToolResultSkipReason;
  readonly originalRetained?: boolean;
  readonly retrievalReferenceAvailable?: boolean;
}

/**
 * Content-free summary of one request's live transformation stage. No tool
 * output, optimized output, notice text, reference, header, or credential is
 * ever included. `kind` distinguishes the Anthropic Messages `tool_result`
 * family from the OpenAI Responses `function_call_output` family; a given
 * local proxy instance only ever produces one kind, matching its provider.
 */
export type ProxyTransformationRecord =
  | {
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
  | {
      readonly kind: "function-outputs";
      readonly examinedFunctionOutputs: number;
      readonly ineligibleFunctionOutputs: IneligibleFunctionOutputCounts;
      readonly eligibleFunctionOutputs: number;
      readonly optimizedFunctionOutputs: number;
      /**
       * Per-item/per-block outcomes for eligible `function_call_output`
       * items and `custom_tool_call_output` blocks, bounded and in request
       * order. The two outcome shapes are distinguished by the presence of
       * `blockIndex` (custom tool outputs only).
       */
      readonly outcomes: readonly (
        FunctionOutputOutcomeRecord | CustomToolOutputOutcomeRecord
      )[];
      /** True when `outcomes` omits additional eligible items beyond the bound. */
      readonly outcomesTruncated: boolean;
      /** Wall-clock duration of the transformation stage. */
      readonly durationMs: number;
      /** Forwarded request body size, present only when a rewrite occurred. */
      readonly requestBytesAfter?: number;
      /** Total delivered bytes saved across optimized function outputs. */
      readonly bytesSaved?: number;
      /** `custom_tool_call_output` items examined, present only when any were found. */
      readonly examinedCustomToolOutputs?: number;
      readonly ineligibleCustomToolOutputs?: IneligibleCustomToolOutputCounts;
      readonly eligibleCustomToolOutputs?: number;
      readonly optimizedCustomToolOutputs?: number;
    }
  | {
      readonly kind: "function-responses";
      readonly examinedFunctionResponses: number;
      readonly ineligibleFunctionResponses: IneligibleFunctionResponseCounts;
      readonly eligibleFunctionResponses: number;
      readonly optimizedFunctionResponses: number;
      /** Per-part outcomes for eligible parts, bounded and in request order. */
      readonly outcomes: readonly FunctionResponseOutcomeRecord[];
      /** True when `outcomes` omits additional eligible parts beyond the bound. */
      readonly outcomesTruncated: boolean;
      /** Wall-clock duration of the transformation stage. */
      readonly durationMs: number;
      /** Forwarded request body size, present only when a rewrite occurred. */
      readonly requestBytesAfter?: number;
      /** Total delivered bytes saved across optimized function responses. */
      readonly bytesSaved?: number;
    };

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
