# ADR 0002: Reversible optimization via content-addressed retention

- **Status:** Accepted
- **Date:** 2026-12-16
- **Milestone:** Reversible context optimization

## Context

M1 shipped one strategy, `json-compaction`, which is lossless in JSON semantics but not
byte-reversible. That was safe, but it also set a ceiling: the strategies with the largest
gains — dropping repeated log lines, summarizing arrays, removing boilerplate — are exactly
the ones that _discard_ information. If Skimroom is to promise that original content is never
permanently lost, two things must be true:

1. A strategy may discard information from the LLM-visible payload, but the discarded
   information must remain retrievable somewhere.
2. The engine must make the difference between "lossless" and "recoverable" explicit in its
   contracts, so a caller can trust a result without reading strategy internals.

The alternatives were worse:

- **Never discard anything.** This rules out the most valuable optimizations outright.
- **Truncate and hope.** This is the status quo of every naive log/tool-output compressor, and
  it silently loses the one stack trace that mattered.
- **Embed the original in the output.** For non-trivial content this defeats the purpose: the
  output stops being smaller.

## Decision

**Retain original content server-side, behind an opaque, content-addressed reference, and let
strategies opt into that capability.**

### 1. Content-addressed storage behind an interface

- A `ContentStore` interface defines `put`, `get`, `has`, `delete`, and `clear`. The engine
  depends only on this interface. The first implementation, `InMemoryContentStore`, is
  process-local; a durable filesystem adapter (`DurableContentStore`) was added later without
  touching the engine — see [ADR 0003](0003-durable-content-storage.md).
- References are derived from content: `skimroom://v1/<sha256-hex>`. Identical content always
  maps to the same reference, so retention is naturally deduplicated, and a reference is a
  verifiable claim about the content it points to.
- Stores verify the digest on read and throw `ContentIntegrityError` when stored bytes no
  longer match their reference. Corrupt entries are dropped, never served.
- Methods may be synchronous or asynchronous (`MaybePromise`). The in-memory store stays
  synchronous and cheap; the engine awaits, so an async adapter needs no engine change.

### 2. Retention is an explicit strategy capability, not a global requirement

- `StrategyMetadata.requiresStorage` marks a strategy that must retain content to stay safe.
- `StrategyContext.canRetain` and `StrategyContext.retain` give such a strategy a way to store
  content and receive a reference _before_ it returns lossy output.
- When no store is configured, a `requiresStorage` strategy is **skipped**, not run. It is
  never permitted to discard information it cannot preserve.
- Strategies that need no storage (JSON compaction) are unaffected and keep working with no
  store at all. Reversibility is opt-in per strategy.

### 3. The engine records every retention, and the result says what is recoverable

- `OptimizationResult.retainedOriginals` lists every content retention in a call, each with its
  reference, byte size, scope (`original` vs. a specific `stage`), and the strategy responsible.
- `originalRetained` / `originalReference` report whether the exact input is retrievable.
  `options.retainOriginal` retains the input even when no strategy requires it.
- A failed retention is a `retention-error` warning, and the strategy that could not retain
  does not apply, so content is never lost to a storage failure. The engine fails open on
  reviewability, never on data preservation.

### 4. Retrieval hides storage internals

- `retrieveOriginal(store, reference)` validates the reference, reads, and maps every failure
  to a typed `OriginalRetrievalError` with a stable code: `invalid-reference`, `not-found`,
  `expired`, `integrity`, `storage-failure`.
- Callers never construct or parse references; they pass back what the result gave them.

### 5. First reversible strategy: log compaction

`log-compaction` collapses runs of structurally identical log lines, masks volatile tokens so
a noisy loop is recognized as one event, keeps the first and last line of each run, never
touches lines that look diagnostic, and retains the exact input before returning. This is the
canonical shape for reversible strategies: _discard from the payload, retain the original,
reference it in the output._

## Consequences

- **Positive:** the high-gain, information-dropping strategies become safe to ship because the
  original is always one retrieval away. Reversibility is per-strategy and measurable, and the
  storage boundary is clean enough to swap in durable adapters later.
- **Positive:** the engine, not the strategy, owns measurement, retention bookkeeping, and
  error containment, so a strategy cannot silently under-report or lose content.
- **Cost:** reversible strategies need a store, so they are inert without configuration. That
  is deliberate — silent irreversibility is the failure mode we are avoiding.
- **Cost:** the in-memory store is not durable. Original content survives only as long as the
  process, or until TTL/LRU eviction. Durability requires explicitly configuring the durable
  filesystem store ([ADR 0003](0003-durable-content-storage.md)); it is never implied.
- **Cost:** retrieval is only as reliable as the store. Expiry and eviction are real and are
  reported as typed errors, not papered over.

## Rejected alternatives

- **Global "retain everything" mode.** Wastes memory/disk on content no strategy drops, and
  makes the retention boundary invisible. Per-strategy opt-in keeps the cost where the gain is.
- **Opaque random tokens as references.** Not verifiable and not deduplicated. Content
  addressing gives integrity checks and free deduplication for the cost of a hash.
- **Making the engine synchronous and storing lazily.** Storage can be I/O-bound; forcing the
  engine async once is cheaper than a synchronous/async split across every strategy.
- **Embedding originals in output.** Preserves reversibility but negates the optimization.
