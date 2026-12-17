/**
 * Observe-only integration point between the local proxy and Skimroom's
 * optimization engine.
 *
 * The proxy foundation forwards provider requests without transforming them.
 * This contract receives only content-free metadata and deliberately does not
 * receive the request body, so an observer cannot silently rewrite a provider
 * request. Future optimization modes must add an explicit, validated
 * transformation stage with storage/retrieval guarantees rather than mutating
 * this path.
 */
import type { ProviderRequestMetadata } from "../providers/provider.js";
import type { Skimroom } from "../skimroom.js";
import type { ProxyOptimizationMode } from "./types.js";

/** Content-free context passed to an optimization observer. */
export interface ProxyOptimizationContext {
  readonly requestId: string;
  readonly provider: string;
  readonly routeId: string;
  readonly method: string;
  readonly requestBytes: number;
  readonly metadata: ProviderRequestMetadata;
}

/** Result of observing one request in `observe-only` mode. */
export interface ProxyOptimizationObservation {
  readonly mode: ProxyOptimizationMode;
  readonly transformed: false;
  /** Content-free candidate areas for future strategy work. */
  readonly candidates: readonly string[];
  readonly requestBytes: number;
  /** Whether a Skimroom engine instance is attached for future stages. */
  readonly engineConfigured: boolean;
}

/** Extension point for future optimization middleware. */
export interface ProxyOptimizationMiddleware {
  readonly name: string;
  readonly mode: ProxyOptimizationMode;
  /** Optional engine handle reserved for explicit future transformation stages. */
  readonly engine?: Skimroom;
  observe(
    context: ProxyOptimizationContext,
  ): ProxyOptimizationObservation | Promise<ProxyOptimizationObservation>;
}

/** Options for the built-in observe-only middleware. */
export interface ObserveOnlyOptimizationOptions {
  /**
   * Optional Skimroom instance. It is recorded as available for future
   * transformation stages and is never invoked in observe-only mode.
   */
  readonly skimroom?: Skimroom;
}

/** Identifies content areas without inspecting or retaining their content. */
function candidateAreas(metadata: ProviderRequestMetadata): readonly string[] {
  const candidates: string[] = [];
  if (metadata.hasSystem) {
    candidates.push("system");
  }
  if (metadata.messageCount > 0) {
    candidates.push("messages");
  }
  if (metadata.toolCount > 0) {
    candidates.push("tools");
  }
  return candidates;
}

/** Creates the default observe-only optimization middleware. */
export function createObserveOnlyOptimizationMiddleware(
  options: ObserveOnlyOptimizationOptions = {},
): ProxyOptimizationMiddleware {
  return {
    name: "observe-only",
    mode: "observe-only",
    ...(options.skimroom === undefined ? {} : { engine: options.skimroom }),
    observe(context) {
      return {
        mode: "observe-only",
        transformed: false,
        candidates: candidateAreas(context.metadata),
        requestBytes: context.requestBytes,
        engineConfigured: options.skimroom !== undefined,
      };
    },
  };
}

/** Stateless default middleware. */
export const defaultOptimizationMiddleware: ProxyOptimizationMiddleware =
  createObserveOnlyOptimizationMiddleware();
