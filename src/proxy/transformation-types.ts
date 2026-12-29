/**
 * Explicit, opt-in request transformation contracts.
 *
 * The observe-only optimization middleware (`./optimization.ts`) never sees
 * request bodies. This module is the separate, explicitly enabled path that
 * may rewrite eligible request content. It is provider-independent: adapters
 * supply the provider-specific traversal and request semantics, while the
 * pipeline owns configuration validation, storage gating, and the final
 * request-bytes decision.
 */
import type { ContentStore } from "../storage/content-store.js";
import {
  isTextStrategyName,
  TEXT_STRATEGY_NAMES,
  textStrategy,
  type TextStrategyName,
} from "../strategies/registry.js";
import type { ProxyOptimizationMiddleware } from "./optimization.js";
import type { ProxyTransformationRecord } from "./types.js";

/** Supported live transformation strategy names. */
export const TOOL_RESULT_STRATEGY_NAMES: readonly ToolResultStrategyName[] = [
  ...TEXT_STRATEGY_NAMES,
  "repeat-reference",
];

/**
 * A strategy name accepted by tool-result optimization configuration.
 * `repeat-reference` compares outputs within one request, so it is not a text
 * strategy of the registry (see `./repeat-reference.ts`).
 */
export type ToolResultStrategyName = TextStrategyName | "repeat-reference";

/**
 * Strategies used when tool-result optimization is enabled without an explicit
 * list. Newer strategies stay opt-in by name until quality evidence supports
 * making them a default.
 */
export const DEFAULT_TOOL_RESULT_STRATEGY_NAMES = [
  "json-compaction",
  "log-compaction",
] as const satisfies readonly ToolResultStrategyName[];

/** Strategies that run only when they are named explicitly. */
export const OPT_IN_TOOL_RESULT_STRATEGY_NAMES: readonly ToolResultStrategyName[] =
  TOOL_RESULT_STRATEGY_NAMES.filter(
    (name) => !(DEFAULT_TOOL_RESULT_STRATEGY_NAMES as readonly string[]).includes(name),
  );

/**
 * Whether a strategy omits or re-represents content and therefore needs a
 * content store to keep the original retrievable.
 */
export function strategyRequiresStorage(name: ToolResultStrategyName): boolean {
  return (
    !isTextStrategyName(name) || textStrategy(name).metadata.requiresStorage === true
  );
}

/**
 * Per-request input passed to a provider request transformer.
 *
 * `signal` is aborted when the client disconnects or the proxy is shutting
 * down; transform implementations should check it between strategy runs.
 */
export interface TransformationRequest {
  readonly requestId: string;
  readonly requestBytes: number;
  readonly signal: AbortSignal;
}

/**
 * Provider-and-pipeline result of transforming one request.
 *
 * `body` is either the exact original `Buffer` instance or a newly built
 * buffer; the proxy forwards `body` verbatim. `outputBytes` is the byte
 * length of the content that replaces the original tool result(s), including
 * any preserved whitespace of the surrounding body.
 *
 * Parametrized by the specific record variant (for example the Anthropic
 * `"tool-results"` shape or the OpenAI `"function-outputs"` shape) so each
 * transformer's own module sees its narrowed fields directly, without a
 * `kind` discriminant check at every call site.
 */
export type TransformationOutcome<
  Record extends ProxyTransformationRecord = ProxyTransformationRecord,
> =
  | {
      readonly kind: "transformed";
      readonly body: Buffer;
      readonly record: Record;
    }
  | {
      readonly kind: "unchanged";
      readonly record: Record;
    };

/**
 * Provider-specific request transformer invoked by the proxy when
 * transformation mode is explicitly enabled.
 *
 * `Record` only ever appears in output (return) position, so a transformer
 * bound to its specific record variant is still assignable where the proxy
 * expects the general `ProviderRequestTransformer<ProxyTransformationRecord>`.
 */
export interface ProviderRequestTransformer<
  Record extends ProxyTransformationRecord = ProxyTransformationRecord,
> {
  /** Stable identifier, for example `anthropic-tool-results`. */
  readonly id: string;
  /** Whether this transformer can operate on the given provider route id. */
  supportsRoute(routeId: string): boolean;
  /**
   * Inspect and, when eligible content exists, rewrite the request body.
   * Implementations must never throw for malformed bodies and must return the
   * original bytes unchanged whenever no transformation applies.
   */
  transform(
    body: Buffer,
    request: TransformationRequest,
  ): Promise<TransformationOutcome<Record>>;
  /**
   * Builds the record this transformer's `transform` would report had nothing
   * been examined. Used by the proxy's fail-open path when `transform` itself
   * throws unexpectedly, so the recorded `kind` always matches the active
   * provider rather than defaulting to a hardcoded shape.
   */
  emptyRecord(durationMs: number): Record;
}

/** Explicit live tool-result transformation configuration. */
export interface ToolResultTransformationOptions {
  /** Defaults to `false`; tool-result optimization is opt-in. */
  readonly enabled?: boolean;
  /**
   * Strategies allowed for live tool-result content. Defaults to
   * `DEFAULT_TOOL_RESULT_STRATEGY_NAMES`. When several apply to one piece of
   * content, the one that delivers the smallest result is used. An empty list disables
   * optimization even when `enabled` is `true`.
   */
  readonly strategies?: readonly ToolResultStrategyName[];
  /**
   * Minimum UTF-8 byte length of a tool-result string before it is eligible.
   * Defaults to `1024`, chosen from representative fixtures in
   * `benchmark/tool-result-fixtures.ts` (see `docs/benchmarks.md`).
   */
  readonly minInputBytes?: number;
  /**
   * Minimum absolute bytes the *delivered* tool-result string must save
   * (original bytes minus notice plus optimized bytes). Defaults to `128`.
   */
  readonly minSavingsBytes?: number;
  /**
   * Minimum absolute fraction `[0, 1)` of the original tool-result bytes that
   * must be saved. Defaults to `0.05`.
   */
  readonly minSavingsRatio?: number;
  /**
   * Explicit durable content store used to retain original content for
   * reversible strategies. Without a store, lossy strategies are skipped and
   * only lossless strategies (JSON compaction) can run.
   */
  readonly storage?: ContentStore;
}

/** Top-level explicit transformation configuration for the local proxy. */
export interface ProxyTransformationOptions {
  /** Defaults to `"disabled"`. Any other value must be exactly `"enabled"`. */
  readonly mode?: "disabled" | "enabled";
  readonly toolResults?: ToolResultTransformationOptions;
}

/** Validated transformation configuration used internally. */
export interface ResolvedToolResultConfig {
  readonly strategies: readonly ToolResultStrategyName[];
  readonly minInputBytes: number;
  readonly minSavingsBytes: number;
  readonly minSavingsRatio: number;
  readonly storage?: ContentStore;
}

/** Validated transformation middleware specification passed to the proxy. */
export type ResolvedTransformation =
  | { readonly mode: "disabled" }
  | {
      readonly mode: "enabled";
      readonly recordMode: "tool-results";
      readonly toolResults: ResolvedToolResultConfig;
    };

/**
 * Middleware passed through the legacy `optimization` option to enable live
 * transformation. Unlike observe-only middleware, it may only describe live
 * tool-result transformation; the proxy ignores any `observe` payload once
 * transformation is enabled.
 */
export interface ProxyTransformationMiddleware extends ProxyOptimizationMiddleware {
  readonly mode: "tool-results";
  readonly toolResults: ResolvedToolResultConfig;
}
