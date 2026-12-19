# ADR 0005: Local proxy foundation and provider adapters

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Skimroom needs a local HTTP proxy between AI agents and LLM providers. The first milestone is
a correctness-first foundation for Anthropic's Messages API, with these constraints:

- Transparent forwarding is the default. The proxy must not silently rewrite provider
  requests, compact JSON, compress tool schemas or system instructions, or convert streaming
  responses.
- Provider-specific behavior must live behind a provider adapter so OpenAI, Google, or others
  can be added later without rewriting the proxy transport.
- The proxy must be loopback-only, must not become an open proxy, must get the upstream
  destination only from trusted configuration, and must not log prompts, responses, or API
  keys.
- Streaming must preserve the provider's bytes, including fragmented chunks and SSE framing,
  with backpressure and cancellation propagation.
- The existing optimization engine must be reachable through a clear extension point without
  being invoked to rewrite live provider traffic in this milestone.

## Decision

### Transport

Use Node's native `node:http` and `node:https` modules with no runtime dependencies. They
provide HTTP server/client behavior, socket lifecycle events, streaming, and backpressure that
the proxy needs. The proxy binds to loopback only (`127.0.0.1` by default; `::1`, `localhost`,
and other `127.0.0.0/8` addresses are accepted, everything else is rejected). The actual
listening address is exposed after startup, and port `0` requests an ephemeral port. `stop()`
stops accepting connections, drains in-flight requests up to a grace period, then destroys
remaining connections and upstream requests.

### Provider adapter contract

`ProviderAdapter` (`src/providers/provider.ts`) defines routes, request validation,
provider metadata extraction, upstream header construction, provider-shaped error responses,
and HTTP-status-to-error-category mapping. The transport knows nothing about Anthropic paths
or headers.

The Anthropic adapter (`src/providers/anthropic.ts`) supports:

- `POST /v1/messages`
- `POST /v1/messages/count_tokens`

Validation checks only what routing and safe metadata need: JSON content type, an
`x-api-key` or `Authorization` header, an `anthropic-version` header, a JSON object body with
a model string and messages array, and an optional boolean `stream`. The original request body
is forwarded byte-for-byte with a recomputed `Content-Length`; the request path and query
string are preserved; provider headers (`x-api-key`, `Authorization`, `anthropic-version`,
`anthropic-beta`, workspace/user headers, and end-to-end headers) are forwarded verbatim.
Hop-by-hop headers, headers listed in `Connection`, `Host`, `Forwarded`, `Via`,
`X-Forwarded-*`, `X-Real-IP`, and similar forwarding headers are stripped. Incoming requests
must carry a loopback `Host` header (loopback host or `127.0.0.0/8`, optional port); others are
rejected locally as a DNS-rebinding hardening measure. The upstream origin comes only from the
trusted `upstreamBaseUrl` option (or the adapter's official default); client request targets
must be origin-form paths, and absolute-form, scheme-relative, backslash, and dot-segment
targets are rejected.

### Observe-only optimization integration

`ProxyOptimizationMiddleware` receives only content-free metadata (provider, route, method,
request size, model, streaming flag, message count, system/tool presence). It deliberately does
not receive the request body or headers, so it cannot silently rewrite a provider request. The
default middleware reports candidate areas (`system`, `messages`, `tools`) and marks
`transformed: false`. A Skimroom engine may be attached for future stages, but it is never
invoked in observe-only mode. An asynchronous observer is raced against client disconnect and
shutdown cancellation; once cancelled, a late observer result cannot forward a request. Any
future transformation needs its own explicit, validated stage with retention and
provider-specific guarantees rather than changes to this path.

### Streaming and failures

Upstream responses are piped to the client without parsing or re-serializing them. SSE byte
content (including data written across fragmented chunks or empty writes), comments, pings,
and whitespace arrive unchanged; data is forwarded incrementally, and transport-level TCP/HTTP
chunk boundaries are not promised. Backpressure is inherited from Node stream piping. Client
disconnects destroy the upstream response and request; upstream failures mid-stream destroy the
downstream response. Request bodies have a size limit and a receive timeout; upstream sockets
have an inactivity timeout. Concurrent `start()` calls are serialized so only one listener can
exist, and forced shutdown cancels pending observers before destroying sockets. Incoming and
upstream requests are never automatically retried because LLM requests are non-idempotent and
a provider may have already processed them. Provider error responses (status, body,
`request-id`, `retry-after`, rate-limit headers) are propagated unchanged when they reach the
proxy.

### Observability and privacy

Observability is a content-free, in-memory ring buffer (configurable bound and optional
`onRecord` callback, or disabled). Records contain request ID, provider, model when available
(length-capped), method, the matched provider route path or a fixed placeholder for unsupported
requests, supported/not-supported status, request status, response status, request/response
bytes, time to first byte, duration, streaming flag, error category, optimization mode,
`transformed: false`, and bounded candidate areas. They never contain prompts, responses,
arbitrary request-path text, query strings, headers, credentials, or bodies. The internal
status endpoint (`GET /__skimroom/status`) is loopback-only and returns runtime diagnostics.
Local error responses use the Anthropic error envelope with a generic message and request ID;
internal causes and upstream URLs are not exposed.

### CLI

`skimroom proxy start [--host <loopback>] [--port <port>] [--upstream-url <url>]` runs in the
foreground, prints the actual runtime diagnostics (status, provider, address, mode,
optimization), and stops gracefully on `SIGINT`/`SIGTERM`. `skimroom proxy status [--url
<loopback-url>]` probes the status endpoint. There is no daemon mode, no agent wrapper, and no
configuration file in this milestone. `--upstream-url` is a trusted local operator flag
intended for local development and tests; clients can never influence it.

## Consequences

- Adding OpenAI or Google adapters requires a new `ProviderAdapter` implementation and CLI or
  library wiring, not transport changes.
- The observe-only proxy makes no optimization or token-saving claim. Byte records measure
  traffic; no token counts are reported.
- There is no TLS termination, no authentication on the local port beyond binding to loopback,
  and no multi-user isolation. Other local processes can reach the proxy on the loopback port,
  just as they can reach other local services.
- Request bodies are buffered in memory up to the configured limit and copied for validation
  and forwarding; there is no separate concurrency cap. Compressed request bodies are rejected
  by local JSON validation rather than decoded. An async observer's promise is detached rather
  than force-cancelled on abort; late results and rejections are ignored. Forced-shutdown
  cancellation is recorded as `aborted`/`client-disconnected`.
- Durable observability, request inspection, configuration files, background daemons, and
  optimization transforms are intentionally out of scope for this milestone.
- Streaming correctness is verified against local mock upstreams; no real provider credits are
  used in tests.

## Addendum (2026-12-19): live tool-result transformation stage

The observe-only default and its content-free contract are unchanged. A separate, explicitly
enabled transformation stage was added for Anthropic `tool_result` string content; it is
opt-in, bypasses the observe-only middleware for rewriting, reuses the shared engine, requires
durable storage for lossy output, and preserves exact original bytes whenever no transformation
applies. It is documented in [ADR 0007](0007-live-tool-result-optimization.md), which supersedes
the "no live transformation" statements above only for that whitelisted content. Whole-request
JSON compaction, tool-schema compression, SSE rewriting, other content areas, and other
providers remain unimplemented.

## Alternatives considered

- **Express/Fastify or HTTP proxy libraries:** rejected for the foundation; native Node HTTP
  handles the required forwarding, streaming, backpressure, and lifecycle without adding
  runtime dependencies.
- **Generic pass-through proxy:** rejected; an unrestricted proxy can be abused as an open
  proxy and cannot enforce provider routes or header policy.
- **Transforming requests in the first milestone:** rejected; live rewrite of tool schemas,
  system prompts, or multimodal content needs provider-specific validation and preservation
  guarantees that do not exist yet.
- **Automatic retries:** rejected for non-idempotent LLM requests.
- **Daemon mode now:** rejected; foreground lifecycle is reliable across Windows and Linux and
  matches the first usage; daemonization can be added later if needed.
