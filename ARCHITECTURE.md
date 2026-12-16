# Skimroom Architecture

## Document Status

This document describes the intended system for Skimroom and records what is actually
implemented. It distinguishes planned work from code that exists; a capability is marked
**IMPLEMENTED** only when the repository contains the code and tests for it.

Skimroom is an open-source, local-first AI agent context optimization runtime. Its goal is to
reduce avoidable LLM-visible tokens while keeping optimization decisions deterministic,
inspectable, and measurable. Skimroom is an optimization engine with interfaces - not merely
a text compressor, an HTML-to-Markdown converter, a proxy, or a cache.

M1 established the runtime foundation: the package, typed contracts, the engine, and one real
strategy. The **reversible context optimization** work (this revision) makes the engine
asynchronous, adds a content store, and adds log compaction as the first reversible strategy,
so information-dropping optimizations are safe. Every other surface described here is
**PLANNED**.

---

## 1. Goals

- Reduce avoidable LLM-visible input tokens.
- Eliminate repeated processing and transfer of tool outputs, documents, webpages, and session context.
- Preserve or improve answer quality while making optimization outcomes explainable.
- Operate locally by default and keep provider traffic under the user's control.
- Support OpenAI-compatible, Anthropic, and Google provider protocols (planned).
- Provide consistent behavior across CLI, proxy, SDK, MCP, and dashboard surfaces via one engine.
- Make optimization strategies modular, replaceable, measurable, and independently testable.
- Preserve provider prompt caching by keeping stable prefixes stable (planned).
- Keep original content retrievable from reversible optimization operations (**IMPLEMENTED**).
- Keep token reduction claims distinct from cost, network, or quality claims.

---

## 2. Runtime Architecture Decision

**TypeScript/Node.js is the primary runtime and the only implementation of the optimization
engine.** The full decision record, trade-offs, and rejected alternatives are in
[ADR 0001](docs/adr/0001-typescript-first-runtime.md). Summary:

| Decision                                  | Rationale                                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| TypeScript/Node.js primary runtime        | Skimroom's users work in Node/TypeScript agent ecosystems; npm is the natural distribution channel.                      |
| npm is the primary distribution mechanism | One install, no secondary runtime; shipped as compiled ESM with types and a `skimroom` binary.                           |
| Node.js built-ins first                   | JSON, bytes, hashing, and process control are native; dependencies need a measured reason.                               |
| Rust deferred                             | Only introduced when profiling demonstrates a real hotspot, as an optional Node-API addon behind a TypeScript interface. |
| Python deferred                           | Only reintroduced when a concrete ML or integration requirement justifies a second runtime.                              |
| No monorepo                               | Single package with internal module boundaries until an independent publication or build boundary exists.                |

The optimization engine is a plain library. Every interface (CLI now; SDK, proxy, MCP,
dashboard later) is a thin consumer of the same engine; none may reimplement optimization.

**Consequence to state plainly:** there is no Python runtime and no Rust component in this
repository. Earlier revisions of this document proposed them; that proposal is superseded.

---

## 3. Product Surfaces and Status

### A. CLI - IMPLEMENTED (minimal)

The `skimroom` binary shares the engine with the library API. It currently supports version
and help output only. It owns no optimization logic of its own; when commands are added they
delegate to the engine.

Planned commands: setup, `doctor`, `wrap`/`unwrap` agents, proxy lifecycle, dashboard,
statistics, cache inspection, MCP installation, benchmarks, policy management.

**Status: IMPLEMENTED (minimal) / PLANNED (commands)**

### B. Optimization Engine - IMPLEMENTED

The engine converts a typed input into a typed result. It owns strategy selection, eligibility
checks, execution, retention bookkeeping, warning aggregation, and statistics. It has no
knowledge of CLI, HTTP, or providers. It depends on the `ContentStore` interface, not a
concrete store.

**Status: IMPLEMENTED**

### C. Content Storage and Retrieval - IMPLEMENTED

Original content is retained behind opaque, content-addressed references so information-dropping
strategies stay reversible. `InMemoryContentStore` is the default (process-local, bounded,
LRU-evicted, optionally TTL-expiring); retrieval decodes and verifies references and reports
typed errors. Durable adapters (filesystem, SQLite) are **PLANNED** behind the same interface.
See [ADR 0002](docs/adr/0002-reversible-optimization.md).

**Status: IMPLEMENTED (in-memory) / PLANNED (durable adapters)**

### D. SDK - IMPLEMENTED (in-process convenience API)

`createSkimroom` exposes one instance that optimizes and retrieves originals with a coherent
strategy list and store. Middleware for agent frameworks and session scoping remain **PLANNED**.

**Status: IMPLEMENTED (convenience API) / PLANNED (framework middleware)**

### E. Local Proxy - PLANNED

A local, loopback-only HTTP proxy for provider-compatible requests that applies the engine to
eligible content. Design must preserve provider metadata, streaming, tool calls, and
authentication headers, and must fail safely rather than silently altering requests.

**Status: PLANNED**

### F. MCP Server - PLANNED

MCP tools wrapping the engine (optimize, retrieve, statistics). Tools validate typed inputs and
call engine APIs; they are an interface, not a second implementation.

**Status: PLANNED**

### G. Dashboard - PLANNED

A local web application for optimization analytics, request inspection, cache exploration, and
configuration. It reads recorded statistics and must not reimplement optimization.

**Status: PLANNED**

---

## 4. Initial Repository Structure

This is the actual layout. Directories are created when their first real module exists;
there are no placeholder modules for future features.

```text
skimroom/
├── src/
│   ├── cli.ts                 # minimal skimroom executable
│   ├── index.ts               # public package exports
│   ├── skimroom.ts            # createSkimroom convenience API
│   ├── engine/
│   │   ├── engine.ts          # strategy selection, eligibility, execution, retention
│   │   └── statistics.ts      # byte and character measurement helpers
│   ├── storage/
│   │   ├── content-store.ts   # ContentStore contract, references, typed errors
│   │   ├── memory-content-store.ts # in-memory, LRU/TTL content-addressed store
│   │   └── retrieval.ts       # retrieveOriginal / hasOriginal with typed errors
│   ├── strategies/
│   │   ├── strategy.ts        # OptimizationStrategy interface and retention context
│   │   ├── json-compaction.ts # lossless-in-semantics strategy
│   │   └── log-compaction.ts  # reversible log strategy
│   ├── types.ts               # public contracts
│   └── version.ts             # package version constant
├── test/
│   ├── engine.test.ts
│   ├── json-compaction.test.ts
│   ├── storage.test.ts
│   ├── retention.test.ts
│   ├── retrieval.test.ts
│   ├── log-compaction.test.ts
│   └── skimroom.test.ts
├── benchmark/
│   └── reversible.bench.ts    # byte-reduction benchmark, no token claims
├── docs/
│   ├── adr/0001-typescript-first-runtime.md
│   └── adr/0002-reversible-optimization.md
├── .github/workflows/ci.yml
├── package.json
├── tsconfig.json
├── tsconfig.build.json
├── eslint.config.js
├── vitest.config.ts
├── ARCHITECTURE.md
├── ROADMAP.md
├── CONTRIBUTING.md
└── README.md
```

---

## 5. Implemented Core Contracts

All public types live in `src/types.ts` and are exported from the package root.

### `OptimizationInput`

| Field         | Type          | Purpose                                                            |
| ------------- | ------------- | ------------------------------------------------------------------ |
| `content`     | `string`      | Explicit content. Content type is never guessed.                   |
| `contentType` | `ContentType` | `"json"` or `"log"` today; added only when a strategy supports it. |
| `id`          | `string?`     | Caller-supplied correlation identifier, echoed into the result.    |

### `OptimizationOptions`

| Field            | Type              | Purpose                                                           |
| ---------------- | ----------------- | ----------------------------------------------------------------- |
| `strategies`     | `string[]?`       | Restrict execution to named strategies. Default: all eligible.    |
| `tokenEstimator` | `TokenEstimator?` | Optional estimator; the engine never owns a tokenizer dependency. |
| `storage`        | `ContentStore?`   | Per-call store; overrides the optimizer's configured store.       |
| `retainOriginal` | `boolean?`        | Retain the exact input even if no strategy requires it.           |

### `OptimizationResult`

| Field               | Type                    | Purpose                                                         |
| ------------------- | ----------------------- | --------------------------------------------------------------- |
| `id`                | `string?`               | Echo of the input identifier.                                   |
| `contentType`       | `ContentType`           | Echo of the requested content type.                             |
| `optimizedContent`  | `string`                | The content to send onward. Equals input when nothing applied.  |
| `changed`           | `boolean`               | Whether the content actually differs.                           |
| `statistics`        | `ExecutionStatistics`   | Byte and character measurements plus per-strategy timings.      |
| `appliedStrategies` | `AppliedStrategy[]`     | Strategy metadata for every strategy that changed the content.  |
| `skippedStrategies` | `SkippedStrategy[]`     | Why each candidate strategy was not applied.                    |
| `warnings`          | `OptimizationWarning[]` | Structured, code-carrying warnings.                             |
| `tokenEstimate`     | `TokenEstimateResult?`  | Present only when a `tokenEstimator` was supplied.              |
| `originalRetained`  | `boolean`               | Whether the exact input is retrievable from the store.          |
| `originalReference` | `ContentReference?`     | Reference for the exact input, when retained.                   |
| `retainedOriginals` | `RetentionRecord[]`     | Every retention in the call: reference, bytes, scope, strategy. |

### Strategy metadata and execution statistics

- `StrategyMetadata`: `name`, `version`, `description`, `supportedContentTypes`,
  `lossless` (semantic guarantee), `reversible`, `requiresStorage`, and `qualities`.
- `StrategyQuality`: named, machine-readable properties of a transform (for example
  `preserves-json-semantics`, `byte-reversible`, `recoverable-via-reference`) so callers can
  reason about what a strategy guarantees.
- `StrategyContext`: `contentType`, `canRetain`, and `retain(content, options?)`. `retain`
  stores content and returns a `ContentReference`; it throws `StorageUnavailableError` when no
  store is configured.
- `ExecutionStatistics`: `originalBytes`, `optimizedBytes`, `originalCharacters`,
  `optimizedCharacters`, `bytesSaved`, `byteReductionRatio`, `durationMs`, and
  `strategyTimings`.
- `SkippedStrategy`: `name`, machine-readable `reason`, human-readable `message`. Reasons
  include `content-type-unsupported`, `invalid-content`, `no-optimization-benefit`, `no-change`,
  `strategy-filtered`, `storage-unavailable`, and `strategy-error`.
- `OptimizationWarning`: `code`, `message`, optional `strategy`. Codes include
  `strategy-error`, `invalid-output`, `unknown-strategy`, `token-estimator-error`,
  `storage-unavailable`, and `retention-error`.

### Content store and retention contracts

- `ContentReference`: a branded string of the form `skimroom://v1/<sha256-hex>`. Callers treat
  it as an opaque token; `parseContentReference` validates references from outside the process.
- `ContentStore`: `put`, `get`, `has`, `delete`, `clear`. Methods may return a value or a
  promise (`MaybePromise`). The engine awaits them.
- `InMemoryContentStore`: content-addressed deduplication, LRU eviction bounded by entry count
  and total bytes, per-entry and default TTL, integrity verification on read, and a
  non-mutating `has()`.
- `ContentStoreError` and subclasses carry a stable `code`: `invalid-reference`,
  `invalid-encoding`, `not-found`, `expired`, `integrity`, `limit-exceeded`.
- `RetentionRecord`: `reference`, `bytes`, `scope` (`original` or `stage`), optional `strategy`.
- `retrieveOriginal(store, reference)` returns `RetrievedOriginal` (`reference`, `content`,
  `bytes`, `digest`) or throws `OriginalRetrievalError` with code `invalid-reference`,
  `not-found`, `expired`, `integrity`, or `storage-failure`.

Byte counts are UTF-8 byte lengths, not JavaScript string lengths, so multi-byte content is
measured correctly.

### Engine behavior

1. Validate the input shape; throw `OptimizationInputError` on misuse (empty content,
   unsupported content type, an empty `strategies` selection).
2. Select candidate strategies by content type, then by the optional `strategies` allowlist.
3. Before a strategy runs, skip it if it declares `requiresStorage` and no store is configured
   (reason `storage-unavailable`), so lossy strategies never discard what they cannot retain.
4. Run each candidate in order, awaiting its outcome. A strategy returns a `StrategyOutcome`:
   - `unchanged` with a `SkipReason` when it cannot or should not act;
   - `optimized` with new content and notes when it applies.
5. A strategy that throws, rejects, or returns a malformed outcome produces a warning; the
   engine falls back to the previous content and does not fail the request. A store write that
   fails while a strategy is retaining is classified as `retention-error`, and the strategy
   does not apply, so content is never lost.
6. Every retention a strategy performs is recorded in `retainedOriginals`; retaining the exact
   input sets `originalRetained` and `originalReference`. `options.retainOriginal` forces this
   even when no strategy requires it.
7. Measurements are recomputed by the engine from the actual strings, never trusted from a
   strategy, so statistics cannot drift from the payload.
8. `appliedStrategies` contains only strategies that changed the content;
   `skippedStrategies` records every eligible strategy that did not.

The engine is asynchronous: it awaits every strategy so storage-backed strategies work without
changing call sites. `optimize()` returns `Promise<OptimizationResult>`.

Failing open on strategy errors is deliberate: a broken optimization must not break the
caller's pipeline, and the warning makes the degradation visible. Failing open never applies to
data preservation: the engine refuses to drop content it could not retain.

### Token estimation

Token counts depend on the provider's tokenizer. The engine therefore defines a
`TokenEstimator` interface (`estimate(content: string): number`) rather than bundling a
tokenizer. M1 ships no default estimator. Choosing one requires evidence about model
coverage, accuracy, license, and maintenance; byte reduction must never be reported as token
savings.

---

## 6. First Optimization Strategy: JSON Compaction

`json-compaction` (version `1.0.0`) removes insignificant whitespace from JSON documents.

- **Input contract:** content must be declared `contentType: "json"`. The engine performs no
  content sniffing.
- **Algorithm:** parse with `JSON.parse`, re-serialize with `JSON.stringify` (no indentation).
  Whitespace outside strings is insignificant in JSON, so the parsed value is unchanged.
- **Semantics:** values, key order, types, and string contents are preserved exactly as the
  JavaScript parser represents them. `123.50` may become `123.5`; that is the same JSON
  number. Large integers beyond `Number.MAX_SAFE_INTEGER` lose precision through the
  JavaScript parser - this is documented and tested, not hidden.
- **Losslessness:** lossless **in JSON semantics**, not byte-for-byte, and not reversible.
  The original whitespace is not recoverable; the strategy says so in its metadata.
- **Invalid input:** malformed JSON is never written back. The strategy returns `unchanged`
  with an `invalid-json` skip reason carrying the parser message.
- **No benefit:** if the compacted form is not smaller, the input is returned unchanged with
  a `no-optimization-benefit` skip reason.
- **No data loss:** keys with `undefined`/function values cannot exist in parsed JSON input;
  no fields are dropped by the algorithm itself.

The engine reports `originalBytes`/`optimizedBytes` and `bytesSaved` for every call. Those
are byte measurements. Token savings depend on the tokenizer and are only reported through a
caller-supplied `TokenEstimator`.

---

## 7. Reversible Optimization and Storage

`json-compaction` is safe because it discards nothing. Strategies that _do_ discard
information are made safe by retention: the dropped content is stored first, and an opaque
reference in the output points at it. Full rationale in
[ADR 0002](docs/adr/0002-reversible-optimization.md).

- **Opt-in per strategy.** `requiresStorage: true` marks a strategy that must retain to stay
  safe. Without a store, such a strategy is skipped, never run into information loss.
- **Engine-owned bookkeeping.** Strategies call `context.retain(content)`; the engine records
  each retention in `retainedOriginals` and detects when the retained content is the exact
  input, setting `originalRetained`/`originalReference`.
- **Content addressing.** References are `skimroom://v1/<sha256>`, so identical content is
  stored once and a reference is a verifiable claim about its content. Stores verify on read.
- **Retrieval.** `retrieveOriginal(store, reference)` returns the bytes or throws a typed
  `OriginalRetrievalError` for invalid, missing, expired, corrupt, or failed reads. Storage
  internals never leak into the public API.
- **Scope today.** `InMemoryContentStore` is process-local with LRU and TTL bounds. Durable
  adapters (filesystem, SQLite) are planned behind the same `ContentStore` interface.

---

## 8. Second Strategy: Log Compaction

`log-compaction` (version `1.0.0`) collapses runs of structurally identical log lines. It is
the first reversible strategy and the reference shape for information-dropping transforms.

- **Input contract:** `contentType: "log"`.
- **Algorithm:** scan consecutive lines; mask volatile tokens (UUIDs, hex addresses, numbers)
  to compare structure; a run of three or more matching lines becomes its first line, a count
  marker, and its last line.
- **Information preserved:** ordering is never rearranged; the first and last line of every
  run are kept, preserving the run's time span and boundary values; lines that look diagnostic
  (`error`, `warn`, `panic`, tracebacks, stack frames, `assert`) are never collapsed and break
  runs around them.
- **Reversibility:** the exact input is retained before returning and the output ends with a
  line naming the reference. `requiresStorage: true`; skipped without a store.
- **No bloat:** if collapsing would not be smaller than the input (common for short logs where
  the marker and reference cost more than they save), the content is returned unchanged and
  nothing is retained.

---

## 9. Benchmarks

`benchmark/reversible.bench.ts` measures byte reduction on deterministic, realistic fixtures.
It reports **bytes only** and verifies correctness as it runs (JSON semantics preserved, the
log original retrievable byte-for-byte). It makes no token claims: byte reduction is not token
reduction, and tokens require a tokenizer chosen with evidence. Run it with
`npm run benchmark`.

Representative output (one run, Node 22):

| Input                     | Original B | Optimized B | Reduction | Reversible |
| ------------------------- | ---------- | ----------- | --------- | ---------- |
| pretty JSON (500 records) | 146,852    | 91,344      | 37.8%     | no         |
| noisy log (5,000 lines)   | 390,124    | 21,141      | 94.6%     | yes        |

The log result is dominated by repeated workers/heartbeats; a log with truly distinct lines
will reduce far less, and the strategy completes near-linearly in input size.

---

## 10. Tooling Decisions

| Concern          | Choice                                        | Reason                                                                  |
| ---------------- | --------------------------------------------- | ----------------------------------------------------------------------- |
| Runtime baseline | Node.js 22 LTS and 24 LTS                     | Current maintained LTS lines; both tested in CI.                        |
| Language         | TypeScript 6.0                                | Latest stable line supported by typescript-eslint (`<6.1`).             |
| Module system    | ESM (`"type": "module"`), NodeNext resolution | Matches modern Node and lets consumers tree-shake package exports.      |
| Lint             | ESLint 10 flat config + typescript-eslint 8   | Official TypeScript-supported combination.                              |
| Format           | Prettier 3                                    | Zero-config consistency.                                                |
| Tests            | Vitest 5                                      | Native TS/ESM support, no transpile step.                               |
| Build            | `tsc` only                                    | No bundler needed for a library; the emitted ESM is the artifact.       |
| CI               | GitHub Actions                                | Build, typecheck, lint, format check, and tests on Node 22 and 24.      |
| Typecheck        | `tsc --noEmit` for src, tests, benchmark      | Tests and benchmark are typechecked too.                                |
| Benchmark runner | `tsx` (dev dependency)                        | Runs the TS benchmark directly without adding a bundler to the library. |

No runtime dependencies are used. Everything is built on the Node.js standard library; `tsx`
is a development-only runner.

---

## 11. Remaining Architectural Decisions

- Node.js minimum version to support publicly (baseline is 22; floor may be lowered only if a
  concrete consumer needs it).
- npm package name (`skimroom` vs a scope) and publication readiness checklist.
- Token estimator selection (provider/model coverage, accuracy, license, maintenance).
- Content detection design: implicit detection is deliberately unsupported; if added it
  must report confidence and never guess when uncertain.
- Strategy pipeline composition (ordering, budgets, provider-cache boundaries) as more
  strategies are added.
- Whether CPU-bound strategies need `worker_threads` offload - measure first.
- When, if ever, a Rust Node-API addon is justified by profiling.
- Durable content-store representation (filesystem, SQLite) and retention/eviction policy;
  the `ContentStore` interface is fixed, the adapters are not.
- Proxy provider protocol contract and fail-safe policy details.
- MCP transport and installation conventions.
- Dashboard framework and distribution.
- Benchmark methodology for information preservation and answer quality.

---

## 12. Planned Components

Everything below is **PLANNED** and absent from the codebase:

| Component                                   | Status                              |
| ------------------------------------------- | ----------------------------------- |
| Local proxy (provider-compatible)           | PLANNED                             |
| Framework middleware / session scoping      | PLANNED                             |
| MCP server                                  | PLANNED                             |
| Dashboard                                   | PLANNED                             |
| Agent wrappers (`wrap`/`unwrap`)            | PLANNED                             |
| Web crawling / webpage extraction           | PLANNED                             |
| Persistent caching                          | PLANNED                             |
| Exact and semantic deduplication            | PLANNED                             |
| Session-aware context reuse                 | PLANNED                             |
| Provider prompt-cache awareness             | PLANNED                             |
| Durable content stores (filesystem, SQLite) | PLANNED                             |
| Additional strategies (HTML, source code)   | PLANNED                             |
| Rust extensions                             | PLANNED (only if profiling demands) |
| Python runtime                              | DEFERRED                            |
| Hosted infrastructure, auth, multi-user     | DEFERRED                            |

---

## 13. Architecture Evolution

### Status definitions

| Status          | Meaning                                            |
| --------------- | -------------------------------------------------- |
| **PLANNED**     | Designed but not implemented                       |
| **IN PROGRESS** | Currently being implemented                        |
| **IMPLEMENTED** | Available in the codebase with code-level evidence |
| **DEFERRED**    | Intentionally postponed                            |
| **REVISED**     | Changed from an earlier documented design          |

### Document update rules

1. Update this document in the same milestone that changes architecture.
2. Reflect actual code rather than intent; link status to real files and tests.
3. Record decisions with their reasoning (and an ADR for significant ones).
4. Keep unresolved decisions explicit.
5. Never mark a capability implemented without code-level evidence.
6. Do not describe planned surfaces as available features in README or docs.
