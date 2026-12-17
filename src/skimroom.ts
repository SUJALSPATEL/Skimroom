import { createOptimizer, type OptimizerConfig } from "./engine/engine.js";
import { logCompactionStrategy } from "./strategies/log-compaction.js";
import { jsonCompactionStrategy } from "./strategies/json-compaction.js";
import type { OptimizationStrategy } from "./strategies/strategy.js";
import type { ContentStore } from "./storage/content-store.js";
import {
  DurableContentStore,
  type DurableContentStoreOptions,
} from "./storage/durable-content-store.js";
import {
  hasOriginal,
  retrieveOriginal,
  type RetrievedOriginal,
} from "./storage/retrieval.js";
import type {
  OptimizationInput,
  OptimizationOptions,
  OptimizationResult,
  TokenEstimator,
} from "./types.js";

/** Durable storage configuration accepted by {@link createSkimroom}. */
export type SkimroomStorageOptions =
  | ContentStore
  | {
      readonly durable: DurableContentStoreOptions;
    };

/** Configuration for a {@link Skimroom} instance. */
export interface SkimroomOptions {
  /**
   * Strategies, in execution order. Defaults to the built-in strategies.
   * Pass `[]` for an instance that only validates and measures.
   */
  readonly strategies?: readonly OptimizationStrategy[];
  /**
   * Store for original content. Required for reversible strategies, which are
   * skipped when it is absent. Override per call with `options.storage`.
   *
   * Persistence is opt-in and explicit: nothing is written to disk unless you
   * pass a durable configuration, e.g.
   * `createSkimroom({ storage: { durable: { directory: "./.skimroom" } } })`
   * (or construct `new DurableContentStore({ directory })` yourself).
   */
  readonly storage?: SkimroomStorageOptions;
  /**
   * Token estimator used to measure original and optimized content. Construct
   * a model-aware estimator once (for example with
   * `createOpenAITokenEstimator` from `skimroom/tokenizers/openai`) and reuse
   * it here; it is not loaded or initialized unless supplied. Override per
   * call with `options.tokenEstimator`.
   */
  readonly tokenEstimator?: TokenEstimator;
}

function isDurableStorageOptions(
  storage: SkimroomStorageOptions,
): storage is { readonly durable: DurableContentStoreOptions } {
  return "durable" in storage;
}

/** Resolves a storage option to a concrete ContentStore (or undefined). */
function resolveStorage(
  storage: SkimroomStorageOptions | undefined,
): ContentStore | undefined {
  if (storage === undefined) {
    return undefined;
  }
  if (isDurableStorageOptions(storage)) {
    return new DurableContentStore(storage.durable);
  }
  return storage;
}

/**
 * A configured Skimroom instance.
 *
 * This is the ergonomic entry point for embedding Skimroom in an application:
 * one object that optimizes content and retrieves the originals a reversible
 * strategy retained.
 *
 * @example
 * ```ts
 * const skim = createSkimroom({ storage: new InMemoryContentStore() });
 * const result = await skim.optimize({ content: logs, contentType: "log" });
 * if (result.originalReference) {
 *   const { content } = await skim.retrieveOriginal(result.originalReference);
 * }
 * ```
 */
export interface Skimroom {
  /** Optimize content with this instance's strategies and store. */
  optimize(
    input: OptimizationInput,
    options?: OptimizationOptions,
  ): Promise<OptimizationResult>;
  /**
   * Retrieve original content by reference, using this instance's store.
   * Throws `OriginalRetrievalError` for invalid, missing, expired, or corrupt
   * references, or when the store fails.
   */
  retrieveOriginal(reference: string): Promise<RetrievedOriginal>;
  /** Whether a reference is currently retrievable through this instance. */
  hasOriginal(reference: string): Promise<boolean>;
  /** The store backing this instance, or `undefined` when none is configured. */
  readonly storage: ContentStore | undefined;
  /** The strategies this instance runs, in order. */
  readonly strategies: readonly OptimizationStrategy[];
  /** The token estimator this instance uses by default, if any. */
  readonly tokenEstimator: TokenEstimator | undefined;
}

/** Built-in strategies, in execution order. */
export const builtinStrategies: readonly OptimizationStrategy[] = [
  jsonCompactionStrategy,
  logCompactionStrategy,
];

/** Creates a configured Skimroom instance. */
export function createSkimroom(options: SkimroomOptions = {}): Skimroom {
  const strategies = options.strategies ?? builtinStrategies;
  const storage = resolveStorage(options.storage);
  const tokenEstimator = options.tokenEstimator;

  const config: OptimizerConfig = {
    ...(storage === undefined ? {} : { storage }),
    ...(tokenEstimator === undefined ? {} : { tokenEstimator }),
  };
  const optimizer = createOptimizer(strategies, config);

  return {
    optimize: (input, callOptions = {}) => optimizer(input, callOptions),
    retrieveOriginal: (reference) => {
      if (storage === undefined) {
        return Promise.reject(
          new Error(
            "This Skimroom instance has no content store; configure one to retrieve originals.",
          ),
        );
      }
      return retrieveOriginal(storage, reference);
    },
    hasOriginal: (reference) =>
      storage === undefined ? Promise.resolve(false) : hasOriginal(storage, reference),
    storage,
    strategies,
    tokenEstimator,
  };
}
