/**
 * Optional, local, model-aware token estimation for OpenAI-compatible models.
 *
 * This module is intentionally separate from the root `skimroom` entry point:
 * importing the root entry point loads no tokenizer code or rank tables. Load
 * this module only when token measurement is needed.
 *
 * Counting scope is **plain text**: the tokenizer encodes the supplied string
 * only. It does not account for chat framing, roles, system instructions, tool
 * schemas, images, reasoning tokens, or any other provider-side request
 * overhead. A plain-text token count is not a full API-request token count.
 *
 * The tokenizer implementation is `gpt-tokenizer`, a pure-JavaScript BPE
 * tokenizer whose counts match the reference `tiktoken` implementation. It is
 * an optional peer dependency: the module fails with an explicit
 * `TokenizerUnavailableError` when it is not installed, and never falls back to
 * character heuristics or network lookups.
 *
 * See `docs/adr/0004-token-estimation.md` for the selection rationale and
 * `docs/benchmarks.md` for measured results.
 */

import { createRequire } from "node:module";

import type {
  TokenCountingScope,
  TokenEstimatorMetadata,
  TokenEstimatorWithMetadata,
} from "../types.js";

/** Encodings this module can tokenize with. */
export const SUPPORTED_ENCODINGS = [
  "o200k_base",
  "o200k_harmony",
  "cl100k_base",
  "p50k_base",
  "p50k_edit",
  "r50k_base",
  "gpt2",
] as const;

/** An encoding name supported by {@link createOpenAITokenEstimator}. */
export type SupportedEncoding = (typeof SUPPORTED_ENCODINGS)[number];

/** An OpenAI model id with a verified encoding mapping. */
export type VerifiedOpenAIModel =
  (typeof VERIFIED_MODEL_ENCODINGS)[SupportedEncoding][number];

/**
 * Verified model-to-encoding mappings.
 *
 * Entries come from the `gpt-tokenizer` model table and the reference Python
 * `tiktoken` 0.12.0 library. Only models present in that reference table are
 * included. Newer `gpt-tokenizer` entries without a reference mapping (including
 * the prefix-style names and the newer `gpt-5.x` family) are intentionally
 * omitted rather than guessed, so they fail with an explicit unsupported-model
 * error.
 */
export const VERIFIED_MODEL_ENCODINGS = {
  o200k_base: [
    "chatgpt-4o-latest",
    "gpt-4.1",
    "gpt-4.1-2025-04-14",
    "gpt-4.1-mini",
    "gpt-4.1-mini-2025-04-14",
    "gpt-4.1-nano",
    "gpt-4.1-nano-2025-04-14",
    "gpt-4.5-preview",
    "gpt-4.5-preview-2025-02-27",
    "gpt-4o",
    "gpt-4o-2024-05-13",
    "gpt-4o-2024-08-06",
    "gpt-4o-2024-11-20",
    "gpt-4o-audio-preview",
    "gpt-4o-audio-preview-2024-10-01",
    "gpt-4o-audio-preview-2024-12-17",
    "gpt-4o-audio-preview-2025-06-03",
    "gpt-4o-mini",
    "gpt-4o-mini-2024-07-18",
    "gpt-4o-mini-audio-preview",
    "gpt-4o-mini-audio-preview-2024-12-17",
    "gpt-4o-mini-realtime-preview",
    "gpt-4o-mini-realtime-preview-2024-12-17",
    "gpt-4o-mini-search-preview",
    "gpt-4o-mini-search-preview-2025-03-11",
    "gpt-4o-mini-transcribe",
    "gpt-4o-mini-transcribe-2025-03-20",
    "gpt-4o-mini-transcribe-2025-12-15",
    "gpt-4o-mini-tts",
    "gpt-4o-mini-tts-2025-03-20",
    "gpt-4o-mini-tts-2025-12-15",
    "gpt-4o-realtime",
    "gpt-4o-realtime-preview",
    "gpt-4o-realtime-preview-2024-10-01",
    "gpt-4o-realtime-preview-2024-12-17",
    "gpt-4o-realtime-preview-2025-06-03",
    "gpt-4o-search-preview",
    "gpt-4o-search-preview-2025-03-11",
    "gpt-4o-transcribe",
    "gpt-4o-transcribe-diarize",
    "gpt-5",
    "gpt-5-2025-08-07",
    "gpt-5-chat-latest",
    "gpt-5-codex",
    "gpt-5-mini",
    "gpt-5-mini-2025-08-07",
    "gpt-5-nano",
    "gpt-5-nano-2025-08-07",
    "gpt-5-pro",
    "gpt-5-pro-2025-10-06",
    "o1",
    "o1-2024-12-17",
    "o1-mini",
    "o1-mini-2024-09-12",
    "o1-preview",
    "o1-preview-2024-09-12",
    "o1-pro",
    "o1-pro-2025-03-19",
    "o3",
    "o3-2025-04-16",
    "o3-deep-research",
    "o3-deep-research-2025-06-26",
    "o3-mini",
    "o3-mini-2025-01-31",
    "o3-pro",
    "o3-pro-2025-06-10",
    "o4-mini",
    "o4-mini-2025-04-16",
    "o4-mini-deep-research",
    "o4-mini-deep-research-2025-06-26",
  ],
  o200k_harmony: ["gpt-oss-120b", "gpt-oss-20b"],
  cl100k_base: [
    "babbage-002",
    "davinci-002",
    "gpt-3.5",
    "gpt-3.5-turbo",
    "gpt-3.5-turbo-0125",
    "gpt-3.5-turbo-0301",
    "gpt-3.5-turbo-0613",
    "gpt-3.5-turbo-1106",
    "gpt-3.5-turbo-16k",
    "gpt-3.5-turbo-16k-0613",
    "gpt-3.5-turbo-instruct",
    "gpt-3.5-turbo-instruct-0914",
    "gpt-35-turbo",
    "gpt-4",
    "gpt-4-0125-preview",
    "gpt-4-0314",
    "gpt-4-0613",
    "gpt-4-1106-preview",
    "gpt-4-1106-vision-preview",
    "gpt-4-32k",
    "gpt-4-32k-0314",
    "gpt-4-32k-0613",
    "gpt-4-turbo",
    "gpt-4-turbo-2024-04-09",
    "gpt-4-turbo-preview",
    "gpt-4-vision-preview",
    "text-embedding-3-large",
    "text-embedding-3-small",
    "text-embedding-ada-002",
  ],
  p50k_base: [
    "code-cushman-001",
    "code-cushman-002",
    "code-davinci-001",
    "code-davinci-002",
    "cushman-codex",
    "davinci-codex",
    "text-davinci-002",
    "text-davinci-003",
  ],
  p50k_edit: ["code-davinci-edit-001", "text-davinci-edit-001"],
  r50k_base: [
    "ada",
    "babbage",
    "code-search-ada-code-001",
    "code-search-babbage-code-001",
    "curie",
    "davinci",
    "text-ada-001",
    "text-babbage-001",
    "text-curie-001",
    "text-davinci-001",
    "text-search-ada-doc-001",
    "text-search-babbage-doc-001",
    "text-search-curie-doc-001",
    "text-search-davinci-doc-001",
    "text-similarity-ada-001",
    "text-similarity-babbage-001",
    "text-similarity-curie-001",
    "text-similarity-davinci-001",
  ],
  gpt2: ["gpt2", "gpt-2"],
} as const;

const MODEL_TO_ENCODING = new Map<string, SupportedEncoding>();
for (const encoding of SUPPORTED_ENCODINGS) {
  for (const model of VERIFIED_MODEL_ENCODINGS[encoding]) {
    MODEL_TO_ENCODING.set(model, encoding);
  }
}

/** All verified model ids, sorted. */
export const SUPPORTED_MODELS: readonly string[] = [...MODEL_TO_ENCODING.keys()].sort();

/** Raised when a model has no verified encoding mapping. */
export class UnsupportedModelError extends Error {
  override readonly name = "UnsupportedModelError";

  constructor(readonly model: string) {
    super(
      `Model "${model}" has no verified local tokenizer mapping. ` +
        `Supported models: ${String(SUPPORTED_MODELS.length)} OpenAI models ` +
        `(see SUPPORTED_MODELS). Configure an explicit encoding instead if you know which one applies.`,
    );
  }
}

/** Raised when an encoding value is not supported. */
export class UnsupportedEncodingError extends Error {
  override readonly name = "UnsupportedEncodingError";

  constructor(readonly encoding: string) {
    super(
      `Encoding "${encoding}" is not supported. ` +
        `Supported encodings: ${SUPPORTED_ENCODINGS.join(", ")}.`,
    );
  }
}

/**
 * Raised when the optional `gpt-tokenizer` package is not installed.
 *
 * No heuristic or network fallback is attempted; callers install the optional
 * peer dependency or supply their own `TokenEstimator`.
 */
export class TokenizerUnavailableError extends Error {
  override readonly name = "TokenizerUnavailableError";

  constructor(
    readonly tokenizer: string,
    options?: { cause?: unknown },
  ) {
    super(
      `Tokenizer "${tokenizer}" is not installed. Install the optional dependency ` +
        `"gpt-tokenizer" (npm install gpt-tokenizer) to use the OpenAI-compatible token estimator.`,
      options,
    );
  }
}

/** Raised when the tokenizer fails while counting content. */
export class TokenizationError extends Error {
  override readonly name = "TokenizationError";

  constructor(
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
  }
}

/** Minimal surface of a loaded encoding module. */
interface EncodingModule {
  countTokens: (
    text: string,
    options?: { allowedSpecial?: Set<string>; disallowedSpecial?: Set<string> },
  ) => number;
}

/** Options for {@link createOpenAITokenEstimator}. */
export interface OpenAITokenEstimatorOptions {
  /**
   * Model id; resolved through the verified mapping table. Supply exactly one
   * of `model` or `encoding`.
   */
  readonly model?: VerifiedOpenAIModel | (string & {});
  /** Explicit encoding; bypasses model resolution. Supply exactly one of `model` or `encoding`. */
  readonly encoding?: SupportedEncoding | (string & {});
}

/** The estimator returned by {@link createOpenAITokenEstimator}. */
export interface OpenAITokenEstimator extends TokenEstimatorWithMetadata {
  readonly metadata: TokenEstimatorMetadata & {
    readonly tokenizer: "gpt-tokenizer";
    readonly scope: TokenCountingScope;
    readonly encoding: SupportedEncoding;
    readonly model?: string;
  };
}

interface LoadedEncoding {
  readonly countTokens: EncodingModule["countTokens"];
  readonly version: string;
}

const require = createRequire(import.meta.url);

/** Loaded encodings, keyed by encoding name. */
const loadedEncodings = new Map<SupportedEncoding, LoadedEncoding>();
let cachedVersion: string | undefined;

function readTokenizerVersion(): string {
  if (cachedVersion !== undefined) {
    return cachedVersion;
  }
  try {
    const pkg: unknown = require("gpt-tokenizer/package.json");
    if (
      typeof pkg === "object" &&
      pkg !== null &&
      typeof (pkg as { version?: unknown }).version === "string"
    ) {
      cachedVersion = (pkg as { version: string }).version;
      return cachedVersion;
    }
  } catch {
    // Handled below.
  }
  throw new TokenizerUnavailableError("gpt-tokenizer");
}

function loadEncoding(encoding: SupportedEncoding): LoadedEncoding {
  const cached = loadedEncodings.get(encoding);
  if (cached !== undefined) {
    return cached;
  }

  let module: unknown;
  try {
    module = require(`gpt-tokenizer/encoding/${encoding}`);
  } catch (error) {
    throw new TokenizerUnavailableError("gpt-tokenizer", { cause: error });
  }
  if (
    typeof module !== "object" ||
    module === null ||
    typeof (module as { countTokens?: unknown }).countTokens !== "function"
  ) {
    throw new TokenizationError(
      `Loaded tokenizer module for encoding "${encoding}" does not expose countTokens`,
    );
  }

  const loaded: LoadedEncoding = {
    countTokens: (module as EncodingModule).countTokens,
    version: readTokenizerVersion(),
  };
  loadedEncodings.set(encoding, loaded);
  return loaded;
}

/**
 * Plain-text options: special-token-looking sequences are tokenized as
 * ordinary text, not as control tokens, so counting never throws on content
 * such as code or prompt transcripts containing `<|endoftext|>`.
 */
const PLAIN_TEXT_OPTIONS = {
  allowedSpecial: new Set<string>(),
  disallowedSpecial: new Set<string>(),
};

function isSupportedEncoding(value: string): value is SupportedEncoding {
  return (SUPPORTED_ENCODINGS as readonly string[]).includes(value);
}

function resolveEncoding(options: OpenAITokenEstimatorOptions): {
  encoding: SupportedEncoding;
  model?: string;
} {
  const model = options.model;
  const encoding = options.encoding;
  if (model !== undefined && encoding !== undefined) {
    throw new TypeError(
      "createOpenAITokenEstimator accepts either `model` or `encoding`, not both",
    );
  }
  if (model !== undefined) {
    const mapped = MODEL_TO_ENCODING.get(model);
    if (mapped === undefined) {
      throw new UnsupportedModelError(model);
    }
    return { encoding: mapped, model };
  }

  if (encoding === undefined) {
    throw new TypeError(
      "createOpenAITokenEstimator requires an explicit `model` or `encoding` option",
    );
  }
  if (!isSupportedEncoding(encoding)) {
    throw new UnsupportedEncodingError(encoding);
  }
  return { encoding };
}

/**
 * Creates a local, model-aware token estimator.
 *
 * Supply exactly one of `model` (resolved through the verified mapping table)
 * or `encoding` (used as given). Unknown models and encodings fail immediately
 * with `UnsupportedModelError` / `UnsupportedEncodingError`; nothing is mapped
 * to an approximate encoding.
 *
 * Encoders are loaded once and reused across estimators and calls. Loading is
 * synchronous and offline: rank tables are bundled with the dependency and no
 * network request is made.
 *
 * @example
 * ```ts
 * const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
 * estimator.estimate("hello world"); // 2
 * estimator.metadata.encoding; // "o200k_base"
 * ```
 */
export function createOpenAITokenEstimator(
  options: OpenAITokenEstimatorOptions,
): OpenAITokenEstimator {
  const resolved = resolveEncoding(options);
  const loaded = loadEncoding(resolved.encoding);
  const metadata = {
    tokenizer: "gpt-tokenizer" as const,
    tokenizerVersion: loaded.version,
    encoding: resolved.encoding,
    ...(resolved.model === undefined ? {} : { model: resolved.model }),
    scope: "plain-text" as const,
  };

  return {
    name:
      resolved.model === undefined
        ? `openai:${resolved.encoding}`
        : `openai:${resolved.model}`,
    metadata,
    estimate(content: string): number {
      if (typeof content !== "string") {
        throw new TypeError("Token estimator input must be a string");
      }
      try {
        const count = loaded.countTokens(content, PLAIN_TEXT_OPTIONS);
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new TokenizationError(
            `Tokenizer returned an invalid token count: ${String(count)}`,
          );
        }
        return count;
      } catch (error) {
        if (error instanceof TokenizationError) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new TokenizationError(`Tokenization failed: ${message}`, error);
      }
    },
  };
}

/** Clears cached encoding modules and version. Primarily for tests. */
export function resetTokenizerCache(): void {
  loadedEncodings.clear();
  cachedVersion = undefined;
}
