# Skimroom Architecture

## Document Status

This document describes the intended system for Skimroom and records what is actually
implemented. It distinguishes planned work from code that exists; a capability is marked
**IMPLEMENTED** only when the repository contains the code and tests for it.

Skimroom is an open-source, local-first AI agent context optimization runtime. Its goal is to
reduce avoidable LLM-visible tokens while keeping optimization decisions deterministic,
inspectable, and measurable. Skimroom is an optimization engine with interfaces - not merely
a text compressor, an HTML-to-Markdown converter, a proxy, or a cache.

The runtime foundation includes the package, typed contracts, the engine, and one real strategy.
**Reversible context optimization** made the engine asynchronous, added a content store, and added
log compaction as the first reversible strategy so information-dropping optimizations are safe.
**Durable content storage** adds a filesystem-backed store so retained originals survive process
restarts (ADR 0003). **Token intelligence** adds hardened token-measurement contracts, an
optional model-aware OpenAI-compatible token estimator behind a dedicated package export
(ADR 0004), a repeatable token-aware optimization benchmark harness, and measured tokenizer and
durable-storage scalability benchmarks. **Local proxy foundation** adds a loopback-only HTTP
proxy with a provider adapter boundary, an Anthropic Messages API adapter, transparent
streaming, observe-only optimization integration, content-free observability, and `proxy
start`/`proxy status` CLI commands (ADR 0005). **MCP integration** adds a native read-only MCP
server over STDIO exposing retained original content retrieval, reference inspection, and
storage statistics against the shared durable store, with the `skimroom/mcp` package export
and `skimroom mcp serve` CLI command (ADR 0006). **Live tool-result optimization** adds the
first live, reversible request transformation: opt-in, explicitly configured optimization of
eligible Anthropic `tool_result` string content through a separate transformation pipeline
(distinct from the content-free observer), backed by the shared durable store and MCP
retrieval (ADR 0007). **Claude Code session orchestration** adds `skimroom wrap claude` and
read-only `skimroom doctor` diagnostics (ADR 0008). **Codex integration** adds an OpenAI
Responses API provider adapter (`POST /v1/responses`, byte-for-byte forwarding by default), a
shared `AgentAdapter` abstraction with `skimroom wrap codex` session-scoped orchestration, Codex
checks in `skimroom doctor`, and a six-combination cross-platform CI matrix (ADR 0009). **OpenAI
function-output optimization** extends the live reversible transformation pipeline from ADR 0007
to eligible `function_call_output` string outputs on OpenAI Responses API requests, reusing the
same engine, strategies, durable store, and MCP retrieval; `skimroom wrap codex
--optimize-tool-results` enables it with the exact CLI options already used for Claude Code
(ADR 0010). **Codex tool-loop verification** drove the real, installed Codex CLI through a
genuine `function_call`/`function_call_output` cycle with optimization and MCP retrieval enabled,
investigated real Codex's actual Responses API tool-call architecture (a custom `exec` "Code
Mode" tool, distinct from and more common than the `function_call_output` shape the optimizer
targets), fixed a Windows orphaned-process defect in the wrap orchestrator, and verified
ChatGPT-subscription authentication forwarding locally (ADR 0011). **Gemini integration** adds a
native Gemini API provider adapter (`generateContent`/`streamGenerateContent`, version/model
parsed from the path), a Gemini-native function-response optimizer targeting
`functionResponse.response.output` through the same shared pipeline, and `skimroom wrap gemini`
for the Gemini API-key authentication path only; Vertex AI, Google sign-in, and Gemini Code
Assist are out of scope, and the real-CLI test's results are reported honestly as unverified in
an environment without an installed Gemini CLI (ADR 0012). **Local dashboard and observability**
adds a read-only browser dashboard (`skimroom dashboard start/status/stop`) backed by a
content-free, bounded event journal derived from the existing proxy observability record and a
new optional `ContentStore.listReferences()` method; a small typed, loopback-only, paginated
local HTTP API serves it, with no mutation endpoints and no settings editor in this release.
**Codex Code-Mode custom-tool-output optimization** extends the OpenAI Responses transformer to
`custom_tool_call_output` items -- the shell/MCP execution path for models that enable Code Mode (ADR 0011) -- optimizing each well-formed `input_text` block independently while conservatively
leaving an item untouched if any block is malformed, multimodal, or of an unknown type. The cycle
from Codex's own `exec` declaration through a real MCP call to optimized delivery is verified with
Codex CLI 0.172.0; exact retrieval was checked with a separate MCP client, not through Codex (ADR 0013). Every other surface described here
is **PLANNED** or **DEFERRED**.

---

## 1. Goals

- Reduce avoidable LLM-visible input tokens.
- Eliminate repeated processing and transfer of tool outputs, documents, webpages, and session context.
- Preserve or improve answer quality while making optimization outcomes explainable.
- Operate locally by default and keep provider traffic under the user's control.
- Support the OpenAI Responses, Anthropic Messages, and Gemini `generateContent` protocols.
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

### A. CLI - IMPLEMENTED

The `skimroom` binary shares the engine and proxy with the library API. It supports `--version`,
`--help`, `proxy start` (foreground, graceful `SIGINT`/`SIGTERM` shutdown, loopback-only
`--host`, `--port`, trusted `--upstream-url`, opt-in `--optimize-tool-results` with
`--tool-result-strategies`, `--tool-result-min-bytes`, `--tool-result-min-savings-bytes`,
`--tool-result-min-savings-ratio`, and `--storage-dir`/`SKIMROOM_STORAGE_DIR`), `proxy status`
(loopback-only status probe), `mcp serve` (native MCP over STDIO,
`--storage-dir`/`SKIMROOM_STORAGE_DIR`, dynamic MCP module loading), `doctor` (read-only
diagnostics for Claude Code and Codex), `wrap claude` (session-scoped Claude Code
orchestration; ADR 0008), `wrap codex` (session-scoped Codex orchestration; ADR 0009),
`wrap gemini` (ADR 0012), and `dashboard`. It owns no optimization or transport logic of its own; commands delegate to the
library. Both `wrap` and `doctor` are dynamically imported so ordinary CLI commands never load
the agent modules.

Planned commands: setup, wrappers for other agents, daemon lifecycle, statistics,
cache inspection, MCP installation, benchmarks, policy management. There is no `unwrap`
command.

**Status: IMPLEMENTED (version/help, `proxy start`, `proxy status`, `mcp serve`, `doctor`,
`wrap claude`, `wrap codex`, `wrap gemini`, `dashboard`) / PLANNED (other commands)**

### B. Optimization Engine - IMPLEMENTED

The engine converts a typed input into a typed result. It owns strategy selection, eligibility
checks, execution, retention bookkeeping, warning aggregation, and statistics. It has no
knowledge of CLI, HTTP, or providers. It depends on the `ContentStore` interface, not a
concrete store.

**Status: IMPLEMENTED**

### C. Content Storage and Retrieval - IMPLEMENTED

Original content is retained behind opaque, content-addressed references so information-dropping
strategies stay reversible. Two adapters implement the same `ContentStore` interface:

- `InMemoryContentStore` — process-local, bounded, LRU-evicted, optionally TTL-expiring.
  The default when a store is passed explicitly; nothing is persisted.
- `DurableContentStore` — filesystem content-addressed store under an explicit directory, with
  atomic blob and index publication, a cross-process lock, persisted TTL and LRU recency, digest
  verification on read, symlink refusal inside the store, and an explicit `prune()` maintenance
  pass. Originals survive restarts while configured limits and TTL allow.

Retrieval decodes and verifies references and reports typed errors through either adapter. A
SQLite adapter is not implemented and is not planned while the filesystem adapter meets the
requirements. See [ADR 0002](docs/adr/0002-reversible-optimization.md) and
[ADR 0003](docs/adr/0003-durable-content-storage.md).

**Status: IMPLEMENTED (in-memory and durable filesystem adapters)**

### D. SDK - IMPLEMENTED (in-process convenience API)

`createSkimroom` exposes one instance that optimizes and retrieves originals with a coherent
strategy list and store. Storage is configured explicitly, either as a `ContentStore` instance
or as `{ durable: DurableContentStoreOptions }`; without a storage option nothing is persisted.
Middleware for agent frameworks and session scoping remain **PLANNED**.

**Status: IMPLEMENTED (convenience API) / PLANNED (framework middleware)**

### E. Local Proxy - IMPLEMENTED (observe-only default + opt-in Anthropic tool-result and OpenAI function-output optimization)

A loopback-only local HTTP proxy for provider-compatible requests (ADR 0005, ADR 0007, ADR 0009,
ADR 0010). By default it is a correctness-first foundation that forwards traffic transparently and
does **not** apply optimization transforms. An explicit, opt-in transformation mode optimizes
eligible Anthropic `tool_result` string content on the Anthropic provider, or eligible OpenAI
Responses `function_call_output` string content on the OpenAI provider, before forwarding; it
makes no token-savings claim (bytes only). No streaming transformation exists for either
provider.

- **Transport (`src/proxy/local-proxy.ts`).** Native `node:http`/`node:https`, no runtime
  dependencies. `LocalProxy`/`createLocalProxy` bind to loopback only (`127.0.0.1` default;
  `::1`, `localhost`, and other `127.0.0.0/8` accepted), support ephemeral ports (`port: 0`),
  expose the actual listening address, reject occupied ports and invalid configuration with
  typed errors (`ProxyConfigurationError`, `ProxyStartupError`), and stop gracefully by draining
  in-flight requests up to a grace period before destroying remaining connections and upstream
  requests. Request bodies have a size limit and receive timeout; upstream sockets have an
  inactivity timeout. Requests are never retried automatically.
- **Provider adapter boundary (`src/providers/provider.ts`, `src/providers/anthropic.ts`,
  `src/providers/openai.ts`).** Adapters declare supported routes, request validation,
  provider metadata extraction, sanitized upstream headers, provider-shaped error responses, and
  status-to-error-category mapping. The transport contains no provider paths or headers; adding
  another provider means writing an adapter and registering it.
  - The Anthropic adapter supports `POST /v1/messages` and `POST /v1/messages/count_tokens`,
    preserves the original body bytes and query string, requires `anthropic-version` plus
    `x-api-key` or `Authorization`, and propagates provider error status, body, and headers
    unchanged.
  - The OpenAI Responses adapter supports only `POST /v1/responses`, accepts
    `Authorization: Bearer` or `api-key` headers (forwarded verbatim, never logged or stored),
    validates only JSON content type, an auth header, and a JSON object body with a string
    `model` plus typed `input`/`stream`/`tools`, and forwards the original body `Buffer`
    byte-for-byte. It never translates Responses <-> Chat Completions or Anthropic <-> Responses,
    never invents other endpoints, and never retries. It is used by `skimroom wrap codex` and
    `doctor`, and is exported from the package root (`openAiAdapter`) for library callers
    constructing their own `LocalProxy`; standalone `proxy start` remains Anthropic-only and
    there is no `--provider` CLI flag yet.
- **Security (`src/providers/headers.ts`, target parsing).** Upstream origin comes only from
  trusted configuration (never `Host` or forwarding headers). Request targets must be
  origin-form paths; absolute-form, scheme-relative, backslash, `#`, and literal or
  percent-encoded dot segments are rejected. Hop-by-hop headers (including those listed in
  `Connection`), `Host`, `Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP`, and similar
  forwarding headers are stripped from requests; hop-by-hop headers are stripped from responses.
  Incoming requests must carry a loopback `Host` header; non-loopback, malformed, or missing
  values are rejected locally as a DNS-rebinding hardening measure. Unsupported routes and
  methods return local JSON errors without contacting upstream. Local errors and records are
  content-free and redact upstream URLs, causes, credentials, query strings, and arbitrary
  request-path text.
- **Streaming.** Upstream responses are piped to the client without parsing or re-serializing:
  SSE bytes (including fragmented chunks, empty writes), comments, pings, and unusual whitespace
  arrive unchanged, and data is forwarded incrementally. Transport-level TCP/HTTP chunk
  boundaries are not guaranteed. Backpressure is inherited from stream piping; client
  cancellation destroys the upstream response/request; upstream interruption destroys the client
  response; provider error bodies during streaming are preserved as-is.
- **Observe-only optimization integration (`src/proxy/optimization.ts`).** A
  `ProxyOptimizationMiddleware` receives content-free request metadata only (never body or
  headers) and returns candidates and `transformed: false`. The default middleware reports
  candidate areas (`system`, `messages`, `tools`). A Skimroom engine may be attached but is
  never invoked. Pending asynchronous observers are cancelled on client disconnect or forced
  shutdown so late results cannot forward a request. This remains the observe-only path.
- **Live request transformation (`src/proxy/transformation.ts`,
  `src/proxy/transformation-types.ts`, `src/providers/anthropic-transform.ts`,
  `src/providers/openai-transform.ts`).** A separate, explicitly enabled pipeline (ADR 0007,
  ADR 0010), shared by two provider transformers that differ only in request traversal and
  eligibility, never in classification, strategy execution, or notice formatting. The generic
  module owns configuration validation and defaults, Skimroom-marker detection for idempotency,
  JSON/log classification, evaluation through the existing engine and strategies,
  delivered-content savings thresholds (`minInputBytes` default 1,024, `minSavingsBytes` default
  128, `minSavingsRatio` default 0.05), storage gating, and the context notice.
  `src/proxy/request-body.ts` splices each replaced string into the original bytes, so nothing
  else in the request is re-serialized.
  - **Strategy selection** (`src/strategies/registry.ts`, ADR 0014): all enabled strategies compete
    for each text, and the smallest delivered result wins. `repeat-reference`
    (`src/proxy/repeat-reference.ts`) looks at the whole request. Only `json-compaction` and
    `log-compaction` are on by default.
  - The **Anthropic transformer** owns Messages API semantics: only `tool_result` blocks in
    `user` messages with a string `content` or `text` blocks, not `is_error: true`, not already optimized,
    and above the size floor are candidates; only the replaced strings change.
  - The **OpenAI transformer** owns Responses API semantics: only `function_call_output` items in
    a top-level array `input` (a string `input` is left entirely unchanged) with a string `output`
    or an array of only `input_text` blocks, not already optimized, and above the size floor are candidates; a `function_call`
    item is never confused with its output; an `output` array with images or files is
    never modified; only the item's `output` changes.
  - For both: all other fields, item/block/message order, roles, and top-level configuration are
    preserved; rebuilt bodies occur only when something changed, otherwise the original `Buffer`
    is forwarded byte-for-byte. `json-compaction` is applied losslessly without retention or a
    notice; `log-compaction` is applied only with a configured durable store, retains the exact
    original, and delivers a concise notice naming the `skimroom://v1/<sha256>` reference (not
    duplicated when the strategy footer already embeds it) and the MCP tool `retrieve_original`.
    Storage is initialized before the proxy listens; failed initialization keeps the proxy
    serving with lossy strategies disabled. Malformed bodies, no eligible result, insufficient
    savings, storage/retention failure, strategy error, or cancellation forward the original
    bytes. `POST /v1/messages/count_tokens` uses the same Anthropic transformer. No additional
    provider calls are made by either transformer.
  - `src/proxy/local-proxy.ts` selects between the two transformers purely by
    `provider.id` (`"anthropic"` or `"openai"`); `ProxyTransformationRecord` is a discriminated
    union (`kind: "tool-results"` | `kind: "function-outputs"`) and
    `ProviderRequestTransformer<Record>`/`TransformationOutcome<Record>` are parametrized over the
    specific record variant, so each transformer's own module sees its narrowed fields without a
    `kind` check, while the proxy still holds the general type.
- **Observability (`src/proxy/observability.ts`).** Content-free, in-memory, bounded ring
  buffer (or disabled; optional `onRecord` callback whose exceptions are swallowed). Records
  carry request ID, provider, model when available (length-capped), method, the matched provider
  route path or a placeholder for unsupported requests, supported-endpoint flag, request status,
  response status, request/response bytes, time to first byte, duration, streaming flag, error
  category, optimization mode, `transformed` (true only when the forwarded body differs), and
  bounded candidate areas. When live transformation is enabled and the request reached the
  stage, an optional bounded `transformation` record adds examined/eligible/optimized counts,
  ineligible counts by category, per-item outcomes (at most 64: message/block indices for
  Anthropic, item index for OpenAI; status, strategy, original/optimized/saved bytes, skip
  reason, `originalRetained`, `retrievalReferenceAvailable`), stage duration, forwarded body
  size, and total bytes saved — shaped per provider by the `kind` discriminant
  (`"tool-results"` or `"function-outputs"`). Records never contain bodies, headers, query
  strings, prompts, responses, credentials, notices, references, or arbitrary request-path text.
  The local status endpoint `GET /__skimroom/status` reports runtime diagnostics and is not
  recorded.

```
Agent -> Skimroom Local Proxy (loopback) -> target parse -> route match -> body limits
      -> provider validation -> content-free observer (metadata only)
      -> [opt-in] provider transformer (Anthropic tool_result | OpenAI function_call_output)
      -> shared engine/strategies -> durable store
      -> upstream request (sanitized headers)
      -> streamed response pipe -> content-free record (+ transformation summary when enabled)
```

**Status: IMPLEMENTED (observe-only default; opt-in Anthropic tool-result optimization; opt-in
OpenAI Responses function-call and custom-tool output optimization; opt-in Gemini function-response
optimization) / PLANNED (other content families, WebSocket
transport, daemon, standalone OpenAI proxy CLI mode)**

### F. MCP Server - IMPLEMENTED (read-only STDIO retrieval surface)

A native MCP server using the official TypeScript SDK v2 (`@modelcontextprotocol/server`
`2.6.0`, `zod` `4.6.7`) over STDIO only. The programmatic API is exported from `skimroom/mcp`
and the CLI command is `skimroom mcp serve [--storage-dir <absolute-path>]`.

- **Server and tools (`src/mcp/server.ts`).** Advertises name `skimroom`, version, and concise
  agent instructions. Read-only tools: `retrieve_original` (bounded UTF-8-safe paginated
  retrieval: 16 KiB default, 64 KiB hard max, byte offsets, stable continuation metadata),
  `inspect_reference` (`hasOriginal` availability only), and `storage_statistics` (aggregate
  `entries`/`bytes` from `ContentStore.statistics?()`). Errors carry stable codes and static
  messages; no storage paths or underlying error text are exposed. No destructive or
  filesystem tools exist.
- **STDIO transport and lifecycle (`src/mcp/stdio.ts`).** Wraps the SDK's `serveStdio` with an
  injected store and exposes `closed`/`close()` for EOF, transport errors, and signals.
  STDOUT is protocol-only; diagnostics go to STDERR.
- **Shared durable store and configuration (`src/mcp/config.ts`, `src/mcp/cli.ts`).** Reuses
  `DurableContentStore` and its cross-process lock and integrity checks. Precedence:
  `--storage-dir` over `SKIMROOM_STORAGE_DIR`; both must be absolute; no default directory;
  missing/invalid configuration exits 1 with an actionable STDERR message. The proxy's opt-in
  live tool-result optimization (ADR 0007) uses the same store and the same
  `--storage-dir`/`SKIMROOM_STORAGE_DIR` resolution, so both processes must be configured with
  the same directory for the agent to retrieve originals the proxy retained. The proxy cannot
  verify whether the agent has this server connected and says so when optimization is enabled.
- **Package boundary.** `src/mcp/index.ts` backs the `skimroom/mcp` export. The root entry,
  ordinary CLI commands, engine, storage, and tokenizer do not load the MCP SDK; the CLI
  dynamically imports the MCP command module only for `mcp`.
- **Pagination module (`src/mcp/retrieval.ts`).** Pure, SDK-free byte-boundary chunking with
  exact reconstruction and rejection of interior offsets and unreasonable limits.
- **Security model.** STDIO local-process transport; any agent process configured with the
  storage directory can access content with a valid reference. Content-addressed references
  are not authentication or access control and provide no cross-user isolation.

**Status: IMPLEMENTED (read-only STDIO retrieval surface, merged to main) / PLANNED
(semantic search, write/destructive tools)**

### G. Claude Code and Codex Integration - IMPLEMENTED (session-scoped wrappers + diagnostics)

`skimroom wrap claude`, `skimroom wrap codex`, and `skimroom doctor` implement the agent
integrations (ADR 0008, ADR 0009). All agent-specific code lives under `src/agents/` and
`src/doctor.ts`; the proxy, live transformation pipeline, durable store, and MCP server are
reused unchanged.

- **Shared adapter abstraction (`src/agents/adapter.ts`).** Separates shared platform behavior
  from agent-specific rules. `AgentAdapter` declares `id`, display/provider names, the provider
  adapter, whether live tool-result/function-output optimization applies (`true` for both Claude
  Code and Codex; the actual transformer selected is determined by `provider.id` in
  `local-proxy.ts`, not by the agent), `preflight` (discovery, version probe, auth diagnostics,
  configuration conflicts), `session` (session-scoped configuration and child arguments), and the
  unsafe-shim refusal message. The module also owns PATH discovery
  (`findExecutableOnPath`: native executable preferred; on Windows `.exe`/`.com` before
  `.cmd`/`.bat`, `.ps1` ignored; POSIX requires `X_OK`), safe `cmd.exe` quoting
  (`quoteCmdArgument`, rejecting NUL/newlines/`%`), spawn-command construction
  (`buildAgentSpawnCommand`), and bounded probes (`probeAgentCommand`, `sanitizeVersionLine`).
- **Executable discovery and probes (`src/agents/claude.ts`, `src/agents/codex.ts`).** Claude
  Code finds `claude` on `PATH` and probes `--version` and `auth status --json`, parsing only
  `loggedIn`, `authMethod`, and `apiProvider`. Codex finds `codex` on `PATH`, probes
  `--version` (minimum supported `0.20.0`), and reads login state only through `codex login
status`, classifying it into `chatgpt | api-key | not-logged-in | unknown` and discarding raw
  output (it may contain masked credential fragments); `auth.json` is never read.
- **Authentication and routing conflicts (`src/agents/auth.ts`, `src/agents/codex-config.ts`,
  `src/agents/codex-adapter.ts`).**
  - Claude Code: classifies gateway compatibility from `ANTHROPIC_AUTH_TOKEN`,
    `ANTHROPIC_API_KEY`, or `claude auth status --json` (`api_key`, `api_key_helper`);
    subscription-only login and logged-out states are incompatible with a custom gateway.
    Detects cloud-provider environment variables, an existing `ANTHROPIC_BASE_URL`, managed
    settings (`allowedProviders`, `forceLoginGatewayUrl`, `forceLoginMethod`, managed `env`,
    unreadable files), and user/project settings `env` conflicts. Environment/user
    custom-endpoint conflicts are overridable only with `--override-base-url`; cloud-provider
    and managed-policy conflicts are not. Read-only; never prints credential values and reduces
    endpoint display to the origin.
  - Codex: a minimal read-only TOML scanner extracts only provider-selection keys
    (`model_provider`, `openai_base_url`, inline `model_providers`), provider/MCP section names,
    and forwarded `-c`/`--config` keys from `$CODEX_HOME/config.toml` (or
    `~/.codex/config.toml`), project `.codex/config.toml` files, `OPENAI_BASE_URL`, and forwarded
    arguments. Custom `model_provider`, `openai_base_url`, inline `model_providers`, and
    forwarded provider overrides require `--override-provider`; a forwarded
    `mcp_servers.skimroom` override while storage registers MCP and unreadable configs are
    non-overridable refusals. Base URL values and headers are never printed. Authentication
    planning (`planCodexAuth`) preserves a stored sign-in via `requires_openai_auth = true`,
    otherwise uses `env_key = "OPENAI_API_KEY"` or `"CODEX_API_KEY"`, refuses
    `CODEX_ACCESS_TOKEN` alone, and never claims ChatGPT-subscription auth is request-level
    verified through the proxy.
- **Session-scoped temp files (`src/agents/session.ts`, `src/agents/claude-adapter.ts`,
  `src/agents/codex-adapter.ts`).** Claude Code gets a private per-session directory
  (mode `0700`/`0600` where supported) holding `settings.json` (routing only, optionally
  merged with the user's `--settings`) and, when durable storage is configured, `mcp.json`
  registering the `skimroom` MCP server with the same absolute `--storage-dir` as the proxy;
  removed after the session ends. Codex writes no temporary files: its session configuration is
  passed entirely through CLI `-c`/`--config` overrides — a session-scoped custom provider
  `skimroom` (`base_url = "<proxy>/v1"`, `wire_api = "responses"`,
  `supports_websockets = false`, `requires_openai_auth = true` or `env_key`), `model_provider =
"skimroom"`, and (only with durable storage) `mcp_servers.skimroom = { command, args }`
  pointing at `mcp serve --storage-dir <absolute dir>`. No Codex config file, `CODEX_HOME`,
  existing MCP server, or credential file is modified; `codex mcp add` and a temporary
  `CODEX_HOME` are deliberately not used. Forwarded arguments follow session overrides unchanged
  and in order.
- **Orchestration (`src/agents/wrap.ts`).** `runWrapSession(adapter, ...)` owns the shared
  lifecycle: validate arguments (Skimroom options before `--`, agent arguments after `--`
  verbatim; `--optimize-tool-results` and its companion flags are accepted identically for both
  `wrap claude` and `wrap codex` — `--override-base-url` remains Claude-specific, rejected for
  Codex, which uses `--override-provider` instead), adapter preflight, resolve storage (relative
  `--storage-dir` against cwd; absolute `SKIMROOM_STORAGE_DIR` fallback), initialize the durable
  store before launch, build the transformation configuration and construct `LocalProxy`
  in-process on loopback with the adapter's provider (ephemeral port by default; the proxy itself
  picks the Anthropic or OpenAI transformer by `provider.id`), resolve the session MCP server
  entry, build adapter-specific session configuration, spawn the child with inherited STDIO
  (parent environment never mutated), install signal listeners (SIGINT/SIGTERM and SIGBREAK on
  Windows; Ctrl+C is left to the child, other signals forwarded), wait for the child, stop the
  proxy gracefully, remove temp files, and return the child's exit code or `128 + signal`. Any
  failure before launch stops the proxy and exits non-zero without starting the agent. No
  detached daemon; the parent process is the proxy owner.
- **Doctor (`src/doctor.ts`).** Read-only checks grouped by installation, Node environment,
  Claude Code, Codex (executable, version, `CODEX_HOME` availability, authentication via
  `login status` and env names, credential modes, provider/config conflicts, MCP integration),
  authentication compatibility, proxy readiness (Anthropic and OpenAI adapters), durable
  storage, and MCP integration, each with `PASS`/`WARNING`/`FAIL`/`NOT CONFIGURED`. Never
  creates directories, edits settings or `CODEX_HOME`, or contacts an upstream. Exits non-zero
  when any check fails.

**Status: IMPLEMENTED (Claude Code and Codex CLI wrappers and doctor; both support opt-in live
reversible optimization — Anthropic tool-result for Claude Code, OpenAI function-call-output for
Codex) / PLANNED (other agents, desktop app or independent-session interception; not intercepted
by design, broader OpenAI request transformations, WebSocket transport)**

### H. Cross-platform CI - IMPLEMENTED

`.github/workflows/ci.yml` runs a six-combination matrix (Ubuntu, Windows, macOS x Node 22, 24)
with `npm ci`, typecheck, ESLint, Prettier check, full Vitest suite, build, and a package smoke
test (`scripts/package-smoke.ts`, validating the built CLI, dist files, dynamic imports,
`--help` surfaces, and packed tarball contents). `test/wrap-platform.test.ts` spawns the wrapper
CLI as a real subprocess to verify native executable discovery, Windows `.cmd`/`.bat` shim
spawning and unsafe-argument refusal, POSIX `X_OK` enforcement, real `SIGINT`/`SIGTERM` handling,
inherited streams, temporary-directory cleanup, paths with spaces, and proxy shutdown on the
actual runner platforms. The fsync-bound durable-storage concurrency test has a targeted 30 s
budget because Windows CI fsync latency is several times slower than Linux (no lock wait or
logical race; see ADR 0009).

### I. Dashboard - IMPLEMENTED (read-only)

A local, loopback-only web page showing request activity, integrations, and storage. It reads a
content-free event journal, has no settings editor or write endpoints, and must not reimplement
optimization.

**Status: IMPLEMENTED (read-only) / PLANNED (configuration, activity from `proxy start`)**

---

## 4. Initial Repository Structure

This is the actual layout. Directories are created when their first real module exists;
there are no placeholder modules for future features.

```text
skimroom/
├── src/
│   ├── cli.ts                 # skimroom executable (version/help, proxy start/status, mcp serve, wrap, doctor)
│   ├── doctor.ts              # read-only diagnostics for Claude Code, Codex, proxy, storage, MCP
│   ├── index.ts               # public package exports (loads no tokenizer, MCP, or agent code)
│   ├── agents/
│   │   ├── adapter.ts         # shared AgentAdapter contract and platform spawn/PATH/probe helpers
│   │   ├── auth.ts            # Claude Code authentication classification and conflict checks
│   │   ├── claude.ts          # Claude Code discovery and CLI probes
│   │   ├── claude-adapter.ts  # Claude Code session args and temp settings/MCP files
│   │   ├── codex.ts           # Codex discovery, version, and login status classification
│   │   ├── codex-adapter.ts   # Codex auth plan, conflicts, session -c overrides
│   │   ├── codex-config.ts    # read-only Codex config/TOML conflict inspection
│   │   ├── session.ts         # private per-session temp directory for Claude Code
│   │   └── wrap.ts            # shared wrap lifecycle, option parsing, signal handling, cleanup
│   ├── mcp/
│   │   ├── cli.ts             # skimroom mcp serve command lifecycle (dynamically loaded)
│   │   ├── config.ts          # --storage-dir / SKIMROOM_STORAGE_DIR resolution and usage
│   │   ├── index.ts           # skimroom/mcp subpath exports
│   │   ├── retrieval.ts       # bounded UTF-8-safe byte/limit pagination
│   │   ├── server.ts          # McpServer definition and read-only tool handlers
│   │   └── stdio.ts           # STDIO transport lifecycle wrapper
│   ├── skimroom.ts            # createSkimroom convenience API
│   ├── providers/
│   │   ├── provider.ts        # ProviderAdapter contract
│   │   ├── anthropic.ts       # Anthropic Messages API adapter
│   │   ├── anthropic-transform.ts # Anthropic tool-result request transformer
│   │   ├── openai.ts          # OpenAI Responses API adapter (POST /v1/responses)
│   │   ├── openai-transform.ts # OpenAI function-call-output request transformer
│   │   └── headers.ts         # header normalization and sanitization
│   ├── proxy/
│   │   ├── local-proxy.ts     # loopback HTTP proxy, forwarding, streaming, lifecycle
│   │   ├── optimization.ts    # observe-only optimization middleware boundary
│   │   ├── transformation.ts  # generic opt-in transformation pipeline (config, eligibility, notice, shared number-safety check)
│   │   ├── transformation-types.ts # transformation contracts
│   │   ├── observability.ts   # content-free in-memory record collector
│   │   ├── errors.ts          # typed configuration and startup errors
│   │   └── types.ts           # proxy request records and status contracts
│   ├── engine/
│   │   ├── engine.ts          # strategy selection, eligibility, execution, retention, token measurement
│   │   └── statistics.ts      # byte and character measurement helpers
│   ├── storage/
│   │   ├── content-store.ts   # ContentStore contract, references, typed errors
│   │   ├── capacity.ts        # shared capacity/limit validation and effective limits
│   │   ├── encoding.ts        # Unicode well-formedness and digest/byte helpers
│   │   ├── memory-content-store.ts # in-memory, LRU/TTL content-addressed store
│   │   ├── durable-content-store.ts # filesystem content-addressed store with index and lock
│   │   └── retrieval.ts       # retrieveOriginal / hasOriginal with typed errors
│   ├── strategies/
│   │   ├── strategy.ts        # OptimizationStrategy interface and retention context
│   │   ├── json-compaction.ts # whitespace-only JSON strategy
│   │   └── log-compaction.ts  # reversible log strategy
│   ├── tokenizers/
│   │   └── openai.ts          # optional OpenAI-compatible model-aware estimator (separate export)
│   ├── types.ts               # public contracts
│   └── version.ts             # package version constant
├── test/
│   ├── engine.test.ts
│   ├── json-compaction.test.ts
│   ├── storage.test.ts
│   ├── durable-storage.test.ts
│   ├── restart-storage.test.ts
│   ├── retention.test.ts
│   ├── retrieval.test.ts
│   ├── log-compaction.test.ts
│   ├── skimroom.test.ts
│   ├── cli.test.ts
│   ├── mcp-retrieval.test.ts
│   ├── mcp-server.test.ts
│   ├── mcp-config.test.ts
│   ├── mcp-stdio.test.ts
│   ├── mcp-cli.test.ts
│   ├── mcp-package-boundary.test.ts
│   ├── mcp-process.test.ts
│   ├── providers.test.ts      # Anthropic adapter validation, headers, errors
│   ├── openai-provider.test.ts # OpenAI Responses adapter routes, body preservation, errors
│   ├── anthropic-transform.test.ts # Anthropic tool-result transformer eligibility, integrity, idempotency
│   ├── openai-transform.test.ts # OpenAI function-output transformer eligibility, integrity, idempotency
│   ├── openai-proxy-mcp-e2e.test.ts # OpenAI function-output optimization → durable store → MCP retrieval
│   ├── codex-config.test.ts   # Codex TOML scan, CODEX_HOME, conflict inspection
│   ├── codex-wrapper.test.ts  # Codex auth plan, session overrides, wrap lifecycle
│   ├── wrap-claude.test.ts    # Claude Code wrapper lifecycle and composition
│   ├── wrap-platform.test.ts  # real-subprocess platform tests (Windows shims, POSIX signals)
│   ├── doctor.test.ts         # read-only diagnostics for Claude Code and Codex
│   ├── codex-real-cli.test.ts # pinned real Codex CLI against a mock Responses endpoint (optional)
│   ├── proxy-lifecycle.test.ts # config, start/stop, port conflict, drain
│   ├── proxy-forwarding.test.ts # forwarding, errors, limits, concurrency
│   ├── proxy-streaming.test.ts # SSE byte preservation, cancellation, backpressure
│   ├── proxy-security.test.ts # header stripping, target rejection, redaction
│   ├── proxy-observability.test.ts # content-free records and bounds
│   ├── proxy-optimization.test.ts # observe-only boundary and candidates
│   ├── proxy-transformation.test.ts # live tool-result transformation end to end
│   ├── transformation.test.ts # eligibility, classification, notice, thresholds, storage gating
│   ├── proxy-mcp-e2e.test.ts  # proxy → durable store → MCP retrieval across processes/restarts
│   ├── proxy-cli.test.ts      # proxy start/status CLI behavior
│   ├── tokenizer.test.ts      # model mappings, counts, errors, lazy loading, determinism
│   ├── benchmark.test.ts      # harness correctness gates over the full fixture set
│   ├── storage-scalability.test.ts # index growth and consistency across reopen
│   └── helpers/
│       ├── restart-worker.ts  # separate-process scenario runner for restart tests
│       ├── proxy.ts           # mock upstream and test proxy helpers
│       ├── claude-mock.ts     # mock Claude Code executable sandbox
│       ├── codex-mock.ts      # mock Codex CLI executable sandbox
│       ├── mcp-stdio-server.ts # programmatic MCP STDIO helper process
│       └── import-probe.ts    # module-load boundary probe for MCP SDK isolation
├── scripts/
│   └── package-smoke.ts       # built CLI, dist, export, and packed-tarball smoke test
├── benchmark/
│   ├── reversible.bench.ts    # byte reduction and storage latency benchmarks
│   ├── fixtures.ts            # 23 deterministic JSON and log fixtures
│   ├── harness.ts             # token-aware benchmark runner with correctness gates
│   ├── optimization.bench.ts  # per-fixture bytes, tokens, latency, retrieval
│   ├── tokenizer.bench.ts     # cold init, warm throughput, large inputs, overhead
│   ├── storage-scalability.bench.ts # durable store latency and footprint by entry count
│   ├── tool-result-fixtures.ts # 30 representative tool-result payloads for live thresholds
│   └── tool-result.bench.ts   # live threshold outcomes (bytes only)
├── docs/
│   ├── adr/0001-typescript-first-runtime.md
│   ├── adr/0002-reversible-optimization.md
│   ├── adr/0003-durable-content-storage.md
│   ├── adr/0004-token-estimation.md
│   ├── adr/0005-local-proxy.md
│   ├── adr/0006-mcp-integration.md
│   ├── adr/0007-live-tool-result-optimization.md
│   ├── adr/0008-claude-code-session-orchestration.md
│   ├── adr/0009-codex-integration.md
│   └── benchmarks.md          # methodology and measured results
├── .github/workflows/ci.yml   # six-combination OS x Node matrix with package smoke test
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
- `DurableContentStore`: the same retention semantics persisted under an explicit directory —
  `blobs/<aa>/<sha256>` files written via synced temp file + atomic rename, a versioned
  `index.json` holding bytes/timestamps/expiry/recency with a checksum, its copy `index.backup.json`, a
  `store.lock` for cross-process serialization that is taken over safely from a crashed holder (protocol
  in `src/storage/store-lock.ts`), a `tmp` file that states the store format and locks out
  0.1.0-alpha.1 (`src/storage/store-format.ts`), and a `staging/` directory for in-flight
  writes. Extra operations: `initialize()`, `prune()`, `size()`, `bytes()`, and a `directory`
  getter. Construction performs no I/O; the directory is created on first use.
- Capacity limits for both stores share one validation module: `maxEntries` (positive),
  `maxBytes` (`0` disables the cap), `maxEntryBytes` (must not exceed `maxBytes` when the cap
  is enabled), and `defaultTtlMs`. A write larger than the effective per-entry limit is rejected
  with `ContentLimitError` before any mutation; aggregate capacity is respected by LRU eviction
  that always protects the entry being written.
- `ContentStoreError` and subclasses carry a stable `code`: `invalid-reference`,
  `invalid-encoding`, `not-found`, `expired`, `integrity`, `limit-exceeded`,
  `invalid-configuration`, and `storage-failure`. `ContentStorageError` wraps backend failures
  (I/O, lock timeout, unsafe filesystem state) with the original error as `cause`.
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

Token counts depend on the provider's tokenizer. The engine defines a synchronous
`TokenEstimator` interface (`readonly name: string` and `estimate(content: string): number`) and
never bundles or loads a tokenizer itself. The optional `TokenEstimatorMetadata` attached to an
estimator reports `tokenizer`, `tokenizerVersion`, optional `encoding` and `model`, and the
counting `scope`; `readTokenEstimatorMetadata` validates it. The only counting scope defined
today is `plain-text`: a count of the supplied string, not a full API-request token count (chat
framing, roles, system instructions, tool schemas, images, reasoning tokens, and provider
overhead are out of scope).

When a `tokenEstimator` is supplied, `OptimizationResult.tokenEstimate` reports `estimator`,
`model?`, `encoding?`, `tokenizer?`, `tokenizerVersion?`, `scope?`, `originalTokens`,
`optimizedTokens`, signed `tokensSaved` (`originalTokens - optimizedTokens`), and signed
`tokenReductionRatio` (`tokensSaved / originalTokens`, `0` when the original has zero tokens).
Savings are never clamped: an optimization that increases tokens reports a negative saving.
Estimator output is validated as a finite, non-negative safe integer. If an estimator throws or
returns an invalid count, the optimization result is still returned with the optimized content;
the failure is contained as a `token-estimator-error` warning and `tokenEstimate` is omitted.
Byte statistics and token statistics are separate fields and are never substituted for one
another.

The first real estimator ships as an optional integration in `src/tokenizers/openai.ts`, exported
only from `skimroom/tokenizers/openai` (never from the root import), using the pure-JavaScript
`gpt-tokenizer` package as an optional peer dependency (ADR 0004). It resolves a verified,
explicit list of OpenAI model IDs (131 models across 7 encodings) to an encoding, supports an
explicit encoding override, rejects unknown models with `UnsupportedModelError` (no silent
approximate mapping), treats special-token-looking text as plain text, caches loaded encoders
per process, runs fully offline, and has no character-heuristic fallback. There is no local
tokenizer or verified mapping for Anthropic Claude or Google Gemini: their remote counting APIs
are documented as potential future opt-in integrations only, and are not called by this package.

---

## 6. First Optimization Strategy: JSON Compaction

`json-compaction` (version `1.1.0`) removes insignificant whitespace from JSON documents.

- **Input contract:** content must be declared `contentType: "json"`. The engine performs no
  content sniffing.
- **Algorithm:** validate with `JSON.parse` and discard the result, then copy the input while
  dropping only spaces, tabs, line feeds, and carriage returns outside strings.
- **Semantics:** every token is copied verbatim, so number spellings, string escapes, duplicate
  keys, and key order survive.
- **Losslessness:** every character except insignificant whitespace is kept; not reversible.
  The original whitespace is not recoverable; the strategy says so in its metadata.
- **Invalid input:** malformed JSON is never written back. The strategy returns `unchanged`
  with an `invalid-content` skip reason carrying the parser message.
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
- **Scope today.** `InMemoryContentStore` is process-local with LRU and TTL bounds.
  `DurableContentStore` persists the same content-addressed model on the local filesystem:
  originals remain retrievable across process restarts until TTL, LRU eviction, explicit
  deletion, `clear()`, or `prune()`. It uses no runtime dependencies and refuses symlinks
  planted inside the store. Storage is explicit — the SDK persists nothing unless given a
  durable configuration. See [ADR 0003](docs/adr/0003-durable-content-storage.md).

---

## 8. Second Strategy: Log Compaction

`log-compaction` (version `1.2.0`) collapses runs of structurally identical log lines. It is
the first reversible strategy and the reference shape for information-dropping transforms.

- **Input contract:** `contentType: "log"`.
- **Algorithm:** scan consecutive lines; compare them after a conservative, field-aware
  normalization; a run of three or more matching lines becomes its first line, a count marker,
  and its last line. Input may use LF, CRLF, or mixed line endings; the comparison split handles
  all of them, and emitted lines are joined with LF. The original is retained byte-for-byte, so
  CRLF line endings remain retrievable.
- **Normalization policy:** only explicitly volatile fields are masked, and only when their
  value has a recognized shape. Everything else is compared verbatim.

  | Category            | Field keys                                                                                                                                                                                                                  | Value shapes masked                                                            | Masked as     |
  | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------- |
  | Timestamps (prefix) | leading ISO-8601 timestamp, optionally bracketed; leading `HH:MM:SS` time only                                                                                                                                              | `YYYY-MM-DD[ T]HH:MM:SS[.,fraction][Z\|offset]`, `HH:MM:SS[.,fraction]`        | `<timestamp>` |
  | Timestamps (fields) | `ts`, `time`, `timestamp`, `datetime`, `date`, `event_time`, `logged_at`, `created_at`, `@timestamp`                                                                                                                        | ISO-8601 timestamp, time-only value, 10-digit epoch seconds, 13-digit epoch ms | `<timestamp>` |
  | Timing              | `latency`, `latency_ms`, `duration`, `duration_ms`, `elapsed`, `elapsed_ms`, `took`, `took_ms`, `time_ms`, `response_time`, `response_time_ms`, `processing_time`, `processing_time_ms`, `cost_ms`                          | number with optional `ns`/`us`/`µs`/`ms`/`s`/`m`/`h` unit                      | `<duration>`  |
  | Ephemeral ids       | `trace_id`, `traceid`, `trace.id`, `request_id`, `requestid`, `request.id`, `req_id`, `reqid`, `span_id`, `spanid`, `span.id`, `session_id`, `sessionid`, `session.id`, `correlation_id`, `correlationid`, `correlation.id` | UUID or lowercase/uppercase hex of at least 8 characters                       | `<id>`        |
  | Addresses           | `addr`, `address`, `ptr`, `pointer`                                                                                                                                                                                         | `0x`-prefixed hex                                                              | `<address>`   |

  Field matching is case-insensitive on the key, tolerates `key=value`, `key: value`,
  `"key":"value"`, and quoted values, and applies inside nested JSON objects as well as plain
  key/value lines. The policy is deliberately conservative: 11- and 12-digit `ts` values, a
  date-only value under `date`, non-duration values under timing keys (`took=unknown`),
  non-UUID/hex ids under id-keyed fields (`request_id=req-0001`), non-hex values under address
  keys, and ephemeral-looking values under unknown keys (`user_id`, `order_id`,
  `took_milliseconds`) are all left intact, so differing lines stay distinct.

- **Never masked:** HTTP statuses (`status=`, `status_code=`, `http_status:`, quoted JSON
  `"status":500`), exit codes (`exit code 2`, `exit=2`, `exit status 1`, `exit_status=137`,
  `"exit_code":1`), severity values (`INFO`/`WARN`/`ERROR`/...), counters, numeric measurements,
  diagnostic identifiers, and unknown field shapes are compared verbatim. Lines that differ in
  any of those values are never treated as equivalent. When equivalence cannot be established
  safely, the original line is retained.
- **Information preserved:** ordering is never rearranged; the first and last line of every
  run are kept, preserving the run's time span and boundary values. Lines that look diagnostic
  are never collapsed and break runs around them: severity/diagnostic words (`error`, `warn`,
  `fatal`, `critical`, `panic`, `traceback`, `exception`, `failed`, `failure`, `assert`),
  named exception classes (`TypeError`, `AssertionError`, `ValueError`,
  `NullPointerException`, ...), stack frames (`at ...`, `File "...`, `...`, `Caused by:`,
  Ruby `from path:line:in`, Go `goroutine N [` and `path:line +0x...` frames), failure statuses
  (`4xx`/`5xx` in key/value form including quoted JSON, or `HTTP/x.y 4xx|5xx`), and non-zero
  exit codes. A zero exit code (`exit code 0`, `exit=0`, `"exit_code":0`) is not diagnostic.
  Repeated JSON records, stack traces, and other diagnostic lines therefore survive unchanged.
- **Reversibility:** the exact input is retained before returning and the output ends with a
  line naming the reference. `requiresStorage: true`; skipped without a store.
- **No bloat:** if collapsing would not be smaller than the input (common for short logs where
  the marker and reference cost more than they save), the content is returned unchanged and
  nothing is retained. Large inputs are handled in a single linear pass over lines.
- **Test coverage:** `test/log-compaction.test.ts` covers structured JSON logs, JavaScript,
  Python, Go, and Ruby stack traces, CRLF and mixed line endings, large inputs (10,000+ line
  runs and multi-run logs), every masked and conservative non-masked field shape, diagnostic
  preservation, and repeated entries with meaningful numerical differences.

---

## 9. Benchmarks

Methodology and full measured results live in [docs/benchmarks.md](docs/benchmarks.md). Five
scripts are committed; each is a plain TypeScript file run with the development-only `tsx`
runner.

- **`benchmark/reversible.bench.ts`** (`npm run benchmark`) measures byte reduction on
  deterministic, realistic fixtures and separately measures storage latency and deduplication.
  It reports **bytes and timings only** and verifies correctness as it runs (JSON semantics
  preserved, the log original retrievable byte-for-byte). It makes no token claims. Example run
  (Node 24, Windows 11):

  | Input                     | Original B | Optimized B | Reduction | Reversible |
  | ------------------------- | ---------- | ----------- | --------- | ---------- |
  | pretty JSON (500 records) | 146,852    | 91,344      | 37.8%     | no         |
  | noisy log (5,000 lines)   | 516,124    | 23,941      | 95.4%     | yes        |

  Storage (100 payloads of ~1.9 KB each, each put twice then read once):

  | Store                | put unique ms/op | put duplicate ms/op | get ms/op | Entries | Dedup puts | Bytes   |
  | -------------------- | ---------------- | ------------------- | --------- | ------- | ---------- | ------- |
  | in-memory            | 0.07             | 0.05                | 0.03      | 100     | 100        | 187,600 |
  | durable (filesystem) | 24.6             | 16.8                | 26.2      | 100     | 100        | 187,600 |

- **`benchmark/optimization.bench.ts`** runs the 23 deterministic fixtures (11 JSON, 12 log)
  through the engine with a real token estimator and reports per case: original/optimized UTF-8
  bytes, bytes saved, byte reduction, original/optimized plain-text tokens, signed token
  difference, token reduction percentage, optimization latency (median of timed passes),
  retrieval overhead where relevant, whether the original was retained, and the correctness
  result. The run header names the tokenizer, version, model, encoding, and counting scope.
  Correctness is a hard gate: JSON parsed-value equivalence, byte-exact log retrieval, declared
  preserved lines, the unchanged contract (no retention, no false savings), token accounting
  consistency, and determinism. A correctness failure throws `BenchmarkCorrectnessError` and
  aborts the run with a non-zero exit; no performance numbers are reported from a failed run.
  Counts from different tokenizers are never compared. No pricing or monetary claims are made.
  Representative summary (Node 24, `gpt-tokenizer@4.1.2`, model `gpt-4o`, encoding `o200k_base`,
  plain-text scope): over all 23 synthetic fixtures, 943,583 → 448,964 bytes (52.4%)
  and 371,230 → 159,315 tokens (57.1%). Counting only the 13 that changed, 74.2% and 78.1%. The
  other 10 showed zero savings and zero retention; all 23 correctness checks passed. These are
  synthetic inputs, not a measurement of real sessions.
- **`benchmark/tokenizer.bench.ts`** measures cold initialization per encoding in fresh child
  processes (module import, first encoder load, cached creation, heap/RSS), estimator reuse,
  warm throughput on prose/JSON/logs/code/multilingual samples, large inputs from 10 KiB to
  4 MiB, per-encoding speed, and the marginal overhead of token estimation inside the optimizer.
  On the benchmark machine the first `o200k_base` encoder load cost ~420 ms and ~33 MB of heap
  once per process, cached estimator creation ~1 µs, and warm counting ran at roughly
  8–24 MiB/s depending on content. Importing the root entry point loaded zero tokenizer
  modules.
- **`benchmark/storage-scalability.bench.ts`** measures the single-index `DurableContentStore`
  at 100, 1,000, and 10,000 entries: unique and duplicate write latency, `get`/`has` latency,
  reopen time, index size, blob and total storage size, and memory delta. The index grows
  linearly at ~214 B/entry; the full index rewrite is the dominant cost and reaches tens to
  ~140 ms per operation at 10,000 entries, while at the default 1,000-entry cap operations cost
  9–37 ms. Based on these measurements a segmented or log-structured index is **not**
  implemented; see the addendum in [ADR 0003](docs/adr/0003-durable-content-storage.md).
- **`benchmark/tool-result.bench.ts`** runs 30 deterministic tool-result fixtures (23 generic
  fixtures re-labelled as tool output plus JSON service listings, short polling logs, a git
  diff, CSV rows, and prose) through the live classification and evaluation path with the
  default configuration, and checks each fixture against its expected optimized/skipped
  outcome. It reports UTF-8 bytes only — no local Anthropic tokenizer exists, so token savings
  are not claimed — and its results justify the default `minInputBytes`, `minSavingsBytes`,
  and `minSavingsRatio` values (ADR 0007). Latest run: 12 optimized, 18 skipped, 30/30
  expectations matched; smallest optimized savings 398 B, smallest optimized ratio 26.0%,
  smallest optimized input 1,048 B, largest skipped input 131,359 B.

Durable writes include a temp-file write, `fsync`, atomic rename, and a full index rewrite;
reads re-hash the stored bytes for integrity and persist LRU recency. The durable store is
intentionally slower than the in-memory store — that is the cost of restart durability. Memory
use is reported as an approximate heap delta in benchmark output, not as a savings claim. All
timings vary by machine, filesystem, and Node version.

---

## 10. Tooling Decisions

| Concern          | Choice                                            | Reason                                                                                                                      |
| ---------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Runtime baseline | Node.js 22 LTS and 24 LTS                         | Current maintained LTS lines; both tested in CI.                                                                            |
| Language         | TypeScript 6.0                                    | Latest stable line supported by typescript-eslint (`<6.1`).                                                                 |
| Module system    | ESM (`"type": "module"`), NodeNext resolution     | Matches modern Node and lets consumers tree-shake package exports.                                                          |
| Lint             | ESLint 10 flat config + typescript-eslint 8       | Official TypeScript-supported combination.                                                                                  |
| Format           | Prettier 3                                        | Zero-config consistency.                                                                                                    |
| Tests            | Vitest 5                                          | Native TS/ESM support, no transpile step.                                                                                   |
| Build            | `tsc` only                                        | No bundler needed for a library; the emitted ESM is the artifact.                                                           |
| CI               | GitHub Actions                                    | `npm ci`, typecheck, lint, format check, tests, build, and package smoke on Ubuntu, Windows, and macOS with Node 22 and 24. |
| Typecheck        | `tsc --noEmit` for src, tests, scripts, benchmark | Tests, scripts, and benchmark are typechecked too.                                                                          |
| Benchmark runner | `tsx` (dev dependency)                            | Runs the TS benchmark directly without adding a bundler to the library.                                                     |

The optimization engine, storage layer, tokenizer, proxy, and ordinary CLI commands use only
the Node.js standard library; `tsx` is a development-only runner. The optional
OpenAI-compatible token estimator is not a core dependency: `gpt-tokenizer` `^4.1.2` is
declared as an **optional peer dependency** (with `peerDependenciesMeta.optional: true`, plus a
dev dependency for tests and benchmarks), loaded lazily with `createRequire` only inside the
separate `skimroom/tokenizers/openai` export. Installing Skimroom without `gpt-tokenizer` still
works; the root import loads no tokenizer module. The dependency decision, including install
size (~31 MB unpacked) and first-load cost, is recorded in
[ADR 0004](docs/adr/0004-token-estimation.md).

The MCP integration adds two required runtime dependencies, pinned to exact versions:
`@modelcontextprotocol/server` `2.6.0` (official MCP TypeScript SDK v2, Apache-2.0, Node.js

> = 20) and `zod` `4.6.7` (the SDK's schema/runtime dependency, also used for tool input/output
> schemas). They are installed with the package but loaded **only** by the `skimroom/mcp` export
> and the dynamically imported `mcp` CLI command; the root import, engine, storage, tokenizer,
> proxy, and ordinary CLI commands never load them (verified by an import-hook test). The MCP
> protocol-level test client `@modelcontextprotocol/client` `2.6.0` is a development-only
> dependency. Decisions and alternatives are in [ADR 0006](docs/adr/0006-mcp-integration.md).

---

## 11. Remaining Architectural Decisions

- Node.js minimum version to support publicly (baseline is 22; floor may be lowered only if a
  concrete consumer needs it).
- Token estimator selection is decided for OpenAI-compatible models — `gpt-tokenizer` as an
  optional peer dependency behind `skimroom/tokenizers/openai`, with an explicit verified
  mapping table (ADR 0004). Open questions for later: whether additional local provider
  tokenizers with verified mappings become available; and whether opt-in remote counting
  integrations for Anthropic (`messages.count_tokens`) or Google Gemini (`countTokens`) are
  worth designing. Any remote integration needs an asynchronous contract, explicit per-request
  or per-session consent, provider credentials, and privacy review; none is implemented and the
  local core never calls a provider.
- Content detection design: implicit detection is deliberately unsupported; if added it
  must report confidence and never guess when uncertain.
- Strategy pipeline composition (ordering, budgets, provider-cache boundaries) as more
  strategies are added.
- Whether CPU-bound strategies need `worker_threads` offload - measure first. Tokenization is
  currently single-threaded JavaScript on the caller's thread; measured at roughly 8–24 MiB/s
  warm (docs/benchmarks.md). Offload remains an open question only if a concrete workload makes
  it a hotspot.
- When, if ever, a Rust Node-API addon is justified by profiling.
- Content-store limits and retention policy are implemented (`maxEntries`, `maxBytes`,
  `maxEntryBytes`, `defaultTtlMs`, LRU eviction, TTL expiry, `prune()`). The index format is
  an implicit implementation detail rather than a public contract. Scalability was measured at
  100–10,000 entries (docs/benchmarks.md, ADR 0003 addendum): the single `index.json` grows at
  ~214 B/entry and its full rewrite dominates cost only well above the default 1,000-entry cap,
  so a segmented or log-structured index is not justified today and remains an internal option
  behind the unchanged interface.
- Proxy optimization for content other than eligible Anthropic `tool_result` strings (system
  prompts, tool schemas, other message content, response rewriting), WebSocket proxy transport, daemon lifecycle if needed, and local-port access policy beyond
  loopback binding. The first live tool-result transformation is recorded in ADR 0007; the
  OpenAI Responses adapter and Codex integration (observe-only) are recorded in ADR 0009.
- MCP surface beyond read-only STDIO retrieval: HTTP/remote transport, authentication and
  multi-user isolation, search or semantic retrieval, write/destructive tools, and automatic
  agent configuration or installation conventions. The current read-only STDIO decision is
  recorded in ADR 0006.
- Benchmark methodology for information preservation and answer quality.

---

## 12. Planned Components

Status summary (components not marked IMPLEMENTED or DEFERRED are **PLANNED** and absent
from the codebase):

| Component                                                     | Status                              |
| ------------------------------------------------------------- | ----------------------------------- |
| Local proxy foundation (Anthropic + OpenAI Responses adapter) | IMPLEMENTED                         |
| Live Anthropic tool-result optimization (opt-in)              | IMPLEMENTED                         |
| OpenAI Responses tool-output optimization (opt-in)            | IMPLEMENTED                         |
| Proxy optimization of other content                           | PLANNED                             |
| Gemini adapter, optimization and wrapper (API key only)       | IMPLEMENTED                         |
| Framework middleware / session scoping                        | PLANNED                             |
| MCP server (read-only STDIO retrieval)                        | IMPLEMENTED                         |
| Claude Code wrapper (`skimroom wrap claude`) + `doctor`       | IMPLEMENTED                         |
| Codex wrapper (`skimroom wrap codex`) + `doctor`              | IMPLEMENTED                         |
| Cross-platform CI matrix (Ubuntu/Windows/macOS x Node 22/24)  | IMPLEMENTED                         |
| Wrappers for other agents / `unwrap`                          | PLANNED                             |
| Dashboard (read-only)                                         | IMPLEMENTED                         |
| Web crawling / webpage extraction                             | PLANNED                             |
| Persistent caching                                            | PLANNED                             |
| Exact and semantic deduplication                              | PLANNED                             |
| Session-aware context reuse                                   | PLANNED                             |
| Provider prompt-cache awareness                               | PLANNED                             |
| Additional strategies (HTML, source code)                     | PLANNED                             |
| Rust extensions                                               | PLANNED (only if profiling demands) |
| Python runtime                                                | DEFERRED                            |
| Hosted infrastructure, auth, multi-user                       | DEFERRED                            |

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

1. Update this document in the same change that modifies architecture.
2. Reflect actual code rather than intent; link status to real files and tests.
3. Record decisions with their reasoning (and an ADR for significant ones).
4. Keep unresolved decisions explicit.
5. Never mark a capability implemented without code-level evidence.
6. Do not describe planned surfaces as available features in README or docs.
