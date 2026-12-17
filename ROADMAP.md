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
- **Reversible optimization and durable storage (merged).** Async engine, content-addressed
  `ContentStore` contract with in-memory and durable filesystem stores (ADR 0002, ADR 0003),
  hardened reversible `log-compaction` `1.2.0`, `retrieveOriginal`/`hasOriginal`,
  `createSkimroom` SDK, and typed retention/retrieval errors.
- **Token intelligence (merged).** Token-measurement contracts, optional OpenAI-compatible
  token estimator behind `skimroom/tokenizers/openai` (ADR 0004), token-aware optimization
  benchmark harness, tokenizer and durable-storage scalability benchmarks and findings.

---

## IMPLEMENTED (current branch: `local-proxy`)

- **Provider adapter contract and Anthropic adapter.** `ProviderAdapter` boundary for routes,
  validation, metadata extraction, sanitized headers, provider-shaped errors, and error
  categorization. The Anthropic adapter supports `POST /v1/messages` and
  `POST /v1/messages/count_tokens`, preserves model IDs, original bodies, query strings,
  provider headers, and error responses, and rejects unsupported routes without contacting
  upstream.
- **Local HTTP proxy transport.** Native `node:http`/`node:https` (no runtime dependencies),
  loopback-only binding (`127.0.0.1` default, ephemeral port support), actual listening
  address, typed configuration/startup errors, graceful drain and forced shutdown, request-size
  limits, receive and upstream timeouts, concurrent requests, and no automatic retries.
- **Request and response security.** Trusted upstream origin from configuration only, origin-form
  target enforcement with absolute-form/scheme-relative/backslash/dot-segment rejection,
  hop-by-hop and forwarding-header stripping, response header sanitization, content-free error
  redaction, and local JSON errors for unsupported routes or methods.
- **Transparent streaming.** Unparsed, re-serialization-free piping of upstream responses
  (including SSE) with exact byte preservation across fragmented/empty chunks, incremental
  first-byte delivery, backpressure, client-disconnect propagation, upstream-abort handling,
  and inactivity timeouts.
- **Observe-only optimization integration.** Content-free `ProxyOptimizationMiddleware`
  boundary with candidate reporting (`system`, `messages`, `tools`), `transformed: false`,
  optional attached engine that is never invoked, and isolated middleware failures. No live
  request transforms are implemented.
- **Content-free observability.** Bounded in-memory record ring buffer or disable switch,
  per-request metadata, sizes, timings, status/error categories, request correlation header,
  and internal loopback `GET /__skimroom/status` endpoint; no prompts, responses, headers,
  query strings, or API keys.
- **Proxy CLI.** `skimroom proxy start` (foreground, runtime diagnostics banner, graceful
  `SIGINT`/`SIGTERM`) and `skimroom proxy status` (loopback-only probe). No daemon mode and no
  agent wrappers.
- **Documentation.** ADR 0005, updated ARCHITECTURE, ROADMAP, and README.

---

## IN PROGRESS

- Nothing open. The local-proxy foundation above is complete and validated on the branch,
  pending review and merge.

---

## NEXT (recommended)

1. **Design validated proxy optimization transforms** behind the observe-only middleware
   boundary: provider-specific, reversible (retention-backed), measurable, opt-in, and
   fail-safe. Start with safe, whitelisted content (for example eligible tool results) rather
   than whole-request JSON compaction.
2. **Additional optimization strategies with measured token results.** The benchmark harness can
   evaluate new strategies directly (for example HTML-to-text or source-code whitespace
   handling); any information-dropping strategy must be reversible via retention.
3. **Additional provider adapters** (OpenAI, Google) implementing the `ProviderAdapter`
   contract without transport changes.
4. **Framework middleware and session scoping** built on `createSkimroom` and the durable
   store, so retained originals and references have a defined lifecycle across a session.
5. **Engine statistics recording** (per-call byte and token measurements, retention decisions)
   as the data source for the future dashboard and cache inspection; keep provider pricing out
   of it.
6. **Provider token counting as opt-in remote integrations.** Design separate, explicit,
   asynchronous integrations for Anthropic `messages.count_tokens` and Google Gemini
   `countTokens` only if users need them, with per-request or per-session consent, provider
   credentials, and clear scope metadata. The local core never calls a provider.
7. **Revisit durable storage at very large entry counts** only if a concrete use case requires
   tens of thousands of live entries with low write/recency-read latency; measurements at
   100–10,000 entries do not justify a segmented or log-structured index today.

---

## UPCOMING

- **Proxy optimization transforms** applying the engine to validated, eligible request content,
  preserving streaming, tool calls, and auth headers; fail-safe, never silent.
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
