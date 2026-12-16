# Skimroom Architecture

## Document Status

This document describes the intended system for Skimroom and records what is actually
implemented. It distinguishes planned work from code that exists; a capability is marked
**IMPLEMENTED** only when the repository contains the code and tests for it.

Skimroom is an open-source, local-first AI agent context optimization runtime. Its goal is to
reduce avoidable LLM-visible tokens while keeping optimization decisions deterministic,
inspectable, and measurable. Skimroom is an optimization engine with interfaces - not merely
a text compressor, an HTML-to-Markdown converter, a proxy, or a cache.

M1 (this milestone) establishes the runtime foundation: the package, typed contracts, the
engine, and one real strategy. All other surfaces described here are **PLANNED**.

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
- Keep original content retrievable from reversible optimization operations (planned).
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

### B. Optimization Engine - IMPLEMENTED (M1 scope)

The engine converts a typed input into a typed result. It owns strategy selection, eligibility
checks, execution, warning aggregation, and statistics. It has no knowledge of CLI, HTTP,
providers, or storage.

**Status: IMPLEMENTED**

### C. SDK - PLANNED

The TypeScript SDK will expose the engine with typed convenience APIs, configuration, session
scoping, and middleware for agent frameworks. It is an in-process library surface, not an
HTTP client to a separate runtime.

**Status: PLANNED**

### D. Local Proxy - PLANNED

A local, loopback-only HTTP proxy for provider-compatible requests that applies the engine to
eligible content. Design must preserve provider metadata, streaming, tool calls, and
authentication headers, and must fail safely rather than silently altering requests.

**Status: PLANNED**

### E. MCP Server - PLANNED

MCP tools wrapping the engine (optimize, retrieve, statistics). Tools validate typed inputs and
call engine APIs; they are an interface, not a second implementation.

**Status: PLANNED**

### F. Dashboard - PLANNED

A local web application for optimization analytics, request inspection, cache exploration, and
configuration. It reads recorded statistics and must not reimplement optimization.

**Status: PLANNED**

---

## 4. Initial Repository Structure

This is the actual M1 layout. Directories are created when their first real module exists;
there are no placeholder modules for future features.

```text
skimroom/
├── src/
│   ├── cli.ts               # minimal skimroom executable
│   ├── index.ts             # public package exports
│   ├── engine/
│   │   ├── engine.ts        # strategy selection, eligibility, execution
│   │   └── statistics.ts    # byte and character measurement helpers
│   ├── strategies/
│   │   ├── strategy.ts      # OptimizationStrategy interface
│   │   └── json-compaction.ts # first strategy
│   ├── types.ts             # public contracts
│   └── version.ts           # package version constant
├── test/
│   ├── engine.test.ts
│   └── json-compaction.test.ts
├── docs/
│   └── adr/0001-typescript-first-runtime.md
├── .github/workflows/ci.yml
├── package.json
├── tsconfig.json
├── tsconfig.build.json
├── eslint.config.js
├── vitest.config.ts
├── ARCHITECTURE.md
├── CONTRIBUTING.md
└── README.md
```

---

## 5. Implemented Core Contracts

All public types live in `src/types.ts` and are exported from the package root.

### `OptimizationInput`

| Field         | Type          | Purpose                                                                       |
| ------------- | ------------- | ----------------------------------------------------------------------------- |
| `content`     | `string`      | Explicit content. Content type is never guessed.                              |
| `contentType` | `ContentType` | `"json"` today; additional literal types added when a strategy supports them. |
| `id`          | `string?`     | Caller-supplied correlation identifier, echoed into the result.               |

### `OptimizationOptions`

| Field            | Type              | Purpose                                                           |
| ---------------- | ----------------- | ----------------------------------------------------------------- |
| `strategies`     | `string[]?`       | Restrict execution to named strategies. Default: all eligible.    |
| `tokenEstimator` | `TokenEstimator?` | Optional estimator; the engine never owns a tokenizer dependency. |

### `OptimizationResult`

| Field               | Type                    | Purpose                                                        |
| ------------------- | ----------------------- | -------------------------------------------------------------- |
| `id`                | `string?`               | Echo of the input identifier.                                  |
| `contentType`       | `ContentType`           | Echo of the requested content type.                            |
| `optimizedContent`  | `string`                | The content to send onward. Equals input when nothing applied. |
| `changed`           | `boolean`               | Whether the content actually differs.                          |
| `statistics`        | `ExecutionStatistics`   | Byte and character measurements plus per-strategy timings.     |
| `appliedStrategies` | `AppliedStrategy[]`     | Strategy metadata for every strategy that changed the content. |
| `skippedStrategies` | `SkippedStrategy[]`     | Why each candidate strategy was not applied.                   |
| `warnings`          | `OptimizationWarning[]` | Structured, code-carrying warnings.                            |
| `tokenEstimate`     | `TokenEstimateResult?`  | Present only when a `tokenEstimator` was supplied.             |

### Strategy metadata and execution statistics

- `StrategyMetadata`: `name`, `version`, `description`, `supportedContentTypes`,
  `lossless` (semantic guarantee), `reversible`, and `qualities`.
- `StrategyQuality`: named, machine-readable properties of a transform (for example
  `preserves-json-semantics`) so callers can reason about what a strategy guarantees.
- `ExecutionStatistics`: `originalBytes`, `optimizedBytes`, `originalCharacters`,
  `optimizedCharacters`, `bytesSaved`, `byteReductionRatio`, `durationMs`, and
  `strategyTimings`.
- `SkippedStrategy`: `name`, machine-readable `reason`, human-readable `message`.
- `OptimizationWarning`: `code`, `message`, optional `strategy`.

Byte counts are UTF-8 byte lengths, not JavaScript string lengths, so multi-byte content is
measured correctly.

### Engine behavior

1. Validate the input shape; throw `OptimizationInputError` on misuse (empty content,
   unsupported content type, an empty `strategies` selection).
2. Select candidate strategies by content type, then by the optional `strategies` allowlist.
3. Run each candidate in order. A strategy returns an `StrategyOutcome`:
   - `unchanged` with a `SkipReason` when it cannot or should not act;
   - `optimized` with new content and notes when it applies.
4. A strategy that throws or returns a malformed outcome produces a warning; the engine falls
   back to the previous content and does not fail the request.
5. Measurements are recomputed by the engine from the actual strings, never trusted from a
   strategy, so statistics cannot drift from the payload.
6. `appliedStrategies` contains only strategies that changed the content;
   `skippedStrategies` records every eligible strategy that did not.

The engine is synchronous at M1: every implemented strategy is deterministic, CPU-bound and
has no I/O. `optimize()` returns `OptimizationResult`, so `await optimize(...)` works at the
call site and remains valid if a future strategy needs asynchronous work.

Failing open on strategy errors is deliberate: a broken optimization must not break the
caller's pipeline, and the warning makes the degradation visible.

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

## 7. Tooling Decisions

| Concern          | Choice                                        | Reason                                                             |
| ---------------- | --------------------------------------------- | ------------------------------------------------------------------ |
| Runtime baseline | Node.js 22 LTS and 24 LTS                     | Current maintained LTS lines; both tested in CI.                   |
| Language         | TypeScript 6.0                                | Latest stable line supported by typescript-eslint (`<6.1`).        |
| Module system    | ESM (`"type": "module"`), NodeNext resolution | Matches modern Node and lets consumers tree-shake package exports. |
| Lint             | ESLint 10 flat config + typescript-eslint 8   | Official TypeScript-supported combination.                         |
| Format           | Prettier 3                                    | Zero-config consistency.                                           |
| Tests            | Vitest 5                                      | Native TS/ESM support, no transpile step.                          |
| Build            | `tsc` only                                    | No bundler needed for a library; the emitted ESM is the artifact.  |
| CI               | GitHub Actions                                | Build, typecheck, lint, format check, and tests on Node 22 and 24. |
| Typecheck        | `tsc --noEmit` for src and tests              | Tests are typechecked too.                                         |

No runtime dependencies are used in M1. Everything is built on the Node.js standard library.

---

## 8. Remaining Architectural Decisions

- Node.js minimum version to support publicly (baseline is 22; floor may be lowered only if a
  concrete consumer needs it).
- npm package name (`skimroom` vs a scope) and publication readiness checklist.
- Token estimator selection (provider/model coverage, accuracy, license, maintenance).
- Content detection design: implicit detection is deliberately unsupported in M1; if added it
  must report confidence and never guess when uncertain.
- Strategy pipeline composition (ordering, budgets, provider-cache boundaries) when a second
  strategy exists.
- Whether CPU-bound strategies need `worker_threads` offload - measure first.
- When, if ever, a Rust Node-API addon is justified by profiling.
- Reversible storage representation and retention policy.
- Proxy provider protocol contract and fail-safe policy details.
- MCP transport and installation conventions.
- Dashboard framework and distribution.
- Benchmark methodology for information preservation and answer quality.

---

## 9. Planned Components

Everything below is **PLANNED** and absent from the M1 codebase:

| Component                                       | Status                              |
| ----------------------------------------------- | ----------------------------------- |
| Local proxy (provider-compatible)               | PLANNED                             |
| TypeScript SDK surface / framework middleware   | PLANNED                             |
| MCP server                                      | PLANNED                             |
| Dashboard                                       | PLANNED                             |
| Agent wrappers (`wrap`/`unwrap`)                | PLANNED                             |
| Web crawling / webpage extraction               | PLANNED                             |
| Persistent caching                              | PLANNED                             |
| Exact and semantic deduplication                | PLANNED                             |
| Session-aware context reuse                     | PLANNED                             |
| Provider prompt-cache awareness                 | PLANNED                             |
| Reversible optimization records and retrieval   | PLANNED                             |
| Additional strategies (HTML, logs, source code) | PLANNED                             |
| Rust extensions                                 | PLANNED (only if profiling demands) |
| Python runtime                                  | DEFERRED                            |
| Hosted infrastructure, auth, multi-user         | DEFERRED                            |

---

## 10. Architecture Evolution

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
