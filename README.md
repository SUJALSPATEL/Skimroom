# Skimroom

Skimroom is a local-first optimization runtime for the context that AI agents and applications
send to LLM providers. Its job is to reduce avoidable LLM-visible input without changing what
the content means, and to report measurements instead of claims.

Skimroom is at an early stage. The current release implements the core optimization engine, two
strategies, reversible retention of original content, durable storage, token measurement with an
optional model-aware OpenAI-compatible token estimator, and a **local proxy foundation** for
the Anthropic Messages API (loopback-only, observe-only, streaming-preserving). The proxy does
not transform provider requests yet. Proxy optimization transforms, the MCP server, dashboard,
framework middleware, and agent wrappers described in [ARCHITECTURE.md](ARCHITECTURE.md) are
planned and are **not** available yet.

## What works today

- A typed, asynchronous optimization engine with an extensible strategy interface.
- `json-compaction`: removes insignificant whitespace from JSON. Values are preserved exactly
  as the JSON parser and serializer represent them. The transform is lossless in JSON
  semantics but is **not** byte-for-byte reversible, and the metadata says so.
- `log-compaction`: collapses runs of structurally identical log lines using conservative,
  field-aware normalization of volatile fields only (timestamps, timing keys, correlation ids,
  addresses). Severity, status codes, exit codes, counters, diagnostic lines, exception classes,
  and stack frames are preserved, the first and last line of each run are kept, and the exact
  original is retained and retrievable.
- Content-addressed retention of original content behind opaque `skimroom://v1/<sha256>`
  references, with integrity checks and typed retrieval errors. Two stores implement the same
  interface: an in-memory store (LRU + TTL) and a durable filesystem store that survives
  process restarts.
- `createSkimroom`: a convenience API that optimizes and retrieves originals from one instance,
  with explicit storage configuration (including a durable directory) and an optional reusable
  `tokenEstimator`.
- Accurate UTF-8 byte statistics for every call.
- Token measurement when you supply a `TokenEstimator`: estimator identity (tokenizer,
  version, model, encoding), counting scope, original/optimized counts, and signed token
  savings (negative savings are reported, not clamped). A broken estimator becomes a warning
  and never fails the optimization.
- An optional, local, model-aware **OpenAI-compatible token estimator**
  (`skimroom/tokenizers/openai`, backed by the pure-JavaScript `gpt-tokenizer` package). It
  covers 131 verified OpenAI model IDs across 7 encodings, rejects unverified models with
  `UnsupportedModelError`, runs fully offline, and is **not** loaded by the root import.
- Repeatable benchmarks: byte reduction and storage latency (`npm run benchmark`), token-aware
  optimization results, tokenizer initialization/throughput/overhead, and durable storage
  scalability at 100–10,000 entries. Methodology and measured results are in
  [docs/benchmarks.md](docs/benchmarks.md).
- A **Skimroom Local Proxy** foundation for the Anthropic Messages API: loopback-only HTTP
  proxy using native Node HTTP, transparent forwarding of original request bytes and headers
  with sanitization, faithful streaming passthrough with backpressure and cancellation
  propagation, provider-shaped errors, content-free in-memory observability, and an
  observe-only optimization middleware extension point (no request transformations and no
  token-savings claims).
- A `skimroom` executable with `--version`, `--help`, `proxy start`, and `proxy status`.

## Requirements

- Node.js 22 LTS or 24 LTS.
- For token measurement only: the optional peer dependency `gpt-tokenizer` `^4.1.2`.
  Everything else uses Node.js built-ins and needs no runtime dependencies.

## Install

```bash
npm install skimroom
```

The package is not yet published to the public registry.

To measure tokens, also install the optional tokenizer dependency:

```bash
npm install gpt-tokenizer
```

## Library usage

### JSON compaction (lossless in JSON semantics)

```ts
import { optimize } from "skimroom";

const result = await optimize({
  content: '{\n  "id": 1,\n  "tags": ["a", "b"]\n}',
  contentType: "json",
});

console.log(result.optimizedContent); // {"id":1,"tags":["a","b"]}
console.log(result.changed); // true
console.log(result.statistics.bytesSaved); // number of UTF-8 bytes saved
console.log(result.appliedStrategies); // [{ name: "json-compaction", version: "1.0.0", notes: [...] }]
```

### Reversible log compaction (original retained)

Reversible strategies need a content store. `createSkimroom` wires one up for you:

```ts
import { createSkimroom, InMemoryContentStore } from "skimroom";

const skim = createSkimroom({ storage: new InMemoryContentStore() });
const result = await skim.optimize({ content: bigLog, contentType: "log" });

console.log(result.statistics.bytesSaved); // bytes saved in the emitted text
console.log(result.originalRetained); // true — the full original is retrievable
if (result.originalReference) {
  const { content } = await skim.retrieveOriginal(result.originalReference);
  // `content` is byte-for-byte the original log
}
```

If no store is configured, reversible strategies are **skipped** (with a `storage-unavailable`
skip reason) rather than allowed to discard information. `options.retainOriginal: true` keeps
the exact input even when no strategy requires it.

### Durable storage across restarts

Original content is only persisted when you explicitly ask for it. Pass a durable storage
configuration to `createSkimroom` (or construct `DurableContentStore` yourself):

```ts
import { createSkimroom } from "skimroom";

const skim = createSkimroom({
  storage: { durable: { directory: "./.skimroom" } },
});
const result = await skim.optimize({ content: bigLog, contentType: "log" });

// In a later process, with the same directory:
const restarted = createSkimroom({
  storage: { durable: { directory: "./.skimroom" } },
});
const { content } = await restarted.retrieveOriginal(result.originalReference!);
```

Without a storage option, or with `new InMemoryContentStore()`, nothing is written to disk and
originals do not survive process exit.

**Durable store behaviour and caveats:**

- **Layout.** Inside the configured directory: `blobs/<aa>/<sha256>` for content,
  `index.json` for metadata (size, timestamps, expiry, LRU recency), `tmp/` for in-flight
  writes, and `store.lock` while a writer holds the cross-process lock. The directory is
  created on first use; construction performs no I/O.
- **Durability.** Blobs and the index are written to a temporary file, flushed with `fsync`,
  and atomically renamed into place, so a crash leaves either the old or the new state. Reads
  verify the SHA-256 digest of the bytes against the reference.
- **Concurrency.** Writers serialize through a lock file with a heartbeat and stale-lock
  recovery; readers are lock-free and update recency best-effort. Two instances, or two
  processes, can share one directory.
- **Retention and deletion.** Configure `maxEntries`, `maxBytes`, `maxEntryBytes`, and
  `defaultTtlMs`; LRU eviction and TTL expiry are persisted. Expired or orphaned data is
  removed lazily on access and explicitly via `store.prune()`; `store.clear()` deletes
  everything in the store.
- **Sensitive content.** The durable store writes original content to plain files on the local
  filesystem (mode `0600` for files it creates). Point it at a dedicated directory, not a
  shared or synced folder, and treat that directory as sensitive data: back it up or delete it
  like any other local data store. It never sends content to a hosted service.
- **Safety.** Managed subdirectories and blob paths refuse symbolic links and non-regular
  files; the store is confined to the configured directory.
- **Incompatible configuration.** Invalid limits (for example `maxEntryBytes` larger than an
  enabled `maxBytes`) throw `ContentStoreConfigurationError` at construction. Storage failures
  surface as `ContentStorageError` (retrieval: `storage-failure`).

### Retrieval errors

`retrieveOriginal` throws `OriginalRetrievalError` with a stable `code`:
`invalid-reference`, `not-found`, `expired`, `integrity`, or `storage-failure`. Expiry and
eviction are real; handle them rather than assuming the original is always present.

### Token measurement (optional OpenAI-compatible estimator)

Token measurement is opt-in and uses a separate package export, so the root import does not
load tokenizer code or rank tables. Install the optional peer dependency `gpt-tokenizer` and
create an estimator once; reuse it across calls.

```ts
import { createSkimroom } from "skimroom";
import { createOpenAITokenEstimator } from "skimroom/tokenizers/openai";

const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
// estimator.name              -> "openai:gpt-4o"
// estimator.metadata          -> { tokenizer: "gpt-tokenizer", tokenizerVersion: "4.1.2",
//                                  encoding: "o200k_base", model: "gpt-4o", scope: "plain-text" }
// estimator.estimate("hello") -> 1

const skim = createSkimroom({ tokenEstimator: estimator });
const result = await skim.optimize(
  { content: prettyJson, contentType: "json" },
  // or supply a per-call estimator: { tokenEstimator: estimator }
);

if (result.tokenEstimate) {
  console.log(result.tokenEstimate.originalTokens); // e.g. 34
  console.log(result.tokenEstimate.optimizedTokens); // e.g. 15
  console.log(result.tokenEstimate.tokensSaved); // 19 (signed; negative if tokens grew)
  console.log(result.tokenEstimate.tokenReductionRatio); // 0.5588...
  console.log(result.tokenEstimate.tokenizer); // "gpt-tokenizer"
  console.log(result.tokenEstimate.tokenizerVersion); // "4.1.2"
  console.log(result.tokenEstimate.encoding); // "o200k_base"
  console.log(result.tokenEstimate.model); // "gpt-4o"
  console.log(result.tokenEstimate.scope); // "plain-text"
}
```

- **Model or encoding, explicitly.** Pass exactly one of `model` or `encoding`. A verified
  model is resolved through an explicit mapping table; an unknown model throws
  `UnsupportedModelError` and an unknown encoding throws `UnsupportedEncodingError`. There is
  no approximate mapping and no character-heuristic fallback.
- **Supported models and encodings.** 131 verified OpenAI model IDs across 7 encodings:
  `o200k_base` (70 models: `gpt-4o*`, `gpt-4.1*`, `gpt-4.5-preview*`, `gpt-5*`,
  `o1*`, `o3*`, `o4-mini*`, `chatgpt-4o-latest`), `o200k_harmony` (2: `gpt-oss-120b`,
  `gpt-oss-20b`), `cl100k_base` (29: `gpt-3.5*`, `gpt-4*`, embeddings, `babbage-002`,
  `davinci-002`), `p50k_base` (8 legacy code/davinci models), `p50k_edit` (2),
  `r50k_base` (18 legacy models), `gpt2` (2). `SUPPORTED_MODELS` and
  `VERIFIED_MODEL_ENCODINGS` are exported from the tokenizer module. Newer models without a
  verified reference mapping are rejected rather than guessed; choose `encoding` explicitly if
  you know which applies.
- **Counting scope is `plain-text`.** It counts the supplied string only — not chat framing,
  roles, system instructions, tool schemas, images, reasoning tokens, or other provider-side
  request overhead. It is **not** a full API-request token count.
- **What is not supported.** There is no local tokenizer or verified mapping for Anthropic
  Claude or Google Gemini, and no provider API is called. Remote counting APIs
  (Anthropic `messages.count_tokens`, Gemini `countTokens`) are potential future opt-in
  integrations only. Do not substitute an OpenAI encoding for a Claude or Gemini count.
- **Behaviour.** Deterministic, fully offline, safe on Unicode and multilingual text, code, and
  JSON; special-token-looking strings such as `<|endoftext|>` are counted as ordinary text.
  Encoders load lazily once per encoding per process and are cached (~420 ms and ~33 MB of heap
  for the first `o200k_base` load on the benchmark machine; ~1 µs to create additional
  estimators for the same encoding).
- **Failures are contained.** If an estimator throws or returns a non-integer, negative, or
  non-finite count, `result.tokenEstimate` is omitted and a `token-estimator-error` warning
  explains why; the optimization result and optimized content are still returned. If
  `gpt-tokenizer` is not installed, creating an estimator throws `TokenizerUnavailableError`.
- **Bytes and tokens stay separate.** Byte statistics never change meaning when a token
  estimator is supplied. There are no pricing or monetary claims anywhere in the package.
  Rationale and measurements: [docs/adr/0004-token-estimation.md](docs/adr/0004-token-estimation.md)
  and [docs/benchmarks.md](docs/benchmarks.md).

### Local proxy (observe-only foundation)

The local proxy is an HTTP server that sits between an AI agent and an LLM provider. In this
milestone it is a **transparent observe-only forwarder** for Anthropic's Messages API: it
records content-free traffic metadata and exposes an extension point for future optimization
stages, but it never rewrites provider requests or converts streaming responses. It makes no
optimization or token-saving claim.

```bash
skimroom proxy start
# Skimroom Local Proxy
# Status: Running
# Provider: Anthropic
# Address: http://127.0.0.1:8787
# Mode: Observe-only
# Optimization: No request transformations

# In another terminal:
skimroom proxy status
```

Send Anthropic API requests (with your own API key and `anthropic-version` header, as usual) to
the printed address instead of `https://api.anthropic.com`. The proxy forwards to the official
Anthropic base URL unless the trusted local operator flag `--upstream-url <url>` is supplied
(useful for local development and mock servers). Clients can never change the upstream
destination through headers, paths, or query parameters.

Or use the library API:

```ts
import { createLocalProxy } from "skimroom";

const proxy = createLocalProxy({ port: 8787 });
const address = await proxy.start(); // { host, port, url }
console.log(address.url);
console.log(proxy.records); // content-free metadata records
await proxy.stop();
```

- **Supported routes:** `POST /v1/messages` and `POST /v1/messages/count_tokens`. Request
  paths, query strings, headers (including `x-api-key`/`Authorization`,
  `anthropic-version`, `anthropic-beta`), and body bytes are forwarded unchanged, except that
  hop-by-hop headers and forwarding headers (`Host`, `Forwarded`, `Via`, `X-Forwarded-*`, and
  similar) are stripped; requests whose incoming `Host` header is missing or not a loopback
  host are rejected locally. Unsupported routes and methods receive local JSON errors without
  contacting upstream.
- **Responses and streaming:** status codes, provider error bodies, and provider headers such
  as `request-id` and `retry-after` are preserved. Responses (including SSE) are piped without
  parsing or re-serialization, so bytes, SSE framing, comments, pings, and whitespace are
  preserved and data is forwarded incrementally without full-response buffering. Transport-level
  TCP/HTTP chunk boundaries are not guaranteed. Backpressure is preserved; client cancellation
  destroys the upstream request; upstream interruption destroys the downstream response.
- **Reliability:** loopback-only binding (`127.0.0.1` by default, port `0` for an ephemeral
  port), graceful drain and forced shutdown, 32 MiB default request limit, 5-minute request
  receive timeout, 10-minute upstream inactivity timeout, 5-second shutdown grace, and **no
  automatic retries** (LLM requests are not idempotent).
- **Observability and privacy:** records contain request ID, provider, model when available
  (length-capped), method, the matched provider route path (or a placeholder for unsupported
  requests), request status, response status, byte counts, time to first byte, duration,
  streaming flag, error category, and candidate areas. They never contain prompts, responses,
  headers, query strings, arbitrary request-path text, credentials, or bodies. Records live in a
  bounded in-memory buffer (default 1,000, configurable or disabled) and are never persisted by
  the proxy. The internal `GET /__skimroom/status` endpoint reports runtime diagnostics.
- **Optimization boundary:** `createObserveOnlyOptimizationMiddleware()` receives only
  content-free request metadata, reports candidate areas (`system`, `messages`, `tools`), and
  always sets `transformed: false`. An attached `Skimroom` engine is never invoked in this
  mode. An async observer is cancelled when the client disconnects or forced shutdown begins,
  so it cannot trigger an upstream request after cancellation or shutdown. No live request
  transformation, JSON compaction, tool-schema compression, or SSE rewriting happens in the
  proxy.
- **Security assumptions and limitations:** there is no TLS termination and no authentication
  on the local port beyond loopback binding — any process on the same machine that can reach
  the port can use the proxy. Loopback-only binding, loopback `Host` validation, origin-form
  target checks, and no CORS headers limit browser DNS-rebinding abuse, but the local proxy is
  not a sandbox or multi-user boundary. It is not an open proxy: the upstream origin is fixed
  by trusted configuration and request targets must be origin-form provider paths. Local errors
  and records do not include credentials or upstream internals. Do not bind it to a non-loopback
  address; the proxy rejects that configuration. Request bodies are buffered in memory up to
  the configured limit (default 32 MiB) and copied for validation and forwarding; size limits
  and timeouts are enforced, but there is no separate concurrency limit. Compressed
  (`Content-Encoding: gzip`) request bodies fail local JSON validation rather than being
  decoded. An async observer's own promise is not force-cancelled; the proxy stops waiting and
  ignores late results. Forced-shutdown cancellation is recorded as
  `aborted`/`client-disconnected`. See
  [docs/adr/0005-local-proxy.md](docs/adr/0005-local-proxy.md) for decisions and rationale.
- **Not implemented:** request optimization transforms, OpenAI/Google adapters, daemon mode,
  configuration files, persistent observability, token counting, and agent wrappers (`wrap
claude`/`wrap codex`).

What the engine guarantees:

- Content type is always declared by the caller. Skimroom never guesses.
- Invalid input is never rewritten. Malformed JSON is returned unchanged with an
  `invalid-content` skip reason.
- If compaction does not save space, the original content is returned. Log compaction refuses
  to change content when collapsing would not be smaller.
- A strategy failure cannot break your pipeline: it becomes a warning on the result.
- A lossy strategy never runs unless it can retain what it drops; a failed retention does not
  discard content.
- Byte counts are measured from the actual strings, so they cannot drift from the payload.

What it does not claim:

- Byte reduction is not token reduction. Supply a `tokenEstimator` if you want token counts,
  and treat them as plain-text counts for that tokenizer and encoding — not as full API-request
  token counts, and not as interchangeable across tokenizers.
- No claim is made about Anthropic Claude or Google Gemini token counts. No monetary savings or
  provider pricing is reported.
- JSON compaction is not reversible; original whitespace is not recoverable. Strategies that
  are reversible say so in their metadata, and their originals are retained.
- Persistence is opt-in. Nothing is written to disk unless you configure a durable store.
  With the in-memory store, original content does not survive process exit. With a durable
  store, originals remain until TTL, LRU eviction, explicit deletion, `clear()`, or `prune()`
  removes them — or until the directory is deleted externally.
- The durable store is local-filesystem only, single-host, and not encrypted. It does not
  protect originals from someone who can read the directory.

## CLI

```bash
skimroom --version
skimroom --help
skimroom proxy start [--host <loopback-host>] [--port <port>] [--upstream-url <url>]
skimroom proxy status [--url <loopback-url>]
skimroom proxy --help
```

`proxy start` runs in the foreground and stops gracefully on `SIGINT`/`SIGTERM`. `proxy status`
probes a running proxy's loopback status endpoint (default `http://127.0.0.1:8787`) and exits
non-zero if none is reachable. Other commands are not implemented yet.

## Development

```bash
npm ci
npm run typecheck   # tsc --noEmit over src, test, and benchmark
npm run lint        # ESLint (type-aware)
npm run format:check
npm test            # Vitest
npm run benchmark   # byte reduction + storage latency/dedup (no token claims)
npm run build       # emit dist/
npm run check       # typecheck, lint, format check, test, build (not benchmarks)
```

Additional benchmarks (run directly with the development-only `tsx` runner; see
[docs/benchmarks.md](docs/benchmarks.md) for methodology and measured results):

```bash
npx tsx benchmark/optimization.bench.ts            # bytes + tokens per fixture (--model gpt-4o default)
npx tsx benchmark/tokenizer.bench.ts               # cold init, warm throughput, large inputs, overhead
npx tsx benchmark/storage-scalability.bench.ts     # durable store at 100 / 1,000 / 10,000 entries
```

The optimization benchmark requires the dev dependency `gpt-tokenizer` (installed by `npm ci`).
See [CONTRIBUTING.md](CONTRIBUTING.md) for project layout and conventions, and
[ARCHITECTURE.md](ARCHITECTURE.md) for the architecture and its decision records (ADR 0001–0005
in [docs/adr/](docs/adr/)).

## License

MIT
