# ADR 0004: Token estimation

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

[ADR 0001](0001-typescript-first-runtime.md) established the engine as a provider-neutral library
with a synchronous `TokenEstimator` interface:

```ts
interface TokenEstimator {
  readonly name: string;
  estimate(content: string): number;
}
```

The engine reports byte statistics for every call and, since the token-estimation contracts were
hardened, a `TokenEstimateResult` only when the caller supplies an estimator. No tokenizer shipped
with the engine, deliberately: byte reduction is not token reduction, and a tokenizer has to be
chosen with evidence about model coverage, accuracy, license, maintenance, install size, and
offline behaviour.

The token-intelligence work required:

- A real, local, model-aware estimator for OpenAI-compatible models, kept out of the core engine
  and out of the root package import.
- No silent approximate mapping for models without a verified encoding. Unsupported models must
  fail with an explicit error.
- No character-heuristic fallback and no network access during tokenization.
- A counting **scope** that is honest: counting a text string does not count the tokens of an API
  request (chat framing, roles, system instructions, tool schemas, images, reasoning tokens).
- No claims about Anthropic Claude or Google Gemini token counts from an OpenAI tokenizer.

## Options considered

The candidates were evaluated against the reference Python `tiktoken` 0.12.0 (installed locally)
on all encodings and a set of plain-text fixtures, and against the OpenAI model mapping shipped
by that reference library.

### 1. `gpt-tokenizer` 4.1.2 (chosen)

- Pure JavaScript BPE tokenizer, MIT license, **zero runtime dependencies**, ESM and CJS builds,
  distributed with its rank tables so tokenization is fully offline.
- Actively maintained (published 2026-11); ships all seven encodings used here, including
  `o200k_harmony` for the `gpt-oss` models.
- Counts matched Python `tiktoken` 0.12.0 exactly on every encoding and fixture tested,
  including special-token-looking text and multilingual input, when special tokens are treated
  as ordinary text (`allowedSpecial` and `disallowedSpecial` both empty).
- Much faster than `js-tiktoken` in the measurements taken: a warm encode of ~450 KB of prose
  was ~35 ms versus ~370–530 ms, and encoder construction was milliseconds after module import
  versus ~1 s and ~150–200 MB of heap.
- Install size: ~31 MB unpacked (`node_modules/gpt-tokenizer`, 8.9 MB `esm/` plus 8.9 MB `cjs/`
  and rank data), loaded only when the tokenizer module is imported. Individual encoding modules
  are reachable through `gpt-tokenizer/encoding/<name>` subpath exports, so only the selected
  encoding's tables are loaded.
- **Risk:** its own `modelToEncodingMap` defaults an unknown model to `o200k_base`, which is
  exactly the silent approximation that must be avoided, and includes entries not present in the
  reference mapping. The integration therefore never calls `gpt-tokenizer`'s model lookup. It
  uses its own explicit, verified model table (below) and imports only the encoding modules.

### 2. `js-tiktoken` 1.0.21 (rejected)

- Pure JavaScript port of `tiktoken`, MIT license, one dependency (`base64-js`), ~22 MB unpacked.
- Correct counts on the encodings it supports (six; no `o200k_harmony`), matching Python
  `tiktoken` on test strings.
- **Rejected because:**
  - Its model mapping disagrees with the reference for `babbage-002` and `davinci-002` (it maps
    them to `r50k_base`/`p50k_base`; the reference maps both to `cl100k_base`), and it has no
    newer models such as the `gpt-5` family. A mapping that is known wrong in places cannot be
    the verified table.
  - Measured performance is an order of magnitude slower for large inputs and encoder
    construction costs ~1 s and ~150 MB of heap each time. That matters because the optimizer
    counts both the original and the optimized text on every call.
  - Last published 2025-08; slower maintenance cadence.

### 3. `tiktoken` (npm, WASM bindings) 1.0.22 (rejected)

- WASM build of the reference library, larger payload, requires initializing a WASM module, and
  offers no advantage over a zero-dependency pure-JS implementation whose counts match it.
  Typed subpath layout and bundler/edge compatibility are less predictable than a pure ESM
  module. No evidence justified the added weight.

### 4. Anthropic official token counting (not integrated)

- Anthropic's supported mechanism is the remote `messages.count_tokens` API on the Messages API.
  There is no official local Claude tokenizer package; the `@anthropic-ai/tokenizer` package is
  at 0.0.4, is not the supported mechanism, and has no verified model-to-encoding mapping.
- A remote API cannot be used inside the synchronous local `TokenEstimator`, cannot run offline,
  and would send user content to a provider. It is documented below as a potential future
  opt-in integration only. **An OpenAI encoding is never presented as a Claude count.**

### 5. Google official token counting (not integrated)

- Gemini supports `countTokens` through the `@google/genai` SDK / API (remote). No official
  local Gemini tokenizer or model-to-encoding mapping is published as an installable local
  package.
- Same conclusion as Anthropic: potential future opt-in integration only; no local mapping is
  claimed and no Gemini model is accepted by the estimator.

### 6. Embedding the tokenizer in the core or as a normal dependency (rejected)

- The engine must run with no tokenizer installed. A normal dependency would add ~31 MB to
  every installation and load path even for users who never measure tokens. The root
  `skimroom` entry therefore loads no tokenizer code (`benchmark/tokenizer.bench.ts` verifies
  that importing it loads zero tokenizer modules).

## Decision

Implement `src/tokenizers/openai.ts` as an **optional, separate package export**
(`skimroom/tokenizers/openai`), with `gpt-tokenizer` `^4.1.2` declared as an **optional peer
dependency** (and a dev dependency for tests and benchmarks).

### Loading and API

- `createOpenAITokenEstimator({ model } | { encoding })` requires exactly one of `model` or
  `encoding` (a `TypeError` otherwise). Passing neither, or both, is a configuration error.
- Importing the module loads no encoding tables. The first `createOpenAITokenEstimator` call
  for an encoding synchronously loads `gpt-tokenizer/encoding/<encoding>` with
  `createRequire(import.meta.url)` (before `estimate()` is called), caches the loaded encoder
  module per encoding in a module-level `Map`, and caches the installed `gpt-tokenizer` version
  read from its `package.json`. The `TokenEstimator` interface stays synchronous, and later
  `createOpenAITokenEstimator` calls for the same encoding reuse the cached encoder (measured at
  ~1 µs per call).
- If `gpt-tokenizer` is not installed, or an encoding module cannot be loaded, the factory throws
  `TokenizerUnavailableError` with the tokenizer name and the underlying error as `cause`. There
  is **no fallback** to character heuristics, approximate encodings, or the network.
- If the loaded module throws while tokenizing, the error is wrapped in `TokenizationError`.
- Every count is validated as a safe non-negative integer before being returned.
- `estimate(content)` tokenizes the entire string with special-token parsing disabled for both
  allowed and disallowed tokens, so text such as `<|endoftext|>` is counted as ordinary
  characters, matching Python `tiktoken`'s `encode(..., allowed_special=set(),
disallowed_special=())`. Results are deterministic for identical input and encoding, and
  tokenization runs fully offline.
- `resetTokenizerCache()` clears the module cache; it exists for tests that need a cold load and
  is not required in normal use.

### Verified model-to-encoding mappings

The mapping table is explicit and exact. Every entry is a model ID present in the reference
mapping of Python `tiktoken` 0.12.0 (`MODEL_TO_ENCODING` plus the documented dated variants of
those families); no prefix or wildcard matching is used.

| Encoding        | Models | Families included                                                                                                                                                                                                                                                       |
| --------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `o200k_base`    | 70     | `chatgpt-4o-latest`, `gpt-4o*` (including dated, mini, audio, realtime, search, transcribe, tts), `gpt-4.1*`, `gpt-4.5-preview*`, `gpt-5`, `gpt-5-2025-08-07`, `gpt-5-chat-latest`, `gpt-5-codex`, `gpt-5-mini*`, `gpt-5-nano*`, `gpt-5-pro*`, `o1*`, `o3*`, `o4-mini*` |
| `o200k_harmony` | 2      | `gpt-oss-120b`, `gpt-oss-20b`                                                                                                                                                                                                                                           |
| `cl100k_base`   | 29     | `gpt-3.5*`, `gpt-35-turbo`, `gpt-4`, `gpt-4-*`, `gpt-4-32k*`, `gpt-4-turbo*`, `babbage-002`, `davinci-002`, `text-embedding-3-*`, `text-embedding-ada-002`                                                                                                              |
| `p50k_base`     | 8      | `code-cushman-*`, `code-davinci-*`, `cushman-codex`, `davinci-codex`, `text-davinci-002/003`                                                                                                                                                                            |
| `p50k_edit`     | 2      | `code-davinci-edit-001`, `text-davinci-edit-001`                                                                                                                                                                                                                        |
| `r50k_base`     | 18     | legacy `ada`/`babbage`/`curie`/`davinci` families and `text-*-001` / `text-search-*` / `code-search-*`                                                                                                                                                                  |
| `gpt2`          | 2      | `gpt2`, `gpt-2`                                                                                                                                                                                                                                                         |

Total: 131 model IDs across 7 encodings. `SUPPORTED_MODELS` is the sorted list, and
`VERIFIED_MODEL_ENCODINGS` exposes the grouped table.

**Intentionally omitted:** entries from `gpt-tokenizer`'s own model list that are not in the
reference mapping — including prefix-style names and newer `gpt-5.x` variants — are left out
rather than guessed. They fail with `UnsupportedModelError`, which names the model and says the
model has no verified encoding and that an encoding can be chosen explicitly instead. An unknown
encoding fails with `UnsupportedEncodingError` at construction.

The explicit `encoding` form exists for callers who know the encoding of a model not in the
table. It is an explicit choice, recorded in the result metadata; it is not an approximation of a
model.

### Metadata, counting scope, and measurement contracts

- `estimate(content)` returns only the count. The estimator additionally carries `metadata`:
  `{ tokenizer: "gpt-tokenizer", tokenizerVersion, encoding, model?, scope: "plain-text" }`.
  `readTokenEstimatorMetadata` validates it.
- `name` is `openai:<model>` when a model was given, or `openai:<encoding>` otherwise.
- **Counting scope is `plain-text`.** The count covers the supplied string only. It does not
  include chat framing or message roles, system or developer instructions, tool/function
  schemas, images or other non-text modalities, reasoning tokens, or any other provider-side
  request overhead. A plain-text count is **not** a full API-request token count. This scope is
  stated in the metadata, the ADR, the README, and the benchmark output.
- `TokenEstimateResult` records `estimator`, optional `model`, `encoding`, `tokenizer`,
  `tokenizerVersion`, `scope`, `originalTokens`, `optimizedTokens`, signed `tokensSaved`
  (`originalTokens - optimizedTokens`), and signed `tokenReductionRatio` (`tokensSaved /
originalTokens`, `0` when the original has zero tokens). Negative savings are reported, never
  clamped.
- If an estimator throws, returns a non-integer, NaN, Infinity, or a negative number, the
  optimization result is still returned with the optimized content; the failure is contained as
  a `token-estimator-error` warning and `tokenEstimate` is omitted. A broken estimator cannot
  invalidate an otherwise successful optimization.
- Bytes and tokens remain separate statistics. No pricing or monetary claims are made anywhere
  in the package.
- `TokenEstimator.name` and metadata are echoed into warnings and results, so an estimator
  should keep them descriptive rather than content-bearing.

## Consequences

- **Positive:** users who need token measurement install `gpt-tokenizer` and import
  `skimroom/tokenizers/openai`; everyone else pays nothing. Counts are deterministic, offline,
  and verified against the reference implementation. Unsupported models fail loudly instead of
  silently producing plausible-looking wrong counts.
- **Positive:** the engine's `TokenEstimator` interface and synchronous `estimate` contract are
  unchanged. The asynchronous boundary is not introduced at all: loading uses `createRequire` at
  first estimator construction.
- **Cost:** `gpt-tokenizer` is ~31 MB in `node_modules`, and the first load of the popular
  `o200k_base` encoding costs ~420 ms and ~33 MB of heap (measured on Node 24, Windows 11). Both
  are one-time per process; estimators are meant to be created once and reused, and the engine
  never creates one itself. `cl100k_base` costs ~305 ms / ~17 MB; legacy encodings cost
  ~200–230 ms / ~10 MB each.
- **Cost:** tokenization is CPU-bound single-threaded JavaScript running on the caller's thread.
  On the benchmark machine a warm `o200k_base` count runs at roughly 14–24 MiB/s on prose, JSON,
  and code and ~8 MiB/s on multilingual text and multi-megabyte inputs. For very large content
  this is measurable next to optimization latency (see [benchmarks](../benchmarks.md)).
- **Limitation:** no local tokenizer is shipped for Anthropic Claude or Google Gemini. Models
  from those providers are rejected by `UnsupportedModelError`; callers must not substitute an
  OpenAI encoding for them.

## Potential future integrations (not implemented)

These are documentation only. Nothing in this package calls a provider API, authenticates to a
provider, or sends content over the network.

- **Anthropic token counting:** a future opt-in integration could call the Messages API
  `count_tokens` endpoint. It would need a separate asynchronous contract (the synchronous
  `TokenEstimator` cannot perform network I/O), explicit user consent per request or session,
  provider client configuration, privacy review of sending content, and result metadata
  identifying the provider and model. It must remain opt-in and separate from the local core.
- **Google Gemini token counting:** a future opt-in integration could call the Gemini
  `countTokens` API through `@google/genai`, with the same requirements: asynchronous, explicit
  consent, provider credentials, honest scope, and no silent use.

Until such an integration exists, no Claude or Gemini token count is claimed, estimated, or
approximated by this package.
