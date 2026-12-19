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
start`/`status` CLI (ADR 0005).
- **MCP integration (merged).** Native read-only MCP server over STDIO (`retrieve_original`,
  `inspect_reference`, `storage_statistics`) sharing the durable store, the `skimroom/mcp`
  export, `skimroom mcp serve`, and agent configuration documentation (ADR 0006).

---

## IMPLEMENTED (current branch: `tool-result-optimization`; prior branch `mcp-integration`)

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
- **Live reversible Anthropic tool-result optimization (opt-in).** Separate transformation
  pipeline behind the proxy (observed content-free boundary unchanged; ADR 0007). Eligible
  plain-string `tool_result` blocks in Anthropic `user` messages (`/v1/messages` and
  `/v1/messages/count_tokens`) can be compacted with the existing `json-compaction` (lossless,
  no retention) or `log-compaction` (reversible via the shared durable store) before
  forwarding. Observe-only remains the default; opt-in via
  `--optimize-tool-results`/`optimization: { mode: "enabled", toolResults: { enabled: true, ... } }`.
  Reversible output carries a concise `[Skimroom Context Notice]` with the exact
  `skimroom://v1/<sha256>` reference and MCP `retrieve_original` guidance. Content
  preservation, idempotency, byte-identical forwarding when unchanged, storage-failure skip,
  content-free observability, CLI validation, end-to-end retrieval after proxy restart, and a
  threshold benchmark (30 tool-result fixtures, bytes only) are covered by tests and docs.
- **Documentation.** ADR 0006, ADR 0007, README agent configuration for Claude Code and Codex,
  README proxy live-optimization section and dual storage configuration, updated ARCHITECTURE,
  ROADMAP, and benchmark results.

---

## IN PROGRESS

- Nothing open. The local proxy foundation and MCP integration are merged; live reversible
  Anthropic tool-result optimization above is complete and validated on the branch, pending
  independent review and merge.

---

## NEXT (recommended)

1. **Now live: opt-in Anthropic tool-result optimization (ADR 0007).** Start with safe,
   whitelisted content (eligible `tool_result` strings) rather than whole-request JSON
   compaction; other request areas (system, tools, user text) and other providers remain
   future work with their own eligibility and preservation guarantees.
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

- **Broader proxy optimization** applying the engine to additional validated, eligible request
  content (beyond Anthropic `tool_result` strings) and other providers, preserving streaming,
  tool calls, and auth headers; fail-safe, never silent.
- **Anthropic token measurement option** (for example an explicit opt-in remote counting
  integration) if a verified measurement is needed; no token savings are claimed today.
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
