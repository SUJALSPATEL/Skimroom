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

## IMPLEMENTED (current branch: `durable-content-storage`)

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
- **Hardened reversible log compaction.** `log-compaction` `1.1.0` uses conservative,
  field-aware normalization of volatile fields only (timestamps, timing keys, correlation ids,
  addresses). Severity, status codes, exit codes, counters, diagnostic identifiers, and stack
  frames are preserved, and diagnostic/failure lines break runs. The exact original is retained.
- **SDK convenience API.** `createSkimroom` for optimizing and retrieving originals from one
  instance, with explicit storage configuration (a `ContentStore` or
  `{ durable: { directory } }`); nothing persists without it. Plus a top-level `optimize` that
  delegates to it.
- **Benchmark and docs.** Byte-reduction benchmark plus storage latency/dedup/recovery
  measurements (no token claims), ADR 0002 and ADR 0003, updated ARCHITECTURE and README.

---

## IN PROGRESS

- Nothing open. The reversible optimization and durable storage work above is complete and
  validated on the branch, pending review and merge.

---

## NEXT (recommended)

1. **Index scaling for large durable stores.** The durable index is rewritten atomically on
   every mutation, which is the dominant write cost. Measure at higher entry counts and
   consider a segmented or log-structured index if profiling shows it matters.
2. **Log-compaction coverage.** Additional fixtures (JSON-formatted logs, multi-line stack
   traces, CRLF line endings, very large inputs) and a documented normalization policy.
   Consider collapsing across non-adjacent-safe windows only if it can be proven non-reordering.
3. **Real token estimator(s).** Evaluate a tokenizer with evidence about coverage, accuracy,
   license, and maintenance before shipping a default. Until then, keep bytes and tokens
   strictly separate in all reporting.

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
