# Skimroom Architecture

## Document Status

This document is the initial architecture proposal for Skimroom. It describes the intended system and proposed interfaces; it is not evidence that the corresponding code exists.

Skimroom is an open-source, local-first AI agent context optimization runtime. It sits between AI agents or applications and LLM providers, transforming context before provider calls and reusing previously processed or retrieved information. Skimroom is a runtime and optimization platform, not merely a text compressor, HTML-to-Markdown converter, proxy, or cache.

The repository currently contains no implementation of the surfaces described here. Architectural decisions labeled **Recommended** are starting proposals; **Confirmed** decisions are limited to the product requirements in this document.

---


## 1. Goals

- Reduce avoidable LLM-visible input tokens.
- Eliminate repeated processing and transfer of tool outputs, documents, webpages, and session context.
- Preserve or improve answer quality while making optimization outcomes explainable.
- Operate locally by default and keep provider traffic under the user's control.
- Support OpenAI-compatible, Anthropic, and Google provider protocols.
- Provide consistent behavior across CLI, proxy, SDK, MCP, and dashboard surfaces.
- Make optimization strategies modular, replaceable, measurable, and independently testable.
- Preserve provider prompt caching by keeping stable prefixes stable and avoiding unnecessary rewrites.
- Keep original content retrievable from reversible optimization operations.
- Support extensibility without requiring a hosted service or distributed infrastructure.


---

## 2. Product Surfaces

### A. CLI

The primary CLI is the Python `skimroom` command, installed with `uv`/`pipx` or the Python package workflow. It owns setup, runtime lifecycle, proxy management, agent wrappers, diagnostics, policies, cache operations, MCP installation, benchmarks, and dashboard launch.

A separate globally installable npm package named `skimroom` or `@skimroom/sdk` provides a lightweight Node.js wrapper and framework middleware. The npm package may install or discover the Python runtime, spawn it when required, communicate with it over loopback HTTP, and expose a small TypeScript SDK. It must not reimplement compression, storage, provider routing, or ML orchestration.

The Python CLI and npm wrapper are interfaces to the same local runtime. Packaging them separately gives Python users native environment management and Node users familiar npm installation while preserving one optimization implementation.

Planned commands include:

- Setup and configuration.
- `doctor` diagnostics.
- `wrap` to launch a supported agent through Skimroom.
- `unwrap` to restore an agent's original provider configuration.
- Proxy start, stop, status, and restart operations.
- Dashboard startup.
- Optimization statistics and request summaries.
- Cache and storage inspection or cleanup.
- MCP integration installation.
- Benchmark execution.
- Optimization policy management.

The CLI should delegate operations to shared runtime services. It must not contain independent optimization algorithms or duplicate dashboard, proxy, or SDK behavior.

**Status: PLANNED**

### B. Optimization Runtime

The runtime is the central engine used by every interface. It owns:

- Content detection and classification.
- Content-aware compression.
- Structural optimization.
- Redundant-information elimination.
- Reversible optimization records and original-content retrieval.
- Exact and semantic deduplication.
- Session-aware context reuse.
- Context selection and retrieval.
- Token-budget management.
- Provider-cache awareness.
- Policy selection and execution.

Optimization strategies are strategy objects or plugins with independent configuration, capabilities, dependencies, metrics, and tests. A request pipeline should compose strategies rather than embed provider-specific or format-specific logic in the runtime core.

**Status: PLANNED**

### C. Local Proxy
The local proxy is a FastAPI application served by Uvicorn. It receives provider-compatible requests, identifies eligible content, runs the Python optimization pipeline, and forwards transformed requests through LiteLLM and HTTPX to the intended provider.

The proxy supports Anthropic, OpenAI, Google, Bedrock, and other LiteLLM-compatible providers. Provider-specific adapters or LiteLLM routing configurations translate protocol details, authentication headers, streaming responses, tool calls, tool results, and provider errors.

**Status: PLANNED**

### D. TypeScript SDK

The TypeScript SDK is a lightweight Node.js client for the local Python runtime/proxy. It communicates over HTTP and may start or manage the runtime on behalf of npm-based applications.

Proposed capabilities include:

- Core optimization APIs.
- Middleware and provider adapters.
- Strategy configuration.
- Custom plugin registration.
- Cache and retrieval APIs.
- Typed configuration and typed optimization results.

The SDK should remain thin. Compression, ML inference, Rust native calls, SQLite storage, MCP implementation, and provider routing remain in the Python/Rust runtime.

**Status: PLANNED**

### E. MCP Server

The MCP server is implemented by the Python runtime and exposes native tools to MCP-compatible agents. It is an interface, not a second optimization implementation.

Proposed tools:

- `skimroom_compress` for context optimization.
- `skimroom_retrieve` for original-content or cached-context retrieval.
- `skimroom_stats` for context and cache statistics.
- Additional retrieval, webpage extraction, and cache-inspection tools may follow the same runtime service contract.

Tool schemas should use stable, typed inputs and clearly distinguish optimization requests from cache or retrieval operations.

**Status: PLANNED**

### F. Dashboard

The dashboard is a local web application for operations and inspection.

Planned views include:

- Overall token and cost estimates.
- Token reduction and compression analytics.
- Request-level input and output inspection.
- Agent and session monitoring.
- Cache exploration.
- Compression explainability.
- Context retrieval records.
- Provider usage.
- Benchmarks.
- Configuration management.

The dashboard backend is a local runtime API. It reads the same storage and observability services used by the proxy and SDK; it must not implement or alter optimization logic of its own.

**Status: PLANNED**

---

## 3. Technical Stack

### Core Languages and Build

- Python 3.10+
- Rust 1.95.0
- Maturin
- TypeScript
- Node.js
- uv
- Cargo

### Proxy and Networking

- FastAPI
- Uvicorn
- HTTPX
- LiteLLM

### Storage

- SQLite
- sqlite-vec
- Redis

### Compression and ML

- Tree-sitter
- ONNX Runtime
- PyTorch
- Hugging Face
- HNSWLib
- Qdrant
- Neo4j

### Integrations and Deployment

- Model Context Protocol (MCP)
- LangChain
- LangGraph
- CrewAI
- AutoGen
- Agno
- AWS Strands
- Vercel AI SDK
- Docker
- `docker-bake.hcl`
- `docker-compose.yml`

---

## 4. System Architecture

```mermaid
flowchart LR
    PYCLI[Python skimroom CLI] --> FASTAPI
    NPM[npm skimroom or SDK] -->|HTTP loopback| FASTAPI
    MCP[MCP server tools] --> FASTAPI
    DASH[Dashboard frontend] --> FASTAPI
    WRAPPERS[Agent/framework adapters] --> FASTAPI

    FASTAPI[FastAPI + Uvicorn Python runtime] --> ENGINE[Python optimization engine]
    ENGINE --> DETECT[Content detection]
    ENGINE --> ROUTER[Policy/router]
    ENGINE --> RUSTEXT[Rust native extension via Maturin]
    ENGINE --> ML[Optional ONNX/PyTorch models]
    ENGINE --> SQLITE[SQLite + sqlite-vec]
    ENGINE --> CACHE[Network and document cache]
    ENGINE --> SESSION[Session/context manager]

    RUSTEXT --> COMPRESS[Rust compression crates]
    RUSTEXT --> TREE[Tree-sitter AST parser]
    RUSTEXT --> TOKENS[Rust tokenization]
    ML --> EMBED[Sentence-transformer embeddings]
    SQLITE --> REDIS[Optional Redis shared state]
    FASTAPI --> LITELLM[LiteLLM]
    LITELLM --> HTTPX[HTTPX HTTP/2]
    HTTPX --> PROVIDERS[LLM providers]
```

### CLI and Command Management

The Python CLI parses commands, loads configuration, resolves local paths, starts or connects to Uvicorn, communicates with runtime lifecycle services, and renders terminal output. Commands use typed Python service boundaries rather than shelling out to implementation modules.

The npm package is a Node.js shim. It discovers or starts the Python runtime, forwards HTTP requests, exposes framework middleware, and keeps native TypeScript package surface small. It should not duplicate Python policy or strategy logic.

**Public interface:** typed command actions, exit codes, stdout/stderr contracts.  
**Internal dependencies:** runtime lifecycle, configuration, storage, proxy process management.  
**Extension points:** command registration and output formatters.

### Runtime Lifecycle

The lifecycle service owns runtime startup, configuration loading, proxy process or in-process host startup, storage migration, background maintenance, and orderly shutdown.

It has no provider-specific protocol knowledge. It should expose health and diagnostic results that all interfaces can consume.

Python runtime startup owns virtual environment state, uv-managed dependencies, Uvicorn configuration, Maturin-loaded native wheels, SQLite migrations, optional Redis connection, and ML model lazy loading.

### Proxy Server

The FastAPI proxy receives HTTP requests only on loopback by default. Uvicorn hosts the ASGI application. FastAPI validates and routes requests, LiteLLM selects provider behavior, and HTTPX forwards HTTP/2 streaming and non-streaming requests.

The proxy must separate:

- Request content eligible for optimization.
- Provider metadata that must be preserved.
- Authentication and transport data that must never enter optimization storage.
- Response content that may require streaming passthrough or post-processing.

An optimization failure must not silently alter provider requests. The default policy should be fail-open or fail-safe according to provider and security class, with explicit result reporting.

### Provider Adapters

Adapters isolate provider APIs behind a common request/response abstraction.

Their responsibilities include:

- Provider URL resolution.
- Header and credential handling.
- Message, role, tool-call, tool-result, image, and system-prompt mapping.
- Streaming/SSE behavior.
- Provider error normalization.
- Provider usage metadata extraction.
- Prompt-cache-prefix hints.

Adapters do not own compression or cache policies. Provider adapters should expose capabilities so the engine can determine whether a transformation is safe.

**Public interface:** prepare request, forward request, consume streaming or non-streaming response, extract provider metadata.  
**Error boundary:** provider-specific transport and protocol errors are normalized at this boundary.

### Core Optimization Engine

The engine converts a typed optimization input into a result containing:

- The provider-visible optimized representation.
- Token estimates for original and optimized content.
- Applied strategies and skip reasons.
- Reversible references.
- Cache and deduplication decisions.
- Warnings and errors.
- Strategy timing and resource metrics.

The engine is asynchronous for I/O-bound work and bounded-synchronous for CPU-bound native strategies. Native Rust operations cross the Maturin/PyO3 boundary by reference or value as measured copies require. Its public Python API must not depend on CLI, MCP, or dashboard framework types.

The Rust boundary should receive small typed data structures or bounded text buffers, return typed optimization output and metrics, and avoid exposing unstable Rust types or memory ownership to HTTP callers. Performance-sensitive token counting, compression, and Tree-sitter parsing should not be reimplemented in Python.

### Content Detection

Detection classifies content before transforming it. Inputs can include HTML, JSON, source code, terminal output, logs, plain text, tool results, and mixed payloads.

Detection can use MIME hints, structure signatures, size limits, encoding checks, and conservative heuristics. It must report confidence and should never transform a type when capability is uncertain.

### Compression and Optimization Strategies

Strategies implement a common interface but remain independently maintainable. Initial categories include:

- Structural extraction and boilerplate removal.
- Log and tool-output summarization.
- Whitespace and redundant formatting normalization.
- Duplicate block elimination.
- Conversation/context compaction.
- Relevant-context extraction.
- Reversible range or record substitution.
- Provider-specific token prefix preservation.

Rust Cargo crates provide performance-critical implementations for tokenization, AST/structural parsing, and extractive compression. Tree-sitter drives `CodeCompressor` across Python, TypeScript/JavaScript, Go, Rust, Java, and C++. Python orchestration adds content routing and model lifecycle.

Optional local ML components run prose compression models such as `Kompress-v2-base` or equivalent models through ONNX Runtime or PyTorch. Hugging Face supplies model access and sentence-transformer embeddings. Apple MPS and CUDA are optional acceleration targets, not base requirements.

A strategy declares eligibility, mutability, reversibility, token impact, and provider compatibility. Strategies may be policy-ordered and may short-circuit for a content type or token budget.

Semantic summarization should remain optional and plugin-based. The initial architecture must not require an external model or embedding system.

### Reversible Content Storage

A reversible optimization record maps stable references to original content and applied transforms. References are provider-safe opaque values and must not expose raw content in provider-visible prompts.

Original content is stored only as needed and according to retention policy. Retrieval occurs through local SDK/MCP/dashboard APIs and authenticated local endpoints, not by adding original content back to provider requests unless a strategy is explicitly designed to do so.

### Document Cache

The document cache stores processed documents and their retrieval metadata separately from network responses.

Entries include original hash, processed representation, content type, source metadata, processing policy, token estimates, timestamps, and invalidation state.

A cache hit avoids reprocessing a document but does not necessarily avoid provider-visible tokens. A context that is resent to a provider is still LLM-visible even if Skimroom reused a processed copy locally.

### Semantic and Exact Deduplication

Exact deduplication uses cryptographic and structural hashes. It is deterministic and should be applied before more expensive processing.

Semantic deduplication compares meaning or embedding similarity. It is not part of the initial mandatory engine and should use an explicitly configured plugin. Semantic deduplication never declares a provider cache hit; it is a local decision to replace or reference content.

### Context Retrieval

Retrieval identifies relevant context under a token budget using metadata and optional semantic ranking. Initial implementation should use session references, exact document identifiers, and typed metadata. Semantic retrieval can be added without changing the core request contract.

Retrieval never automatically injects content into a provider request unless the caller or policy authorizes it.

### Session and Context Management

Sessions associate requests, optimization records, document references, deduplication state, and policy choices. Session identifiers are local and should not be forwarded to providers unless intentionally configured for provider-visible metadata.

The session manager owns expiration and aggregation boundaries. It must not infer sensitive state or user identity.

### Token-Budget Management

The budget manager combines provider limits, local policy, and strategy priorities to decide how much context can be retained. It must distinguish:

- Estimated local tokens.
- Provider-reported prompt tokens.
- Provider-reported cache read/write tokens.
- Strategy overhead and retrieval latency.

No strategy should consume the entire budget before a final policy check.

### Web Extraction

Web extraction retrieves a webpage only through an explicit allowlisted or policy-controlled operation. It should reject private-network targets, credential-bearing URLs, unsafe redirects, and unsupported content types.

The extraction pipeline parses untrusted HTML, sanitizes it, extracts relevant text and structure, stores the original according to policy, and passes a processing result to the engine.

Web extraction must not be an implicit browser or network action triggered by plain text.

### SDK and Middleware
The TypeScript SDK wraps the local runtime HTTP API with typed convenience APIs and provider/framework middleware. Middleware should mutate or annotate only the request shape it owns and expose optimization decisions to callers.

Agent/framework adapters for LangChain, LangGraph, CrewAI, AutoGen, Agno, AWS Strands, and Vercel AI SDK remain thin integration layers. They translate framework events into runtime HTTP requests and do not own compression, cache, or storage state.

The HTTP boundary is the contract between Node.js and Python. It must use typed request/response schemas, bounded payload sizes, stable error codes, and loopback authentication. Cross-process calls may fail independently, while direct Python SDK use does not require Node.js.

### Dashboard API and Frontend

The dashboard backend exposes read-oriented APIs plus explicitly authorized configuration and maintenance operations. The frontend remains a presentation layer and uses no duplicate optimization logic.

### Configuration

Configuration is resolved in a documented precedence order:

1. Built-in safe defaults.
2. User-wide local profile.
3. Project/workspace profile.
4. Environment variables.
5. Command or SDK runtime overrides.

Sensitive values are referenced through environment variables or the OS secret store where available, not written into normal configuration.

### Observability and Analytics

Observability records timing, token estimates, strategy decisions, cache outcomes, provider usage, and errors. Prompt and response content should not be logged by default. Debug modes require explicit opt-in and retention limits.

Observability must separate recorded metrics from reversible or original content storage.

---

## 5. Core Data Flows

### 5.1 Agent Request Through the Proxy

```mermaid
sequenceDiagram
    participant Agent
    participant Node
    participant FastAPI
    participant Detector
    participant Engine
    participant Rust
    participant LiteLLM
    participant HTTPX
    participant Provider

    Agent->>Node: SDK/framework call
    Node->>FastAPI: Optional HTTP loopback request
    Agent->>FastAPI: Direct provider-compatible request
    FastAPI->>FastAPI: Authenticate and resolve policy
    FastAPI->>Detector: Classify eligible content
    Detector->>Engine: Detection results
    Engine->>Engine: Cache, deduplicate, optimize
    Engine->>Rust: Native compression/tokenization
    Rust-->>Engine: Optimized data plus metrics
    Engine->>LiteLLM: Optimized request and metadata
    LiteLLM->>HTTPX: Unified provider routing
    HTTPX->>Provider: HTTP/2 streaming request
    Provider-->>HTTPX: Streaming or complete response
    HTTPX-->>LiteLLM: Provider response
    LiteLLM-->>FastAPI: Normalized response
    FastAPI-->>Node: JSON or provider-compatible HTTP
    FastAPI-->>Agent: Provider-compatible response
    FastAPI->>FastAPI: Record privacy-safe metrics
```

An adapter may not optimize data if the provider protocol marks it as unsupported or semantically required. The engine reports each skipped region and reason.

### 5.2 Content Detection and Optimization

```mermaid
flowchart TD
    Input[Request content] --> Mime[MIME and structural hints]
    Mime --> Classify[Detect content type]
    Classify --> Policy[Select policy and budget]
    Policy --> Eligibility[Strategy eligibility]
    Eligibility --> Exact[Exact dedupe and cache lookup]
    Exact -->|Miss| Compose[Compose strategies]
    Exact -->|Hit| Reuse[Reuse processed representation]
    Compose --> Validate[Validate provider compatibility]
    Validate --> Estimate[Estimate tokens and latency]
    Estimate --> Result[Return optimized request]
```

This flow is policy-driven. Detection is not a guarantee that optimization is safe or beneficial.

### 5.3 Reversible Compression and Retrieval

For reversible strategies, the runtime:

1. Generates a stable replacement or reference.
2. Stores the original or a lossless segment in encrypted or access-controlled local storage when policy permits.
3. Writes an optimization record linking source hash, segments, strategy, and timestamp.
4. Returns the provider-visible replacement.

Retrieval requires a local SDK/MCP/dashboard identity and authorization. The original is not automatically sent back to a provider.

### 5.4 Repeated Tool-Output Deduplication

Tool outputs are candidates for exact deduplication across a session or configured scope. The first occurrence is retained; later occurrences may be replaced with a local reference or a concise repeated-output marker.

If provider protocol semantics require the full tool result at each turn, exact deduplication must skip the region. Replacing tool history in provider-visible input is distinct from local storage deduplication.

### 5.5 Persistent Cache Lookup and Revalidation

Network caching, processed-document caching, and optimization caching operate independently:

- **Network cache:** stores HTTP response or web-fetch metadata and honors HTTP freshness/revalidation.
- **Processed-document cache:** stores the result of parsing and optimizing a document.
- **Provider cache:** exists on the provider and depends on provider-visible prompt prefix stability.

Lookups should include source identity, content hash, extraction or processing policy version, and applicable policy. Source revalidation uses conditional HTTP headers where possible. Policy or parser changes should invalidate processed representations without discarding original content automatically.

### 5.6 Session-Aware Context Reuse

A session can reuse optimization decisions and document references. It must verify context source, scope, budget, and provider compatibility before reuse.

Session reuse is different from semantic caching:

- Session reuse is scoped to one or more explicit local sessions.
- Semantic caching asks whether another context means approximately the same thing.
- Exact deduplication asks whether content is byte or structurally identical.
- Provider-side prompt caching depends on the provider receiving a stable visible prefix.

### 5.7 Query-Aware Webpage Retrieval

Webpage retrieval should extract a document once and then rank relevant sections against the caller's query. The document cache stores the source and extracted representation; the retrieval layer creates a view for the token budget.

Network cache-hit status and retrieval relevance are separate outputs. A retrieved result can still cause provider-visible context to differ across requests.

### 5.8 SDK-Based Optimization

An SDK caller supplies typed content and an optional session, policy, and cache scope. The TypeScript SDK sends this request to the local Python FastAPI runtime and receives the optimized representation plus metadata. Middleware may integrate this operation at framework boundaries.

The npm SDK may spawn or connect to the Python runtime, but it must not require a separate dashboard or duplicate the optimization engine.

### 5.9 MCP-Based Optimization and Retrieval

MCP tools authenticate to the local MCP host, validate typed inputs, call runtime services, and return a bounded result. Raw original content is exposed only by a retrieval tool with explicit authorization and retention controls.

### 5.10 Dashboard Analytics and Request Inspection

The dashboard reads optimization records and request statistics rather than re-running transformations. It joins provider usage, local token estimates, session metadata, and reversible references for explainability.

Prompt response previews are disabled or redacted by default. Any content preview feature must require explicit opt-in and a retention policy.

### Boundary Trade-offs

The Maturin/PyO3 FFI boundary keeps Rust data-copy and ownership costs explicit. Python calls native functions for bounded text buffers or typed value objects; Rust returns plain typed results and metrics rather than owning Python objects or leaking memory pointers. FFI overhead is profiled independently, and Python orchestration must not call native code for every tiny text segment.

The HTTP/IPC boundary keeps Node.js frameworks and the npm shim independent of Python process memory. Requests use loopback HTTP, typed JSON/provider-compatible payloads, size limits, authentication, and stable error codes. The Node process may start or discover Uvicorn, but it never embeds the Rust or ML runtime. HTTP overhead is separate from FFI overhead and is measured in SDK benchmarks.

---

## 6. Storage and Data Model

SQLite is the default local persistent store. It owns local cache metadata, session state, telemetry summaries, reversible payload references, Compressed Cache Retrieval payloads, and sqlite-vec vector memory. Durable blobs or original files may remain separate or use bounded SQLite blob storage; the final split should be measured before implementation.

Redis is an optional extra for multi-replica or shared-state deployments. It must not be required for local-first operation and must not become the source of truth for SQLite-backed cache records or original content. Optional HNSWLib, Qdrant, or Neo4j backends may replace or augment sqlite-vec only for explicitly configured deployments.

### Proposed Entities

| Entity | Purpose |
|---|---|
| `cached_documents` | Source identity, content type, status, timestamps, and policy version |
| `original_content` | Optional reversible or source-preserving payload |
| `optimized_representations` | Processed representation and token/latency metadata |
| `cache_metadata` | Key, TTL, freshness, revalidation, and scope |
| `content_hashes` | Exact or structural hashes and deduplication references |
| `sessions` | Local session identity, scope, timestamps, and policy |
| `context_references` | Links between sessions, documents, and optimization records |
| `optimization_records` | Strategies, decisions, skipped regions, measurements, and reversibility |
| `request_statistics` | Provider, timing, token estimates, and provider-reported usage |
| `configuration_profiles` | Immutable or versioned effective configuration |

### Cache Keys

Cache keys should include at least:

- Source identity or stable content hash.
- Processing policy identifier and version.
- Strategy configuration hash.
- Extraction or parser version.
- Session scope where reuse is session-specific.
- Provider protocol or capability profile where provider-visible representation differs.

User prompts should not be used directly as plaintext filenames or cache keys. Use a cryptographic hash and store access metadata separately.

### TTL and Invalidation

- HTTP/network entries follow source cache directives and ETag/Last-Modified revalidation.
- Processed-document entries invalidate on parser, policy, or strategy version changes.
- Session context expires by inactivity and configurable retention.
- Optimization records are retained according to privacy policy and their original-content dependency.
- Statistics may outlive reversible content in aggregated form.

### Data Isolation

Workspace, user, agent, and session caches should be isolated unless a caller explicitly enables reuse across scopes. Project caches must not access user-wide credentials or private session content.

### Cleanup

Cleanup runs at startup and on a local maintenance schedule. Policies include maximum database size, maximum original-content size, maximum entry age, TTL, and maximum session count. The implementation must make cleanup outcomes visible to the CLI and dashboard.

### Schema Migrations

SQLite migrations should be transactional and forward-only, with backup or export support before destructive migrations. Migration failures must prevent new writes and present a clear diagnostic.

---

## 7. Security and Privacy

### Architectural Requirements

- Provider credentials remain with provider adapters and are never written to optimization records or dashboards.
- The proxy binds to loopback only unless explicitly overridden and should require a local authentication token for non-loopback deployment.
- Prompt and response bodies are not logged by default.
- Cache entries are scoped and cannot cross workspace or session boundaries without explicit policy.
- Original content storage is opt-in or minimized according to the reversible-strategy policy.
- Web fetches prevent SSRF and private-network access by validating resolved addresses and redirects.
- Webpage content is treated as untrusted and is parsed and sanitized before storage or rendering.
- DNS rebinding and redirected hosts are revalidated, not only the original URL.
- Dashboard endpoints use loopback binding and local authorization by default.
- The proxy strips or preserves provider authorization headers according to adapter rules; credentials must not appear in URLs or analytics.
- Cache keys and stored metadata avoid plaintext prompt and response content.
- Telemetry is local-first and opt-in for external export.
- Sensitive fields are excluded from request statistics unless explicit debug capture is enabled.

### Future Hardening

The following are not assumed to exist in the initial implementation:

- OS-level secure enclave or hardware-backed secret storage.
- Full encrypted local storage.
- Enterprise identity integration.
- Remote audit logging.
- Sandboxed HTML rendering.
- Formal threat isolation for custom plugins.
- End-to-end privacy proofs for third-party provider traffic.

Python custom plugins execute in the Python runtime process. Rust native plugins are loaded through Maturin/PyO3 or are built into the Python wheel. TypeScript SDK middleware executes in the Node.js process and crosses the HTTP boundary. Initial plugin APIs must therefore document that plugins are trusted code and can read runtime inputs exposed to them; process or sandbox isolation is future hardening.

---

## 8. Performance and Optimization Principles

Skimroom success is measured across distinct dimensions:

| Metric | Measurement |
|---|---|
| Original versus optimized token count | Local count plus provider-reported prompt usage |
| Provider cache read/write tokens | Provider response metadata |
| Optimization latency | Per-strategy and end-to-end percentile timing |
| Cache hit rate | Exact, processed-document, network, and provider cache separately |
| Compression ratio | Original representation size versus provider-visible representation size |
| Retrieval latency | Extraction, ranking, and response assembly time |
| Information preservation | Strategy-specific fixtures and human or automated quality checks |
| Answer correctness | Repeatable benchmark cases; never inferred from token reduction alone |
| Runtime memory | Peak and steady-state process measurements |
| Monetary estimate | Provider usage and configured provider pricing |

Token reduction should not be reported as network savings or provider cost savings without provider-reported evidence. Network caching may reduce fetches but add no context savings if the document is resent in full.

Optimization should preserve stable provider-cache prefixes. Rewrites must occur at or after controlled suffix boundaries unless provider data shows that prefix changes do not affect cache behavior.

Every strategy should expose:

- A deterministic eligibility check.
- A bounded input and output shape.
- A unit fixture set.
- A quality-risk description.
- A benchmark or evaluation fixture.
- Skip reasons and measurement metadata.

### Provider Cache Reality

Provider-side prompt caching is based on the provider's view of the request. Skimroom cannot cause a cache hit merely by avoiding work locally. Provider-adapter cache hints and stable prefix construction are required to preserve cache opportunities.

---

## 9. Proposed Repository Structure

This structure is proposed until implementation demonstrates a different layout. It is intentionally not a set of packages to create as part of the initial design milestone.

```text
skimroom/
├── crates/
│   ├── skimroom-core/        # Rust compression and optimization primitives
│   ├── skimroom-tokenizer/   # Rust tokenization and counting
│   ├── skimroom-parser/      # Tree-sitter AST and structural parsing
│   └── skimroom-python/      # Maturin/PyO3 CPython bindings
├── src/
│   └── skimroom/
│       ├── cli/              # Python skimroom command and lifecycle
│       ├── proxy/            # FastAPI routes and Uvicorn app
│       ├── engine/           # Python routing, policies, and ML orchestration
│       ├── providers/        # LiteLLM/HTTPX configuration and adapters
│       ├── compression/      # Rust bindings and optional ML compressors
│       ├── retrieval/        # SQLite/sqlite-vec and optional backends
│       ├── storage/          # SQLite, cache, sessions, and migrations
│       ├── mcp/              # MCP server and native tools
│       ├── wrappers/         # Agent/framework adapter integrations
│       ├── web/              # Web extraction and SSRF-safe fetching
│       └── observability/    # Metrics and privacy-safe logging
├── packages/
│   └── sdk/                  # Lightweight TypeScript/npm shim and middleware
├── dashboard/
│   ├── frontend/             # Dashboard web UI
│   └── api/                  # FastAPI dashboard routes
├── tests/
│   ├── python/
│   ├── rust/
│   ├── sdk/
│   ├── integration/
│   ├── security/
│   └── provider-contracts/
├── benchmarks/
├── examples/
├── docker/
│   ├── docker-bake.hcl
│   └── docker-compose.yml
├── docs/
├── scripts/
├── .github/
├── Cargo.toml
├── pyproject.toml
├── uv.lock
├── package.json
├── pnpm-workspace.yaml
├── ARCHITECTURE.md
└── README.md
```

The structure should remain workspace-light. Major directories should not become packages until independent publication or build boundaries justify them.

- `crates/`: Rust performance crates and Maturin/PyO3 bindings.
- `src/skimroom/`: primary Python runtime, CLI, proxy, engine, integrations, storage, and MCP server.
- `packages/sdk/`: lightweight TypeScript/npm package and framework middleware.
- `dashboard/`: dashboard frontend and shared FastAPI backend routes.
- `docker/`: container and team-deployment configuration.
- `compression`: Rust native hot paths plus optional ONNX/PyTorch ML engines.
- `retrieval`: SQLite/sqlite-vec memory and optional HNSWLib, Qdrant, or Neo4j plugins.
- `storage`: SQLite migrations, cache metadata, sessions, reversible payloads, and optional Redis adapters.
- `wrappers`: first-party framework integrations.
- `tests`: language-native and cross-boundary test suites.
- `benchmarks`: reproducible benchmark datasets and harnesses.
- `examples`: SDK and provider integrations for development.
- `docs`: usage and contributor documentation that does not claim unimplemented features.

---

## 10. Public Developer Experience

The following examples are proposed interfaces, not evidence of implemented commands or APIs.

### Installation

```bash
uv tool install skimroom
# or
pipx install skimroom
```

Node.js users may install the lightweight npm shim:

```bash
npm install -g skimroom
# or
npm install @skimroom/sdk
```

The npm package may discover or start the Python runtime but does not implement the optimization engine.
### Diagnostics

```bash
skimroom doctor
```

Expected output should identify runtime compatibility, proxy state, configuration source, storage health, provider adapter availability, and security warnings.

### Wrap an Agent

```bash
skimroom wrap --agent claude
```

The command should preserve the original configuration and make restoration explicit and reversible.

### Unwrap an Agent

```bash
skimroom unwrap --agent claude
```

### Start the Proxy

```bash
skimroom proxy start
```

The proxy should provide bind address and authentication status without exposing credentials.

### Install MCP Integration

```bash
skimroom mcp install
```

The exact integration target must remain agent-specific and should be reviewed before implementation.

### Open the Dashboard

```bash
skimroom dashboard open
```

### SDK Concept

```ts
import { createSkimroom } from "@skimroom/sdk";

const skimroom = await createSkimroom({
  profile: "local-default",
  cache: {
    scope: "session",
  },
});

const result = await skimroom.optimize({
  content: toolOutput,
  contentType: "terminal-output",
  sessionId: "optional-local-session",
  tokenBudget: 2_000,
});

console.log(result.providerVisible);
console.log(result.statistics);
```

The final SDK package name, option names, and result shape are unresolved.

### Optimization Policy

```yaml
profile: local-default
maxOptimizedContextTokens: 12000
allowSemanticDeduplication: false
allowExternalEmbeddings: false
strategies:
  - exact-deduplication
  - reversible-tool-output
  - structural-html-extraction
sessionReuse: true
reversibleStorage: true
originalRetentionDays: 7
telemetry: local
```

Final configuration syntax is not established. YAML is only an example and should not imply that policy parsing has been implemented.

---

## 11. Architecture Evolution

### Status Definitions

| Status | Meaning |
|---|---|
| **PLANNED** | Designed but not implemented |
| **IN PROGRESS** | Currently being implemented |
| **IMPLEMENTED** | Available in the codebase with code-level evidence |
| **DEFERRED** | Intentionally postponed |
| **REVISED** | Changed from an earlier documented design |

### Initial Component Status

| Component | Status |
|---|---|
| Python CLI/runtime | REVISED |
| Rust Cargo crates | PLANNED |
| Maturin/PyO3 bindings | PLANNED |
| FastAPI/Uvicorn proxy | PLANNED |
| LiteLLM/HTTPX provider routing | PLANNED |
| npm TypeScript shim/SDK | REVISED |
| Runtime lifecycle | PLANNED |
| Local proxy | PLANNED |
| Provider adapters | PLANNED |
| Core optimization engine | PLANNED |
| Content detection | PLANNED |
| Optimization strategies | PLANNED |
| Reversible content storage | PLANNED |
| Document cache | PLANNED |
| Exact deduplication | PLANNED |
| Semantic deduplication | PLANNED |
| Context retrieval | PLANNED |
| Session/context management | PLANNED |
| Token-budget management | PLANNED |
| Web extraction | PLANNED |
| MCP server | PLANNED |
| Agent/framework adapters | PLANNED |
| Docker team proxy | PLANNED |
| SQLite/sqlite-vec storage | PLANNED |
| Optional Redis/shared state | PLANNED |
| Optional ONNX/PyTorch models | PLANNED |
| Optional HNSWLib/Qdrant/Neo4j | PLANNED |
| Dashboard frontend/backend | PLANNED |
| Configuration management | PLANNED |
| Observability and analytics | PLANNED |

### Documentation Update Rules

1. Update this document whenever a milestone materially changes architecture.
2. Reflect actual code rather than intended assumptions.
3. Record important decisions and their reasoning.
4. Update the repository structure when implementation differs from the proposal.
5. Update component responsibilities and data flows when implementation boundaries change.
6. Remove obsolete assumptions.
7. Keep unresolved decisions explicit.
8. Never mark a capability implemented without code-level evidence.
9. Document architecture changes in the same milestone as implementation.
10. Add status, migration, and compatibility notes for significant revisions.

---

## 12. Initial Unresolved Decisions

The following decisions require implementation evidence or human approval:

- Exact minimum supported Node.js LTS version for the npm shim.
- Whether `uv tool install`, `pipx`, and pip expose identical Python runtime behavior.
- Native wheel coverage for supported operating systems and architectures.
- Stable-ABI support and Python version range for Maturin/PyO3 releases.
- Rust 1.95.0 compatibility with Cargo dependencies and target-specific crates.
- Exact FastAPI route and provider protocol contract.
- LiteLLM release pin and provider adapter behavior.
- SQLite migration driver and sqlite-vec package/API.
- Redis deployment authentication and shared-state consistency model.
- Base versus optional ML extra packaging and model download policy.
- Exact local prose model choice and supported Apple MPS/CUDA configurations.
- Which sentence-transformer model and embedding dimensions ship by default.
- HNSWLib, Qdrant, or Neo4j backend selection criteria.
- Docker image size, target CPU architecture, and model/SQLite volume strategy.
- Local vs provider-specific tokenization strategy.
- Whether provider usage data can be normalized for all supported providers.
- Dashboard framework and build distribution.
- Monorepo package split and npm package names.
- MCP transport and installation conventions.
- Agent wrap/unwrap support and whether configuration changes are provider-specific.
- Encrypted local storage requirement and implementation.
- Exact reversible-storage representation.
- Semantic embedding provider and embedding data policy.
- External telemetry and crash reporting, if any.
- Benchmark datasets and quality-evaluation methodology.
- Cache maximum size and retention defaults.
- Proxy authentication mechanism for local callers.
- Pricing and provider-cost estimation availability.

Until resolved, implementations should use conservative defaults: loopback-only networking, no external telemetry, no semantic embeddings, no plaintext prompt logging, bounded cache sizes, explicit original-content retention, and fail-safely when transformations cannot be validated.
