# Skimroom Roadmap

This roadmap is a living document. It records what is **done**, what is **implemented** in the
current codebase, what is **actively in development**, what is **recommended next**, and what is
**upcoming** or **deferred**. A capability is marked complete only when code and tests exist; it
is never marked complete based on intent.

Status values:

- **DONE** — merged to `main` and validated.
- **IMPLEMENTED** — present in the codebase on the current branch, with tests.
- **IN PROGRESS** — actively being built.
- **NEXT** — recommended next step, not started.
- **UPCOMING** — planned, not started.
- **DEFERRED** — deliberately not on the near-term path.

---

## DONE

- **Core runtime foundation.** TypeScript/Node.js runtime decision (ADR 0001), typed
  optimization contracts, extensible engine, deterministic JSON compaction, byte statistics,
  optional token-estimation interface, minimal CLI, CI on Node 22/24.

---

## IMPLEMENTED (current branch: `token-intelligence`)

- **Reversible optimization contracts.** `OptimizationResult` reports `originalRetained`,
  `originalReference`, and `retainedOriginals`; strategies can declare `requiresStorage` and
  retain content via `StrategyContext.retain`. Engine is asynchronous and awaits strategies.
- **Content store.** `ContentStore` interface with content-addressed references
  (`skimroom://v1/<sha256>`), typed errors, and a process-local `InMemoryContentStore` with
  deduplication, LRU eviction, TTL expiry, aggregate capacity enforcement (`maxEntries`,
  `maxBytes`, `maxEntryBytes`), and integrity verification.
- **Durable content store.** `DurableContentStore` implements the same interface on the local
  filesystem (ADR 0003): atomic blob and index writes, cross-process lock with stale-lock
  recovery, persisted TTL and LRU recency, digest verification on read, symlink refusal inside
  the store, explicit `prune()` for expired entries/orphans/temp files, and typed storage
  errors. Verified by separate-process restart tests.
- **Original-content retrieval.** `retrieveOriginal` / `hasOriginal` with a typed
  `OriginalRetrievalError`; storage internals are not exposed.
- **Hardened reversible log compaction.** `log-compaction` `1.2.0` uses conservative,
  field-aware normalization of volatile fields only (timestamps, timing keys, correlation ids,
  addresses). Severity, status codes, exit codes, counters, diagnostic identifiers, named
  exception classes, and stack frames (JavaScript, Python, Go, Ruby) are preserved, and
  diagnostic/failure lines break runs. Structured JSON logs, CRLF and mixed line endings, large
  inputs, and repeated entries with meaningful numeric differences are covered by tests, and
  the normalization policy is documented in ARCHITECTURE.md. The exact original is retained.
- **SDK convenience API.** `createSkimroom` for optimizing and retrieving originals from one
  instance, with explicit storage configuration (a `ContentStore` or
  `{ durable: { directory } }`) and an optional reusable `tokenEstimator`; nothing persists
  without explicit storage configuration. Plus a top-level `optimize` that delegates to it.
- **Token measurement contracts.** `TokenEstimatorMetadata` (tokenizer, version, encoding,
  model, counting scope), `readTokenEstimatorMetadata`, and a `TokenEstimateResult` carrying
  estimator identity, model/encoding/tokenizer/version/scope, original and optimized token
  counts, signed token savings, and signed reduction ratio. Estimator output is validated;
  estimator failures are contained as `token-estimator-error` warnings without invalidating the
  optimization result; negative savings are reported, never clamped; bytes and tokens stay
  separate.
- **Optional model-aware OpenAI-compatible token estimator.** `skimroom/tokenizers/openai`
  (`createOpenAITokenEstimator`) using `gpt-tokenizer` `^4.1.2` as an optional peer dependency
  (ADR 0004): explicit `model` or `encoding`, a verified exact mapping of 131 OpenAI models
  across 7 encodings, `UnsupportedModelError` for anything unverified (no silent approximate
  mapping), lazy per-encoding encoder loading with caching, fully offline plain-text
  tokenization, no heuristic fallback, and no tokenizer loaded by the root import.
- **Token-aware optimization benchmark harness.** `benchmark/optimization.bench.ts` with 23
  deterministic JSON and log fixtures, `benchmark/harness.ts` correctness gates (JSON
  semantics, byte-exact log retrieval, preserved lines, unchanged contract, token accounting,
  determinism), and per-case bytes, tokens, signed token delta, token reduction, latency,
  retrieval overhead, retention, and correctness. Covered by `test/benchmark.test.ts`.
- **Tokenizer performance benchmark.** `benchmark/tokenizer.bench.ts` measures cold
  initialization per encoding, estimator reuse, warm throughput on prose/JSON/logs/code/
  multilingual input, large inputs up to 4 MiB, per-encoding speed, root-import isolation, and
  optimizer token-estimation overhead.
- **Durable storage scalability benchmark and finding.** `benchmark/storage-scalability.bench.ts`
  and `test/storage-scalability.test.ts` measure latency, reopen time, index size, storage size,
  and memory at 100, 1,000, and 10,000 entries. The single `index.json` grows at ~214 B/entry
  and remains adequate at the default 1,000-entry cap; index redesign is not justified by the
  measurements (ADR 0003 addendum).
- **Documentation.** ADR 0002, ADR 0003 (with scalability addendum), ADR 0004,
  `docs/benchmarks.md` (methodology and measured results), updated ARCHITECTURE, ROADMAP, and
  README.

---

## IN PROGRESS

- Nothing open. The token-intelligence work above is complete and validated on the branch,
  pending review and merge.

---

## NEXT (recommended)

1. **Additional optimization strategies with measured token results.** The benchmark harness can
   evaluate new strategies directly (for example HTML-to-text or source-code whitespace
   handling); any information-dropping strategy must be reversible via retention.
2. **Framework middleware and session scoping** built on `createSkimroom` and the durable
   store, so retained originals and references have a defined lifecycle across a session.
3. **Engine statistics recording** (per-call byte and token measurements, retention decisions)
   as the data source for the future dashboard and cache inspection; keep provider pricing out
   of it.
4. **Provider token counting as opt-in remote integrations.** Design separate, explicit,
   asynchronous integrations for Anthropic `messages.count_tokens` and Google Gemini
   `countTokens` only if users need them, with per-request or per-session consent, provider
   credentials, and clear scope metadata. The local core never calls a provider.
5. **Revisit durable storage at very large entry counts** only if a concrete use case requires
   tens of thousands of live entries with low write/recency-read latency; measurements at
   100–10,000 entries do not justify a segmented or log-structured index today.

---

## UPCOMING

- **Local proxy** (provider-compatible, loopback-only) applying the engine to eligible request
  content, preserving streaming, tool calls, and auth headers; fail-safe, never silent.
- **MCP server** exposing optimize / retrieve / statistics as tools over the engine.
- **Framework middleware** for agent frameworks, building on `createSkimroom`.
- **Dashboard** for optimization analytics, reading recorded statistics.
- **Agent wrappers** (`wrap` / `unwrap`) for Claude Code, Codex, and similar tools.
- **Additional strategies**: HTML-to-text, source-code whitespace/comment handling, tool-output
  normalization. Any that drop information must be reversible via retention.
- **Provider prompt-cache awareness** so stable prefixes stay stable.
- **Statistics recording** to feed the dashboard and cache inspection.

---

## DEFERRED

- **Semantic / embedding-based optimization.** Deferred: non-deterministic, hard to measure,
  and dependent on a second runtime or a hosted model.
- **Rust Node-API addon.** Only if profiling demonstrates a real hotspot.
- **Python runtime.** Only if a concrete ML or integration requirement justifies a second
  runtime.
- **Hosted infrastructure, multi-user auth, managed services.** Out of scope for a local-first
  tool.
- **Web crawling / browser rendering.** Separate concern from context optimization.
- **Persistent cross-session optimization cache.** The durable content store now gives original
  content a persistent home, but caching optimization _decisions_ still needs a design for
  invalidation, strategy-version coupling, and privacy.

---

## Non-goals (for now)

- Being a proxy-only or compression-only tool.
- Claiming token or cost savings without measurement.
- Silently dropping content.
- Any provider-specific integration in the core engine.
