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
- **Local proxy foundation (merged).** Provider adapter contract and Anthropic adapter,
  loopback-only HTTP proxy transport, request/response security, transparent streaming,
  observe-only optimization boundary, content-free observability, and `skimroom proxy
start`/`status` CLI (ADR 0005). Proxy request optimization transforms are not implemented.

---

## IMPLEMENTED (current branch: `mcp-integration`)

- **MCP server (read-only STDIO retrieval).** Native MCP server built on the official
  TypeScript SDK v2 (`@modelcontextprotocol/server` `2.6.0`, `zod` `4.6.7`) over STDIO only
  (ADR 0006). Tools: `retrieve_original` (bounded UTF-8-safe paginated retrieval, 16 KiB
  default / 64 KiB max, byte offsets, exact reconstruction), `inspect_reference` (`hasOriginal`
  availability), and `storage_statistics` (optional read-only `ContentStore.statistics?()`
  implemented by both built-in stores). Reuses the existing durable content store across
  processes with explicit `--storage-dir`/`SKIMROOM_STORAGE_DIR` configuration (option
  precedence, absolute paths, no default directory). STDOUT is protocol-only; diagnostics go to
  STDERR. No filesystem-path arguments, destructive tools, content logging, or HTTP MCP
  transport.
- **MCP package boundary and CLI.** `skimroom/mcp` subpath export and `skimroom mcp serve`
  CLI with dynamic loading so the root import and ordinary CLI commands never load the MCP SDK
  or zod. Protocol-level, CLI, STDIO hygiene, package-boundary, and real cross-process
  optimize-then-retrieve tests.
- **Documentation.** ADR 0006, README agent configuration for Claude Code and Codex, and
  updated ARCHITECTURE and ROADMAP.

---

## IN PROGRESS

- Nothing open. The local proxy foundation is merged; the MCP integration above is complete
  and validated on the branch, pending independent review and merge.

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
8. **Extend the MCP surface only after real usage feedback:** for example opt-in search or
   retrieval guidance, additional read-only inspection tools, or installation helpers — keeping
   the existing read-only, bounded, STDIO-only security model unless a separate design justifies
   otherwise.

---

## UPCOMING

- **Proxy optimization transforms** applying the engine to validated, eligible request content,
  preserving streaming, tool calls, and auth headers; fail-safe, never silent.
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
