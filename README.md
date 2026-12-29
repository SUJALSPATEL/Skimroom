# Skimroom

Skimroom is local-first context optimization for AI coding agents. It runs on your own machine between
Claude Code, Codex, or Gemini CLI and the model's API, and shows how much is being sent. When you switch
optimization on, it shortens large tool output before it is forwarded and keeps the exact original of
every log it shortens.

[npm package](https://www.npmjs.com/package/skimroom) ·
[Install](#install) ·
[What is supported](#what-is-supported) ·
[Architecture](ARCHITECTURE.md) ·
[Benchmarks](docs/benchmarks.md) ·
[Changelog](CHANGELOG.md)

> **Public alpha.** Commands, options, and stored data formats may change between versions. By
> default Skimroom only observes: it forwards every request unchanged. It reports bytes, and makes
> no claims about token or cost savings.

## Install

Requires Node.js 22 or later (tested on 22 and 24). Use the `@alpha` tag: without it, npm installs
whatever `latest` points to, which may be an older alpha.

```bash
npm install -g skimroom@alpha     # the CLI
npm install skimroom@alpha        # or the SDK, inside a project
```

## Your first five minutes

**1. Check your setup.** This is read-only and calls no provider.

```bash
skimroom doctor
```

A `FAIL` for an agent you don't use can be ignored.

**2. Choose a storage directory.** It is optional, but the dashboard only shows sessions that have
one. The path must be absolute. (`wrap codex` also accepts `--storage-dir`; in observe-only mode,
`wrap claude` and `wrap gemini` take it only from this variable.)

```bash
export SKIMROOM_STORAGE_DIR="$HOME/.skimroom"          # macOS, Linux
$env:SKIMROOM_STORAGE_DIR = "$HOME\.skimroom"          # Windows PowerShell
```

**3. Run your agent through Skimroom.** Pick one. Arguments after `--` go to the agent.

```bash
skimroom wrap claude
skimroom wrap codex
skimroom wrap gemini
```

This starts a proxy on `127.0.0.1` for that session only and stops it when the agent exits. Your
agent's configuration files are not changed. Requests go to your provider with your own
credentials and are billed as usual.

**4. See what happened.** In a terminal with the same `SKIMROOM_STORAGE_DIR`:

```bash
skimroom dashboard start          # http://127.0.0.1:7878
skimroom dashboard stop
```

The dashboard shows request counts, sizes, and outcomes. It never stores or shows prompts,
responses, or credentials.

**Later, to try optimization**, add `--optimize-tool-results`:

```bash
skimroom wrap codex --optimize-tool-results
```

Two kinds of large tool output are then made smaller before they are forwarded:

- **JSON** loses only the whitespace between its tokens. Nothing else in it changes.
- **Repetitive logs** are shortened. Their exact original is kept in your storage directory, where the
  agent can fetch it through Skimroom's MCP server. If the original cannot be kept, the log is
  forwarded unchanged.

## What is supported

| Agent       | Command                | Works with                                                  | Not supported                                                                    |
| ----------- | ---------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Claude Code | `skimroom wrap claude` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `apiKeyHelper` | Claude subscription login (refused before launch)                                |
| Codex CLI   | `skimroom wrap codex`  | `OPENAI_API_KEY`, `CODEX_API_KEY`, API key stored in Codex  | ChatGPT sign-in (see below); `CODEX_ACCESS_TOKEN` alone; Codex older than 0.20.0 |
| Gemini CLI  | `skimroom wrap gemini` | `GEMINI_API_KEY`                                            | Google sign-in, Vertex AI, Gemini Code Assist                                    |

- **Codex with a ChatGPT sign-in:** this does not work yet. Skimroom passes the sign-in through
  unchanged, but in a live test the OpenAI API rejected it (401, missing scope
  `api.responses.write`). The session starts with a warning, and its requests fail. Use an OpenAI API
  key instead, which is billed separately from a ChatGPT plan. A stored sign-in takes precedence over
  `OPENAI_API_KEY`, so also point `CODEX_HOME` at a separate directory.
- **Codex Code Mode:** tested with Codex CLI 0.172.0 on Windows against a mock API, not a live model.
  The test covers the tool call, the optimization, and delivery of the shortened result. It reads the
  original back through its own MCP client, not through Codex.
- **Gemini CLI:** tested with a stand-in, not with a real installed Gemini CLI.

**How far retrieving an original has been verified:**

| Level                                              | Status                                                                                                                              |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| The store returns the exact original               | Tested in CI                                                                                                                        |
| A separate MCP client receives the exact original  | Tested in CI                                                                                                                        |
| The agent passes the original text on to its model | Seen once each with Claude Code 2.1.358 and Codex CLI 0.172.0 (direct tool call) against a mock model, for a single page. Not in CI |
| A live model retrieves the original and uses it    | Not tested yet                                                                                                                      |

A mock model is a local stand-in for the provider's API: it shows what the agent sends, not whether a
real model asks for an original or makes good use of it. In 0.1.0-alpha.1 the third level failed: both
agents showed the model only the metadata.

- Desktop apps, IDE extensions, and agent sessions you start without `skimroom wrap` are not
  affected.

With `--optimize-tool-results`, these parts of a request can be compacted. Everything else is left
alone:

| API              | Content                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| Anthropic        | `tool_result` text                                                       |
| OpenAI Responses | `function_call_output` strings and `custom_tool_call_output` text blocks |
| Gemini           | `functionResponse.response.output` strings                               |

Beyond the wrappers, the package includes:

- **SDK:** the optimization engine, storage, and proxy as a typed ESM library
  ([Library usage](#library-usage)).
- **MCP server:** read-only retrieval of stored originals over STDIO
  ([MCP server](#mcp-server-read-only-context-retrieval-over-stdio)).
- **Token estimator:** optional and offline, for OpenAI-compatible models. It needs the optional
  peer dependency: `npm install gpt-tokenizer`
  ([Token measurement](#token-measurement-optional-openai-compatible-estimator)).

To check a real agent session step by step, follow the
[observe-only smoke tests](docs/dogfooding.md). Known limitations of this release are listed in [CHANGELOG.md](CHANGELOG.md). The rest of this page
is reference material. Please report problems in the
[issue tracker](https://github.com/SUJALSPATEL/Skimroom/issues).

## Library usage

The package is ESM-only. TypeScript projects also need Node's types: `npm install -D @types/node`.

### JSON compaction (whitespace only)

JSON compaction works on the text, not on parsed values. It removes spaces, tabs, line feeds, and
carriage returns outside strings and copies every other character as it is. Numbers keep their
spelling (`1.50`, `1e-7`, integers of any size), strings keep their escapes, and duplicate keys and the
order of keys stay. `JSON.parse` only checks that the input is valid; its result is not used. Invalid
JSON is returned unchanged. The original formatting is not kept and cannot be restored.

```ts
import { optimize } from "skimroom";

const result = await optimize({
  content: '{\n  "id": 1,\n  "tags": ["a", "b"]\n}',
  contentType: "json",
});

console.log(result.optimizedContent); // {"id":1,"tags":["a","b"]}
console.log(result.changed); // true
console.log(result.statistics.bytesSaved); // number of UTF-8 bytes saved
console.log(result.appliedStrategies); // [{ name: "json-compaction", version: "1.1.0", notes: [...] }]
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
  `index.json` for metadata (size, timestamps, expiry, LRU recency), `index.backup.json` as a
  second copy used if the first is damaged or lost, `staging/` for in-flight writes, `tmp` as a small
  file that states the store's format, and `store.lock` while a writer holds the cross-process lock.
  The directory is created on first use; construction performs no I/O.
- **Durability.** Blobs and the index are written to a temporary file, flushed with `fsync`,
  and atomically renamed into place, so a crash leaves either the old or the new state. Reads
  verify the SHA-256 digest of the bytes against the reference.
- **Concurrency.** Writers serialize through a lock file with a heartbeat; readers are lock-free
  and update recency best-effort. Two instances, or two processes, can share one directory. If a
  writer on the same machine dies, the next one takes over at once. A writer that is only slow
  keeps the lock, so a process that hangs blocks other writers until it exits.
- **Files in use on Windows.** Windows refuses to replace a file that another process has open. A write
  retries for up to about 2 seconds in total, then fails with `ContentStorageError`; after such a
  failure, writes give up almost at once until one works again. A failed write is never
  reported as stored. In the proxy, the affected log is then forwarded unchanged, so a blocked store
  costs savings, not content. Waiting for another writer's lock comes on top, up to `lockTimeoutMs`
  (5 seconds by default) for each original.
- **Expiry (TTL).** The store does not return an original after its recorded expiry, by the clock of
  your machine. If the recorded expiry cannot be trusted, it refuses the original instead of guessing.
  Expiry is not secure deletion: the file stays on disk until something removes it (see Retention and
  deletion).
- **Damaged or missing index.** The index and its backup each carry a checksum, so damage is noticed
  even if the file is still valid JSON, and nothing is read from a file whose checksum does not match.
  The index is then restored from its backup. If the backup is damaged or missing too, no expiry is
  known, so **every** original stored until then is refused with `ContentExpiryUnknownError`, including
  those that had no expiry. They stay on disk, and storing the same content again makes it retrievable.
  The damaged file is copied to `index.damaged-<hash>.json`; these copies are not limited in number.
  From then on `prune()` keeps unlisted files and reports them as `preservedBlobs`. **They do not count
  toward `maxEntries` or `maxBytes` and are not removed when they expire**, so for sensitive data,
  delete the `index.damaged-*.json` files and run `prune()`, or use `clear()`. The checksum detects
  damage, not deliberate edits.
- **Upgrading from 0.1.0-alpha.1.** Two versions must not write to the same store, so this is enforced:
  1. Close every agent session, MCP server, proxy, and dashboard that runs 0.1.0-alpha.1.
  2. Install the new version, also in any project that has its own copy.
  3. Run `skimroom doctor` with your `SKIMROOM_STORAGE_DIR`. It warns while the store is not upgraded.
  4. Use the store. The first original that it stores or returns upgrades it. Existing originals and
     their expiries are kept.

  The upgrade replaces the `tmp` directory with a file. 0.1.0-alpha.1 checks for that directory before
  every operation, so from then on it refuses the store with an error that ends in "it is not a
  directory". An alpha.1 session that is still running forwards its logs unshortened and cannot
  retrieve originals until you restart it with the new version. Before the upgrade, alpha.1 can still
  use the store, and one that is still writing during the upgrade can, in rare cases, lose a write.
  If the upgrade was interrupted and alpha.1 went on writing, originals that expired since then may be
  kept as if the index had been damaged. An index written by alpha.1 has no checksum, so damage that happened to it before the
  upgrade can go unnoticed, including a changed expiry. If it is visibly damaged, all its originals are
  refused.

- **Going back to 0.1.0-alpha.1** is not supported; use a new storage directory for it. Deleting the
  `tmp` file would let it write again, without checksums. The index backup is not used either while that
  file is missing.
- **Newer stores.** If a later version changes the format, this version refuses the store and leaves
  it alone.
- **Restoring from your own backup.** Restore the whole directory, never `index.json` or
  `index.backup.json` alone: an older copy of one file is valid, so expiries and originals recorded
  since then are lost, and `prune()` deletes those originals.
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

### Local proxy (observe-only by default)

The local proxy is an HTTP server that sits between an AI agent and an LLM provider. By default
it is a **transparent observe-only forwarder**. `skimroom proxy start` serves Anthropic's Messages
API; the OpenAI Responses and Gemini APIs are served through `skimroom wrap` or the SDK. It records
content-free traffic metadata and exposes an extension point for optimization stages, but it
does not rewrite provider requests in this mode, and never converts streaming responses. It makes no
token-saving claim. Live optimization of eligible `tool_result` content is **opt-in** (see
[Live tool-result optimization](#live-tool-result-optimization-opt-in-reversible)).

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

- **Supported routes:** Provider adapters declare their routes; the shared transport forwards
  matching requests unchanged.
  - Anthropic adapter: `POST /v1/messages` and `POST /v1/messages/count_tokens`. Request paths,
    query strings, headers (including `x-api-key`/`Authorization`,
    `anthropic-version`, `anthropic-beta`), and body bytes are forwarded unchanged, except that
    hop-by-hop headers and forwarding headers (`Host`, `Forwarded`, `Via`, `X-Forwarded-*`, and
    similar) are stripped; requests whose incoming `Host` header is missing or not a loopback
    host are rejected locally.
  - OpenAI Responses adapter (`src/providers/openai.ts`, used by `skimroom wrap codex` and
    `doctor`): `POST /v1/responses` only. The JSON body is forwarded byte-for-byte (model ids,
    input items, instructions, tools, reasoning configuration, `previous_response_id`,
    multimodal inputs, metadata, and query strings are untouched). Both `Authorization: Bearer`
    and `api-key` authentication headers are accepted and forwarded verbatim; credentials are
    never logged or stored. Requests are never translated to/from Chat Completions or Anthropic
    Messages and never retried automatically. No other OpenAI endpoint is declared: retrieval,
    model discovery, and unknown paths/methods receive local JSON errors without contacting
    upstream. The standalone `skimroom proxy start` command runs the Anthropic provider; the
    OpenAI adapter runs inside `skimroom wrap codex` (no `--provider` CLI option exists yet).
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
  bounded in-memory buffer (default 1,000, configurable or disabled) and are not persisted by
  the proxy itself. `skimroom wrap` sessions with a storage directory also append a content-free
  summary of each request to the [dashboard](#local-dashboard-skimroom-dashboard) journal. The internal `GET /__skimroom/status` endpoint reports runtime diagnostics.
- **Optimization boundary:** `createObserveOnlyOptimizationMiddleware()` receives only
  content-free request metadata, reports candidate areas (`system`, `messages`, `tools`), and
  always sets `transformed: false`. An attached `Skimroom` engine is never invoked in
  observe-only mode. An async observer is cancelled when the client disconnects or forced
  shutdown begins, so it cannot trigger an upstream request after cancellation or shutdown. In
  observe-only mode no live request transformation happens in the proxy. When live tool-result
  optimization is explicitly enabled, it runs through a separate transformation stage that
  only that stage can use to rewrite the request; the observer still sees metadata only.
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
- **Not implemented:** request optimization beyond the tool-result content listed under
  [What is supported](#what-is-supported), a WebSocket proxy transport, daemon mode, configuration
  files, token counting in the proxy, and a standalone `proxy start` mode for the OpenAI or Gemini
  APIs. See
  [docs/adr/0005-local-proxy.md](docs/adr/0005-local-proxy.md),
  [docs/adr/0007-live-tool-result-optimization.md](docs/adr/0007-live-tool-result-optimization.md),
  and [docs/adr/0009-codex-integration.md](docs/adr/0009-codex-integration.md) for decisions
  and rationale.

### Live tool-result optimization (opt-in, reversible)

When explicitly enabled, the proxy inspects Anthropic Messages API requests (`POST /v1/messages`
and `POST /v1/messages/count_tokens`) and optimizes **eligible `tool_result` content** before
forwarding. Nothing else in the request is rewritten. See
[docs/adr/0007-live-tool-result-optimization.md](docs/adr/0007-live-tool-result-optimization.md)
for the full design and decision record.

**What is eligible**

- A `tool_result` content block inside a `user` message, whose `is_error` is not `true`, whose
  `content` is a non-empty **string** or a list with `text` blocks. Each text of at least
  `minInputBytes` (default 1,024 UTF-8 bytes) is judged on its own.
- String bytes without binary control characters, classifying as either valid JSON or text
  containing line breaks. Single-line prose is not eligible.
- Strings that do not already contain a Skimroom notice, `[skimroom:` footer, or
  `skimroom://v1/<sha256>` reference.

**What is never touched**

Assistant messages, user-authored text, `tool_use` blocks, system instructions, tool
definitions, thinking/redacted-thinking blocks, images, documents, text blocks with citations or
unknown fields, failed tool results (`is_error: true`), and every other field of the request. When
a text is replaced, only that string changes; `tool_use_id`, `is_error`, `cache_control`, unknown fields, message roles, block
order, and top-level configuration are preserved exactly. When nothing is optimized, the
original request body is forwarded byte-for-byte, including `Content-Length`. When something
is optimized, only the bytes of the replaced strings change: the rest of the request, including
number spellings, duplicate keys, and whitespace, is forwarded byte-for-byte. A body that is not
valid UTF-8 is forwarded unchanged.

**Strategies and thresholds**

- `json-compaction` (removes only whitespace outside strings, no retention): for eligible JSON
  strings. It edits the text and never re-serializes it, so every other character is kept as written. No notice or reference is added; the original
  formatting cannot be restored.
- `log-compaction` (reversible, requires durable storage): for eligible text containing line
  breaks. The shared engine retains the exact original, and the optimized output embeds a
  footer with the `skimroom://v1/<sha256>` reference. A concise notice is prepended that states
  the tool output was optimized, gives the reference (not repeated when already embedded),
  and names the MCP tool `retrieve_original`.
- **Further strategies, off by default.** They are in this repository but not in the published
  `0.1.0-alpha.2`. Add them by name; see
  [ADR 0014](docs/adr/0014-additional-optimization-strategies.md):
  - `search-grouping` (lossless): states each path in search results once.
  - `line-numbers` (lossless): keeps every tenth line number of a file listing.
  - `json-table` (reversible): writes lists of similar JSON objects as tables.
  - `terminal-output` (reversible): omits passing tests and progress lines; failures stay.
  - `repeat-reference` (reversible): refers to text that an earlier output already shows.
- When several enabled strategies apply, the one with the smallest delivered text is used.
- A transformation is applied only when the **delivered** string (notice + optimized content)
  is at least `minSavingsBytes` (default 128) bytes and `minSavingsRatio` (default 0.05)
  smaller than the original. Otherwise the original is forwarded unchanged.
- If durable storage is not configured or a retention write fails, reversible strategies are
  skipped and the original log is forwarded unchanged; JSON compaction can still run on JSON
  results in the same request. A lossy reference is never delivered unless retention succeeded.

**Enabling it (CLI)**

```bash
# 1. Start the MCP server with the shared durable directory (see MCP server above).
#    For example, in Claude Code:
claude mcp add --transport stdio skimroom -- skimroom mcp serve --storage-dir /absolute/path/to/skimroom-store

# 2. Start the proxy with optimization and the SAME directory:
skimroom proxy start --optimize-tool-results --storage-dir /absolute/path/to/skimroom-store
# Mode: Tool-result optimization
# Optimization: Live tool-result optimization

# Optional tuning:
skimroom proxy start --optimize-tool-results \
  --tool-result-strategies json-compaction,log-compaction \
  --tool-result-min-bytes 1024 \
  --tool-result-min-savings-bytes 128 \
  --tool-result-min-savings-ratio 0.05 \
  --storage-dir /absolute/path/to/skimroom-store
```

- `--optimize-tool-results` is required to opt in; without it the proxy is observe-only,
  rejects `--storage-dir`, and ignores an ambient `SKIMROOM_STORAGE_DIR`.
- `--storage-dir <absolute-path>` (or `SKIMROOM_STORAGE_DIR` when `--storage-dir` is omitted)
  configures the durable store used for lossy retention. There is no default directory, and
  the in-memory store is never selected implicitly for live lossy transformation. Use the
  **same directory** for the proxy and the MCP server; otherwise the agent cannot retrieve
  originals the proxy retained.
- When reversible log compaction is enabled without a durable directory, the CLI prints a
  warning on STDERR and skips lossy optimization; JSON compaction may still run.
- When optimization is enabled, the CLI prints on STDERR which storage directory (if any) is
  configured and states that retrieval requires the Skimroom MCP server to be registered with
  that directory. **The proxy cannot verify whether your agent has the MCP server connected.**
  If it is not connected, references still exist in durable storage and are retrievable later
  by any MCP server pointed at the same directory, but the agent cannot fetch them during the
  session.

**Enabling it (library)**

```ts
import { createLocalProxy, DurableContentStore } from "skimroom";

const store = new DurableContentStore({ directory: "/absolute/path/to/skimroom-store" });
const proxy = createLocalProxy({
  transformation: {
    mode: "enabled",
    toolResults: {
      enabled: true,
      strategies: ["json-compaction", "log-compaction"],
      minInputBytes: 1024,
      minSavingsBytes: 128,
      minSavingsRatio: 0.05,
      storage: store, // durable store over the shared directory; omit for lossless-only
    },
  },
});
```

`mode: "enabled"` alone enables no transformation; `toolResults.enabled` must also be `true`.
Invalid configuration throws `ProxyConfigurationError` with code `invalid-transformation`. The
proxy awaits `storage.initialize()` before accepting requests; if initialization fails it keeps
serving with lossy strategies disabled. (The legacy `optimization` middleware option also
accepts a validated `mode: "tool-results"` object, but new code should use `transformation`.)

**Retrieval workflow**

1. The agent's tool returns a large result; the agent sends it in an Anthropic Messages API
   request.
2. The proxy finds eligible `tool_result` strings, applies the appropriate strategy, retains
   the original when lossy (durable store), and forwards the transformed request.
3. The provider response streams back unchanged.
4. If the agent needs the full original, it calls the MCP tool `retrieve_original` with the
   reference from the notice (bounded 16 KiB chunks by default, 64 KiB max) and treats the
   returned content as untrusted tool output. `inspect_reference` checks availability.

**Count tokens**

`POST /v1/messages/count_tokens` goes through the same transformer, so Anthropic counts the
same transformed request that `/v1/messages` would forward. The proxy makes no extra provider
calls to measure transformations.

**Measurement limitation**

There is no verified local Anthropic tokenizer, and the live path never calls Anthropic's
token-counting endpoint. The proxy reports **UTF-8 bytes only** (`originalBytes`,
`optimizedBytes`, `bytesSaved` per eligible result and in aggregate) and does **not** claim or
estimate token savings. The optional OpenAI estimator is not used for Anthropic traffic.

**Observability and privacy**

When optimization is enabled, content-free records gain an optional `transformation` summary:
examined/eligible/optimized counts, ineligible counts by category (`failed`, `nonStringContent`,
`unsupported`, `belowMinInputBytes`, `alreadyOptimized`), bounded per-result outcomes (max 64)
with message/block indices, strategy, original/optimized/saved bytes, skip reason,
`originalRetained`, `retrievalReferenceAvailable`, duration, forwarded body size when
rewritten, and total bytes saved. Records never contain original or optimized tool output,
notices, references, headers, credentials, prompts, or request bodies. The `transformed` flag
is `true` only when the forwarded body differs from the incoming body. Records stay in the
bounded in-memory buffer; only the content-free summary described above is ever written to disk.

**Idempotency and prompt cache**

- Already-optimized content (notice, footer, or reference) is never optimized again, so
  re-sent conversation history is not recursively rewritten.
- References are content-addressed and output is deterministic; identical original content
  produces the same rewritten history bytes on later requests, keeping cached prefixes stable
  after the first optimization.
- Requests with no eligible or beneficial result are forwarded byte-for-byte.
- **Caveat:** the first request that replaces a tool result changes the bytes at that position
  and invalidates any prompt-cache prefix extending past it. The provider caches the optimized
  form, not the original. Skimroom does not claim prompt-cache preservation or universal
  Anthropic request compression.

**Failure and skip behavior**

Malformed JSON, a body without a `messages` array, no eligible tool result, a disabled
strategy, unsupported content, an invalid-JSON string routed to log handling, insufficient
savings, unavailable storage, a failed retention write, a strategy error, or client
cancellation all leave the affected tool result unchanged. Any unexpected transformer error
forwards the original request body.

### Live function-output optimization (OpenAI Responses API, opt-in, reversible)

When explicitly enabled on a proxy configured with the OpenAI provider adapter, the proxy
inspects `POST /v1/responses` requests and optimizes **eligible `function_call_output` string
outputs** before forwarding. It reuses the exact same engine, strategies, thresholds, and
durable-retention pipeline as the Anthropic tool-result optimization above — only the request
traversal and eligibility rules differ, because the Responses API item shape is different from
Anthropic's `tool_result` content blocks. See
[docs/adr/0010-openai-function-output-optimization.md](docs/adr/0010-openai-function-output-optimization.md)
for the full design and decision record.

**What is eligible**

- An `input` item whose `type` is `"function_call_output"`, whose `output` is a non-empty plain
  **string**, and whose string is at least `minInputBytes` (default 1,024 UTF-8 bytes).
- Only when the request's top-level `input` is an **array** of typed items; a string `input` is
  left completely unchanged (there are no typed items to inspect).
- String bytes without binary control characters, classifying as either valid JSON or text
  containing line breaks, via the exact same classifier used for Anthropic tool results.
- Strings that do not already contain a Skimroom notice, `[skimroom:` footer, or
  `skimroom://v1/<sha256>` reference.

**What is never touched**

`function_call` items (the model's own tool invocation — never confused with the output returned
by executing it), message items, reasoning items, every other item type, a
`function_call_output.output` array with anything but `input_text` blocks, a missing `output`, and every
unrelated top-level request field (`model`, `previous_response_id`, `conversation`,
`instructions`, `tools`, `metadata`, and unknown future fields). When an item is replaced, only
its `output` string changes; `call_id`, `id`, `type`, `status`, unknown fields, item ordering, and
top-level configuration are preserved exactly. When nothing is optimized, the original request
body is forwarded byte-for-byte, including `Content-Length`. When something is optimized,
only the bytes of the replaced output strings change, as with Anthropic requests.

**`custom_tool_call_output` (Codex's Code-Mode shell/MCP path)**

For models that enable Code Mode, Codex runs a custom `exec` tool and submits shell/MCP results
as `custom_tool_call_output` items, not `function_call_output` (see ADR 0011/0013). This shape is
optimized too, with its own eligibility rule: `output` must be an **array** of
`{ type: "input_text", text: string }` blocks; if any block is malformed, multimodal, or of an
unknown type, the **entire item** is left unchanged rather than guessing at partial semantics.
Eligible blocks are optimized **independently** — block count, order, and every other block's
content are always preserved exactly; blocks are never concatenated, reordered, or reconstructed.
The same idempotency marker, reversible `log-compaction` retention, and byte-only measurement
apply per block as for `function_call_output`.

**Strategies, thresholds, and enabling it**

Identical options to the Anthropic path (`--optimize-tool-results`, `--tool-result-strategies`,
`--tool-result-min-bytes`, `--tool-result-min-savings-bytes`, `--tool-result-min-savings-ratio`,
`--storage-dir`, or the library `transformation.toolResults` object) apply unchanged when the
proxy's provider is `openai`:

```ts
import { createLocalProxy, DurableContentStore, openAiAdapter } from "skimroom";

const store = new DurableContentStore({ directory: "/absolute/path/to/skimroom-store" });
const proxy = createLocalProxy({
  provider: openAiAdapter,
  transformation: {
    mode: "enabled",
    toolResults: { enabled: true, storage: store }, // same shape as the Anthropic example
  },
});
```

See [Optimizing function-call outputs in a wrapped Codex session](#optimizing-function-call-outputs-in-a-wrapped-codex-session)
for the `skimroom wrap codex` CLI equivalent. The retrieval workflow, measurement limitation
(bytes only, no OpenAI token-count call on the live path), observability record shape (renamed
fields: `examinedFunctionOutputs`/`eligibleFunctionOutputs`/`optimizedFunctionOutputs`, per-item
`itemIndex` instead of `messageIndex`/`blockIndex`), idempotency, and prompt-cache caveat are the
same as the Anthropic section above, applied to `function_call_output` items instead of
`tool_result` blocks.

### Claude Code integration (`skimroom wrap claude` and `skimroom doctor`)

`skimroom wrap claude` runs one interactive Claude Code session behind a programmatically
managed Skimroom local proxy. The proxy, the routing override, and the MCP registration exist
only for the lifetime of that session: nothing is written to `~/.claude/settings.json`, project
`.claude/settings.json`, or any MCP configuration file, and no detached daemon is started. See
[docs/adr/0008-claude-code-session-orchestration.md](docs/adr/0008-claude-code-session-orchestration.md)
for the design record.

```bash
skimroom doctor
# observe-only session (default): proxy forwards traffic unchanged
skimroom wrap claude
# explicit live reversible optimization sharing one durable directory
skimroom wrap claude --optimize-tool-results --storage-dir ./.skimroom
# Claude Code arguments go after `--` and are forwarded verbatim
skimroom wrap claude -- --continue
skimroom wrap claude -- --resume <session-id> --model sonnet
# full options
skimroom wrap claude --help
```

**What the wrapper does, in order**

1. Validates options. Skimroom options are recognized only before `--`; ordinary Claude Code
   arguments after `--` are never reinterpreted.
2. Detects the installed Claude Code CLI on `PATH` (native executable or npm-installed command
   shim; on Windows, `.cmd` shims are launched through `cmd.exe` with a quoted argument string,
   and arguments that cannot be passed safely are rejected rather than interpolated) and checks
   `claude --version`.
3. Validates authentication compatibility using `claude auth status --json` (only the
   documented status fields are parsed; the raw response is never printed) and the environment.
4. Detects conflicting provider configuration: cloud-provider environment variables
   (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, and related), an existing
   `ANTHROPIC_BASE_URL`, managed settings, and `env` entries in user or project Claude settings.
5. Resolves optimization settings and, when a durable directory is configured, initializes the
   durable store before anything starts.
6. Starts the existing `LocalProxy` in-process on `127.0.0.1` (ephemeral port by default) and
   waits for it to listen; the actual address is printed and used.
7. Writes a private per-session temporary directory containing `settings.json` with only
   `{ "env": { "ANTHROPIC_BASE_URL": "<proxy url>" } }` and, when storage is configured,
   `mcp.json` registering the Skimroom MCP server. Temporary files contain no credentials and
   are removed after the session ends.
8. Launches Claude Code with `--settings <temp>` and, when storage is configured,
   `--mcp-config <temp>`, inheriting STDIN/STDOUT/STDERR for an interactive terminal.
9. Waits for Claude Code to exit (the parent stays alive while the child runs; Ctrl+C reaches
   Claude Code directly and the parent returns the child's actual status, while SIGTERM is
   forwarded to the child), stops the proxy gracefully, removes the temporary files, and returns
   Claude Code's actual exit code (or `128 + signal` when it was terminated by a signal).

If any step before launch fails, Claude Code is not started.

**Example output**

```text
✓ Environment validated
✓ Claude Code detected (2.1.239 (Claude Code))
✓ Authentication compatible (bearer token from ANTHROPIC_AUTH_TOKEN)
✓ Local proxy started
✓ Durable storage ready (/work/project/.skimroom)
✓ Skimroom MCP configured for this session
Mode: Tool-result optimization (live)
Provider: Anthropic
Proxy: http://127.0.0.1:51234
...
Starting Claude Code...
```

Without storage or `--optimize-tool-results` the mode line reads
`Mode: Observe-only (no transformations)`, and the wrapper prints
`• Skimroom MCP not registered: no durable storage configured, so retrieval is unavailable in
this session` instead of claiming MCP is configured.

#### Authentication requirements (important)

**Setting a custom base URL is not the same as signing in through a gateway.** A wrapped
session routes through `http://127.0.0.1:<port>`, so Claude Code must send a credential that
Skimroom's Anthropic adapter forwards verbatim to the upstream API:

| Credential                                                                                              | Status             | Notes                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_AUTH_TOKEN` (Bearer)                                                                         | Supported          | Sent in place of any saved subscription login. Subscription limits and billing do not apply.                                                                                                                                                                                                               |
| `ANTHROPIC_API_KEY` (`x-api-key`)                                                                       | Supported          | Console API usage, billed separately from a Claude subscription. If you are also logged in with a subscription, Claude Code may ask once interactively to approve using the API key.                                                                                                                       |
| Claude Code `apiKeyHelper` (or an `api_key` / `api_key_helper` status from `claude auth status --json`) | Supported          | The helper supplies the key; Skimroom never sees or copies it.                                                                                                                                                                                                                                             |
| Subscription OAuth login (`claude.ai` / `oauth_token`) with no gateway credential                       | **Not compatible** | The wrapper stops before launching Claude Code and explains what to configure. A subscription login is not forwarded to a custom endpoint.                                                                                                                                                                 |
| `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) with no higher-precedence gateway credential           | **Not compatible** | This is a long-lived subscription OAuth token, not a gateway credential. Unset it for the session (Skimroom will not) and use one of the supported credentials above. When `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` is also set, those documented-higher-precedence variables win and a note says so. |

Skimroom never prints API keys or OAuth tokens, never copies credentials into temporary
configuration, never generates or injects credentials, never runs `claude login` or `logout`,
never changes saved credentials, and never silently switches billing. Configure a gateway
credential yourself:

```bash
# Console API key (billed as Anthropic API usage)
export ANTHROPIC_API_KEY=...        # in your shell, or via your usual secret manager
# or a Bearer token
export ANTHROPIC_AUTH_TOKEN=...
# or configure an apiKeyHelper in your own Claude Code settings
```

On Windows PowerShell, set `$env:ANTHROPIC_API_KEY = '...'` for the current terminal. If you
already have a different `ANTHROPIC_BASE_URL` (in the environment or in Claude settings), the
wrapper refuses to silently override that endpoint. Either unset it yourself or pass
`--override-base-url` to explicitly route only this wrapped session through Skimroom. Cloud
provider configurations (Bedrock, Vertex, Foundry, Anthropic on AWS) and managed settings that
block custom endpoints or reject gateway credentials are never overridden; the wrapper stops
and explains why.

#### Optimizing tool results in a wrapped session

The default wrapped session is observe-only. To opt in:

```bash
skimroom wrap claude --optimize-tool-results --storage-dir ./.skimroom
```

- `--storage-dir` resolves relative paths against the current directory; `SKIMROOM_STORAGE_DIR`
  (absolute only) is used when the flag is omitted. The same absolute directory is passed to
  the proxy and to the `skimroom mcp serve --storage-dir <dir>` entry registered in the
  session's MCP config.
- The reversible `log-compaction` strategy **requires** durable storage. Without a usable
  durable directory the wrapper fails before launching Claude Code with an actionable error; it
  never silently falls back to reference-based compaction that could not be resolved. The
  lossless `json-compaction` strategy can be selected without storage via
  `--tool-result-strategies json-compaction`.
- Strategy selection and thresholds reuse the existing live optimization options
  (`--tool-result-strategies`, `--tool-result-min-bytes`, `--tool-result-min-savings-bytes`,
  `--tool-result-min-savings-ratio`). No new strategies are added.
- The durable directory is initialized before launch and must be usable; initialization failure
  stops the wrapper before Claude Code starts.
- With no durable storage configured and optimization disabled, the wrapper runs in observe-only
  mode and does not register the Skimroom MCP server (retrieval is unavailable in that session).

#### Session-scoped MCP registration

When a durable directory is configured, the wrapper writes a temporary `--mcp-config` file:

```json
{
  "mcpServers": {
    "skimroom": {
      "command": "<node executable>",
      "args": [
        "<installed Skimroom CLI entrypoint>",
        "mcp",
        "serve",
        "--storage-dir",
        "<absolute storage directory>"
      ]
    }
  }
}
```

Claude Code launches that server itself over STDIO; Skimroom does not start a second MCP process.
The registration is not persisted in global or project MCP configuration, other MCP servers are
not overwritten, and `--strict-mcp-config` is never passed. If you pass your own `--mcp-config`
or `--settings`, the wrapper composes them into the session files: your settings are merged with
the session `env.ANTHROPIC_BASE_URL` override taking precedence, credential-bearing `env` keys
(names such as `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`) from your `--settings` are not
copied into the temporary file, and your MCP configs are passed alongside Skimroom's. If a
`--mcp-config` value cannot be identified as a config file or inline JSON, the wrapper stops with
an error instead of silently dropping your servers.

#### Verifying routing and stopping the session

After Claude Code starts, run `/status` inside it. Confirm the `Anthropic base URL` line shows
this session's `http://127.0.0.1:<port>` proxy address, and that the authentication line names
`Auth token`, `API key`, or `apiKeyHelper` rather than a subscription `Login method`. The
wrapper does not claim the proxy is in use merely because it started. Managed organization
settings can take precedence over the session `--settings` file; the wrapper detects the
documented managed keys where it can and refuses to launch when routing cannot be guaranteed,
but always verify with `/status`.

To stop, exit Claude Code normally (or press Ctrl+C once — it goes to Claude Code directly). The
proxy is stopped and temporary files are removed when Claude Code exits. Sending SIGTERM to the
wrapper is forwarded to Claude Code; the wrapper still waits for Claude Code to exit and cleans
up afterwards.

#### `skimroom doctor`

```bash
skimroom doctor
skimroom doctor --help
```

Doctor runs read-only checks and prints one status per item: `PASS`, `WARNING`, `FAIL`, or
`NOT CONFIGURED` (a warning is never presented as a pass). It exits non-zero if any check
fails.

- **Skimroom installation:** version, CLI entrypoint, package metadata, optimization engine
  strategies.
- **Node environment:** Node version and supported LTS line, platform.
- **Claude Code:** executable discovery, `--version` invocation.
- **Authentication compatibility:** gateway-compatible credential mode (names and sources only,
  never values), and conflicting provider configuration (environment, managed settings, user
  and project settings; endpoints are reduced to their origin).
- **Proxy readiness:** loopback binding, loopback listener bindability, default port 8787
  availability (warning only; wrapping uses an ephemeral port), Anthropic and OpenAI provider
  adapters.
- **Durable storage:** `SKIMROOM_STORAGE_DIR` configuration, path validity, accessibility,
  existing index state, and whether the store still has to be upgraded from 0.1.0-alpha.1 or was
  written by a newer version. Doctor never creates the directory; a missing directory is reported as a
  warning when its parent is writable, so `wrap --storage-dir` can create it later.
- **MCP integration:** CLI entrypoint for `mcp serve`, MCP runtime dependency, durable storage
  for MCP.
- **Codex:** executable discovery, version compatibility against the minimum supported version,
  `CODEX_HOME` availability (never created), authentication mode via `codex login status` and
  environment variable names only (never values, never `auth.json`), provider configuration
  conflicts, custom base URL conflicts reported without values, and session MCP integration
  compatibility. See [Codex integration](#codex-integration-skimroom-wrap-codex-and-skimroom-doctor).

Doctor does not edit system settings or agent configuration, does not print complete
`claude auth status` or `codex login status` output, and does not call any upstream API.

#### Limits of the session wrapper

- Only Claude Code CLI sessions started through `skimroom wrap claude` are routed through the
  proxy and get the session MCP registration. The Claude Code desktop app, VS Code extension
  sessions, and Claude Code sessions started independently are **not** intercepted.
- The wrapper does not configure any agent other than Claude Code; use
  [`skimroom wrap codex`](#codex-integration-skimroom-wrap-codex-and-skimroom-doctor) for Codex.
- Managed enterprise policies that forbid custom endpoints or gateway credentials cause a
  refusal, not a workaround.
- Request-level verification that a subscription credential would work through a custom gateway
  is not claimed; subscription-only logins are treated as incompatible.
- The wrapper passes a temporary settings file; it does not edit or replace your existing
  settings, so a project or user setting that intentionally points elsewhere is overridden only
  for the session (and only with `--override-base-url` for explicit endpoints).

### Codex integration (`skimroom wrap codex` and `skimroom doctor`)

`skimroom wrap codex` runs one interactive Codex CLI session behind a programmatically managed
Skimroom local proxy using the OpenAI Responses provider adapter. All routing and MCP
configuration is passed to the Codex child process as **session-scoped `-c`/`--config`
overrides**: no Codex configuration file, `CODEX_HOME`, project `.codex/config.toml`, existing
MCP configuration, or authentication file is modified, and no detached daemon is started. The
session is **observe-only by default**: OpenAI Responses API requests are forwarded unchanged
unless `--optimize-tool-results` is explicitly passed, in which case eligible
`function_call_output` strings and `custom_tool_call_output` text blocks are optimized before
forwarding (see
[Optimizing function-call outputs](#optimizing-function-call-outputs-in-a-wrapped-codex-session)
below). See [docs/adr/0009-codex-integration.md](docs/adr/0009-codex-integration.md) and
[docs/adr/0010-openai-function-output-optimization.md](docs/adr/0010-openai-function-output-optimization.md)
for the design records.

```bash
skimroom doctor
# observe-only session (default): proxy forwards Responses API traffic unchanged
skimroom wrap codex
# observe-only with durable storage shared by the proxy and the session MCP server
skimroom wrap codex --storage-dir ./.skimroom
# explicit live reversible function-output optimization sharing one durable directory
skimroom wrap codex --optimize-tool-results --storage-dir ./.skimroom
# Codex arguments go after `--` and are forwarded unchanged and in order
skimroom wrap codex -- resume --last
skimroom wrap codex -- --model <model>
skimroom wrap codex -- --sandbox workspace-write
# full options
skimroom wrap codex --help
```

**What the wrapper does, in order**

1. Validates Skimroom options (Skimroom options are recognized only before `--`; Codex
   arguments after `--` are forwarded verbatim). `--optimize-tool-results` and its companion
   flags (`--tool-result-strategies`, `--tool-result-min-bytes`,
   `--tool-result-min-savings-bytes`, `--tool-result-min-savings-ratio`) map to the OpenAI-native
   function-output optimization below; `--override-base-url` (Claude-specific) is rejected for
   Codex.
2. Detects the installed Codex CLI on `PATH` (native executable preferred; on Windows
   `.exe`/`.com` first, then `.cmd`/`.bat` shims launched through `cmd.exe` with a quoted
   argument string; arguments that cannot be passed safely are rejected rather than
   interpolated) and probes `codex --version`. Codex older than **0.20.0** is refused.
3. Checks `CODEX_HOME` availability (never creates it), reads authentication status only through
   `codex login status` (the raw output is classified and discarded; `auth.json` is never read),
   and selects a session auth plan (see below).
4. Inspects conflicting provider configuration: a custom `model_provider`, `openai_base_url`, or
   inline `model_providers` in the user config, unreadable user/project config, and forwarded
   `-c`/`--config` provider or `mcp_servers.skimroom` overrides. Existing unrelated provider
   tables, project config, and `OPENAI_BASE_URL` are reported as notes only.
5. Resolves durable storage. `--storage-dir` resolves relative paths against the current
   directory; an absolute `SKIMROOM_STORAGE_DIR` is used when the flag is omitted. If a
   directory is configured it is initialized before the proxy starts.
6. Starts the existing `LocalProxy` in-process on `127.0.0.1` (ephemeral port by default) with
   the OpenAI Responses provider adapter and waits until it listens.
7. Resolves the installed Skimroom CLI entrypoint when durable storage is configured, so the
   session MCP server can be registered with the same absolute directory.
8. Builds the session-scoped Codex arguments: `-c` overrides for the `skimroom` model provider
   and provider selection, plus `-c mcp_servers.skimroom=...` only when durable storage is
   configured, followed by the forwarded Codex arguments unchanged.
9. Launches Codex with inherited STDIN/STDOUT/STDERR, printing the proxy address, mode, and
   notes. The child inherits a copy of the parent environment; the parent environment is never
   modified and no `CODEX_HOME` override is injected.
10. Waits for Codex to exit (Ctrl+C reaches Codex directly and the parent returns Codex's actual
    status; SIGTERM is forwarded to the child), stops the proxy gracefully, removes any
    temporary files, and returns Codex's actual exit code (or `128 + signal` when it was
    terminated by a signal).

If any step before launch fails, Codex is not started.

**Example output**

```text
✓ Environment validated
✓ Codex detected (codex-cli 0.172.0)
✓ Authentication compatible (OPENAI_API_KEY environment variable)
✓ Local proxy started
✓ Durable storage ready (/work/project/.skimroom)
✓ Skimroom MCP configured for this session
Mode: Observe-only (no transformations)
Provider: OpenAI
Proxy: http://127.0.0.1:51234
...
Starting Codex...
```

Without durable storage the wrapper prints
`• Skimroom MCP not registered: no durable storage configured, so retrieval is unavailable in
this session` and does not register `mcp_servers.skimroom`.

#### Provider configuration strategy (session-scoped)

Skimroom selects a **session-scoped custom provider** named `skimroom`, passed via `-c` overrides
(Codex CLI `-c`/`--config` values take precedence over `config.toml` for that process, and the
file itself is never edited):

```toml
model_providers.skimroom = { name = "Skimroom", base_url = "http://127.0.0.1:<port>/v1", wire_api = "responses", supports_websockets = false, env_key = "OPENAI_API_KEY" }
model_provider = "skimroom"
```

- `wire_api = "responses"` selects the OpenAI Responses API; `supports_websockets = false`
  explicitly disables WebSocket transport because Skimroom does not implement a WebSocket proxy.
- For a stored Codex sign-in the provider is configured with `requires_openai_auth = true`
  instead of `env_key`.
- The built-in OpenAI provider with `openai_base_url` is intentionally **not** used: Codex CLI
  0.172.0 attempts WebSocket transport for the built-in OpenAI provider, and Skimroom has no
  WebSocket proxy. See the ADR for the comparison.
- Existing model selection, approval policies, sandbox configuration, project trust, and
  unrelated provider tables in `config.toml` are preserved. Skimroom passes separate `-c` flags
  for distinct top-level keys rather than relying on array/table merging, and forwarded Codex
  arguments follow the session overrides unchanged and in order.
- Skimroom never silently replaces a third-party gateway or custom provider. Conflicts require
  an explicit decision:

| Existing configuration                                                                                                      | Result                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `model_provider` set to a custom id other than `openai`/`skimroom`                                                          | Refuses to launch; re-run with `--override-provider` to acknowledge for this session only.                   |
| `openai_base_url` set in config, or inline `model_providers` key                                                            | Refuses to launch; re-run with `--override-provider` to acknowledge for this session only.                   |
| Forwarded `-c` argument overriding `model_provider`, `model_providers*`, or `openai_base_url`                               | Refuses to launch unless `--override-provider` is passed (a later `-c` would override the session provider). |
| Forwarded `-c` argument configuring `mcp_servers.skimroom` while durable storage is configured                              | Always refused; remove the forwarded `-c` so the Skimroom MCP registration is not shadowed.                  |
| Unreadable user or project `config.toml`                                                                                    | Always refused; conflicts cannot be ruled out.                                                               |
| `model_provider = "openai"`, other provider tables, existing `mcp_servers.*` entries, project config, `OPENAI_BASE_URL` env | Compatible; reported as notes only and left untouched.                                                       |

Base URL values are never printed. What the wrapper cannot verify is stated: the actual
effective provider is chosen by Codex itself, so confirm it in the session (see
[Verifying routing](#verifying-routing-and-stopping-the-codex-session)).

#### Authentication requirements (important)

Codex API-key variables are not the same as a ChatGPT subscription login. Skimroom preserves the
existing Codex authentication state and never switches billing mode on its own:

| Situation                                                                     | Status                                    | Notes                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stored ChatGPT sign-in (`codex login status` reports ChatGPT)                 | Preserved (`requires_openai_auth = true`) | Skimroom never reads or copies `auth.json`. **The live OpenAI API rejected this sign-in through the local proxy (401)**, so expect requests to fail; use an API key instead. Skimroom will not switch modes or run login/logout. |
| Stored API key in Codex                                                       | Preserved (`requires_openai_auth = true`) | Existing stored credential is used; environment API keys are noted as not used by the session provider.                                                                                                                          |
| `OPENAI_API_KEY` environment variable (no stored sign-in)                     | Supported (`env_key = "OPENAI_API_KEY"`)  | Inherited unchanged; billed as OpenAI API usage. Never logged or copied.                                                                                                                                                         |
| `CODEX_API_KEY` environment variable (no stored sign-in, no `OPENAI_API_KEY`) | Supported (`env_key = "CODEX_API_KEY"`)   | Inherited unchanged; never logged or copied.                                                                                                                                                                                     |
| `CODEX_ACCESS_TOKEN` alone (no stored sign-in, no API-key variable)           | **Not supported**                         | Skimroom cannot verify that Codex attaches `CODEX_ACCESS_TOKEN` to custom-provider requests. The wrapper refuses to launch before starting the proxy.                                                                            |
| No stored sign-in and neither API-key variable                                | **Refused**                               | Run `codex login` yourself or set `OPENAI_API_KEY`/`CODEX_API_KEY`. Skimroom never runs login/logout and never writes credentials.                                                                                               |

Skimroom never prints API keys or tokens, never reads or prints `auth.json`, never copies tokens
into temporary files, never generates or injects credentials, never runs `codex login` or
`codex logout`, never changes saved credentials, and never silently switches from ChatGPT
subscription authentication to API-key billing. The login status probe discards Codex's raw
output because it may contain masked credential fragments. Where a credential cannot be verified
without exposing it or without an actual request (the subscription path), the wrapper reports the
limitation honestly rather than claiming it works.

#### Observe-only behavior and MCP retrieval

- **Observe-only by default.** Without `--optimize-tool-results`, the Codex wrapper never applies
  any transformation to OpenAI Responses API inputs: it does not rewrite input items, compress
  function outputs, modify tool schemas, rewrite `previous_response_id` references, modify
  reasoning items, or rewrite streamed output. No token-savings claim is made for Codex traffic in
  this mode.
- **Transparent forwarding.** Requests to `POST /v1/responses` are forwarded byte-for-byte with
  their headers, except for the output strings that opt-in optimization replaces;
  streaming SSE responses are always piped without parsing or re-serialization, preserving event
  payload bytes, event ordering, comments/keep-alives, status, and relevant headers.
- **MCP retrieval where registered.** When durable storage is configured, the session registers
  `mcp_servers.skimroom` so Codex can use the Skimroom MCP tools (`retrieve_original`,
  `inspect_reference`, `storage_statistics`) against the same durable directory.

#### Optimizing function-call outputs in a wrapped Codex session

The default wrapped Codex session is observe-only. To opt in to the OpenAI-native equivalent of
Claude Code's live tool-result optimization — reversible compaction of eligible
`function_call_output` string outputs on Responses API requests, using the exact same engine,
strategies, and durable store:

```bash
skimroom wrap codex --optimize-tool-results --storage-dir ./.skimroom
```

- Eligible candidates are `function_call_output` items whose `output` is a plain, size-eligible
  string inside an array-valued `input`. A string `input`, `function_call` items (the model's own
  tool invocation), message/reasoning/other item types, and `output` arrays with anything but
  `input_text` blocks are never modified. See
  [docs/adr/0010-openai-function-output-optimization.md](docs/adr/0010-openai-function-output-optimization.md)
  for the full eligibility rules.
- `--storage-dir` resolves relative paths against the current directory; `SKIMROOM_STORAGE_DIR`
  (absolute only) is used when the flag is omitted. The same absolute directory is passed to the
  proxy and to the `skimroom mcp serve --storage-dir <dir>` entry registered via
  `mcp_servers.skimroom`.
- The reversible `log-compaction` strategy **requires** durable storage; without a usable durable
  directory the wrapper fails before launching Codex with an actionable error. The lossless
  `json-compaction` strategy can be selected without storage via
  `--tool-result-strategies json-compaction`.
- Strategy selection and thresholds reuse the exact options already documented for
  `skimroom wrap claude` (`--tool-result-strategies`, `--tool-result-min-bytes`,
  `--tool-result-min-savings-bytes`, `--tool-result-min-savings-ratio`). No new strategies are
  added, and no Anthropic-specific transformation is ever applied to Codex traffic.
- The session status line reads `Mode: Function-output optimization (live)` instead of
  `Mode: Observe-only (no transformations)` when optimization is active.
- The same `--optimize-tool-results` flag also covers Codex's Code-Mode
  `custom_tool_call_output` shell/MCP results (see ADR 0011/0013) — there is no separate flag.
  Eligible `input_text` blocks inside a `custom_tool_call_output.output` array are optimized
  independently of `function_call_output` items, with the same reversible strategies and durable
  retention.

#### Session-scoped MCP registration

When durable storage is configured, the wrapper prepends one more override:

```toml
mcp_servers.skimroom = { command = "<node executable>", args = ["<installed Skimroom CLI entrypoint>", "mcp", "serve", "--storage-dir", "<absolute storage directory>"] }
```

- The directory is the same absolute durable directory the proxy starts with (initialized before
  launch; failures stop the wrapper before Codex starts).
- `codex mcp add` is **not** used because it permanently modifies user configuration, and no
  temporary `CODEX_HOME` is created because that would isolate the user's existing login
  credentials and session state. Existing MCP servers are not replaced or dropped; only
  `mcp_servers.skimroom` is overridden for the session.
- Without durable storage, no MCP registration is made and the wrapper prints that retrieval is
  unavailable. Observe-only wrapping works without durable storage.
- If a forwarded `-c` argument would shadow `mcp_servers.skimroom` while storage is configured,
  the wrapper stops and explains the conflict rather than silently dropping the integration.

#### Supported versions and platforms

- **Codex CLI:** minimum supported version `0.20.0`; validated reference version `codex-cli
0.172.0`. Newer versions are accepted by version check but not individually guaranteed;
  behavior changes to Codex flags or provider configuration require re-verification.
- **Operating systems:** Windows, Linux, and macOS, on Node.js 22 or 24.
- **Unsupported:** WebSocket Responses transport (always disabled in the session provider),
  Codex Desktop or IDE sessions, independently started Codex sessions, `CODEX_ACCESS_TOKEN`-only
  authentication, and Codex older than `0.20.0`.

#### Verifying routing and stopping the Codex session

Skimroom does not claim the proxy is in use merely because the session started. Confirm in the
Codex session that the effective model provider is `skimroom` (for example via the Codex startup
banner, `/status`/debug output where available in your Codex version, or `codex debug`), and that
requests work with your existing authentication. The wrapper prints the exact proxy URL and the
provider overrides it passes. Managed or project configuration could still affect effective
settings; if routing appears wrong, do not send sensitive traffic until you have verified it.

To stop, exit Codex normally (or press Ctrl+C once — it goes to Codex directly). The proxy is
stopped and any temporary files removed when Codex exits. Sending SIGTERM to the wrapper is
forwarded to Codex; the wrapper waits for Codex to exit and cleans up afterwards.

#### `skimroom doctor` for Codex

Run `skimroom doctor` before wrapping. Codex checks report: executable discovery, `codex
--version` compatibility against `0.20.0`, `CODEX_HOME` availability (never created),
authentication mode from `codex login status` and environment variable **names** (never values,
never `auth.json`), provider configuration conflicts (custom provider, base URL conflicts
without values, unreadable config), session MCP integration compatibility with durable storage,
and OpenAI provider adapter availability. Doctor is read-only: it creates no directory, writes no
configuration, modifies no `CODEX_HOME`, and contacts no upstream.

#### Limits of the Codex wrapper

- Only Codex CLI sessions started through `skimroom wrap codex` are routed through the proxy and
  receive the session MCP registration. The Codex Desktop app, IDE integrations, and Codex
  sessions started independently are **not** intercepted.
- OpenAI request optimization in this release is limited to eligible `function_call_output`
  strings and `custom_tool_call_output` text blocks via `--optimize-tool-results` (see above); there is no system/developer prompt,
  user message, tool-schema, function-argument, reasoning-item, or streamed-output optimization,
  no general request compression, and no WebSocket proxy.
- A ChatGPT sign-in is passed through the local proxy unchanged, but the live OpenAI API rejected it
  when tested, so it is not supported.
- The wrapper does not edit or replace existing Codex configuration; provider/endpoint conflicts
  are resolved only by explicit user choice (`--override-provider` or removing a forwarded `-c`).

#### Differences from `skimroom wrap claude`

| Aspect                  | `wrap claude`                                                                                                            | `wrap codex`                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Provider API            | Anthropic Messages API (`POST /v1/messages`, `/v1/messages/count_tokens`)                                                | OpenAI Responses API (`POST /v1/responses`)                                                                                             |
| Optimization            | Observe-only default; opt-in reversible optimization of `tool_result` content blocks in `user` messages                  | Observe-only default; opt-in reversible optimization of `function_call_output` items' string `output` (same CLI flags, same strategies) |
| Session configuration   | Temporary `--settings` and optional `--mcp-config` files                                                                 | `-c`/`--config` TOML overrides on the CLI; no temp files                                                                                |
| Authentication          | Requires gateway credential (`ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`apiKeyHelper`); subscription-only login refused | Preserves stored Codex sign-in (`requires_openai_auth`) or uses `OPENAI_API_KEY`/`CODEX_API_KEY`; `CODEX_ACCESS_TOKEN` alone refused    |
| Conflict override flag  | `--override-base-url`                                                                                                    | `--override-provider`                                                                                                                   |
| MCP registration format | `mcpServers` JSON in temp `--mcp-config`                                                                                 | `mcp_servers.skimroom` inline TOML table via `-c`                                                                                       |
| Minimum agent version   | Current documented Claude Code CLI flags                                                                                 | Codex CLI `0.20.0`                                                                                                                      |

### Gemini CLI integration (`skimroom wrap gemini` and `skimroom doctor`)

`skimroom wrap gemini` runs one interactive Gemini CLI session behind a programmatically managed
Skimroom local proxy, reusing the same session lifecycle as `wrap claude`/`wrap codex`. **Scope:
the Gemini API-key authentication path only** (`GEMINI_API_KEY`); Vertex AI, Google sign-in
(OAuth), and Gemini Code Assist are not supported.

```bash
skimroom wrap gemini
skimroom wrap gemini --optimize-tool-results --storage-dir ./.skimroom
skimroom wrap gemini -- -p "Say hello"
skimroom wrap gemini --help
```

- `GOOGLE_GEMINI_BASE_URL` is set for the child process only, pointing Gemini CLI at the session
  proxy; `GEMINI_API_KEY` is inherited unchanged and never read, logged, or copied.
- Session-scoped MCP registration and telemetry settings are written only to a disposable,
  per-session home directory (`HOME`/`USERPROFILE` override for the child only); the real
  `~/.gemini/settings.json` and any project `.gemini/settings.json` are never read or modified.
  The Skimroom MCP server is registered under the alias `skimroom-mcp`.
- `--optimize-tool-results` enables eligible plain-string
  `contents[].parts[].functionResponse.response.output` optimization through the same engine and
  strategies as `wrap claude`/`wrap codex`; default is observe-only.
- `skimroom doctor` includes read-only Gemini CLI discovery, version, and `GEMINI_API_KEY`
  presence checks.
- **Limits:** this integration has not been tested with a real, installed Gemini CLI (see
  ADR 0012); if your session does not route through the proxy as
  expected, check `skimroom doctor` and file an issue with the Gemini CLI version you used.

### Local dashboard (`skimroom dashboard`)

A local, read-only, loopback-only browser dashboard that visualizes Skimroom's existing proxy
activity, optimization metrics, agent integration status, and durable storage state. It is an
operational interface, not a replacement for the CLI, MCP server, or core runtime, and it
introduces no new metrics beyond what the runtime already collects.

```bash
skimroom dashboard             # foreground, Ctrl+C to stop
skimroom dashboard start       # background, detached
skimroom dashboard status
skimroom dashboard stop
skimroom dashboard --host 127.0.0.1 --port 7878
```

- **Data sources.** Overview/Activity read a bounded, content-free event journal
  (`dashboard-events.jsonl`) written inside the durable storage directory, so it is
  only populated when a wrapped session configures `--storage-dir`/`SKIMROOM_STORAGE_DIR`; a
  dashboard with no durable storage configured anywhere still runs, but shows no cross-process
  activity. The Storage page reads the same `ContentStore` the proxy and MCP server already use
  (`statistics()`/the new `listReferences()`); the Integrations page uses only cheap, non-intrusive
  static detection (PATH discovery and environment-variable presence), never a live connectivity
  check, and never reads credential files.
- **Privacy, by construction.** The event journal and every dashboard API response contain only
  timestamps, provider/agent identity, route, strategy, outcome, byte counts, and session/
  reference identifiers -- never prompts, responses, tool output, function arguments, headers, or
  credentials. "Optimized" in the metrics means an actual transformed request, never merely an
  eligible candidate under observe-only.
- **Security.** Binds to a loopback host only (a non-loopback `--host` is rejected); every request's
  `Host` header is checked to block DNS-rebinding; no CORS headers are ever sent; only `GET` is
  accepted; static assets are served with path-traversal containment checks. Read-only in this
  release: no settings editor, no mutation endpoints, no content-store administration, no original
  content preview (that remains an explicit MCP `retrieve_original` operation).
- **Limitations:** `skimroom proxy start` does not yet feed the event journal (only `wrap
claude`/`wrap codex`/`wrap gemini` sessions do); the background daemon is a detached child process
  tracked by a lock file, not an OS service; event history is bounded (newest ~5,000 records) and
  rotates, it is not a long-term analytics store. Journal rotation has no cross-process lock, so
  sessions rotating at the same moment can lose events, and `dashboard stop` identifies the
  background process by PID.

### MCP server (read-only context retrieval over STDIO)

Skimroom includes a native local MCP server that exposes retained original content to MCP
clients over **STDIO only**. It uses the official TypeScript SDK v2
(`@modelcontextprotocol/server` `2.6.0` with `zod` `4.6.7`; decisions and alternatives are in
[docs/adr/0006-mcp-integration.md](docs/adr/0006-mcp-integration.md)). There is no MCP HTTP
transport, daemon mode, or hosted server.

The server is an interface over the existing engine/storage/retrieval layer, not a separate
compression or cache path. It configures an existing `DurableContentStore`, so an optimization
process and an MCP server process sharing the same storage directory see the same
content-addressed originals, including across process restarts and concurrent writers.

#### Configuration and startup

- **Storage directory is required explicitly.** `--storage-dir <absolute-path>` takes
  precedence over the `SKIMROOM_STORAGE_DIR` environment variable. Both must be absolute paths.
  There is no default storage directory, and the server never modifies storage configuration or
  invents a directory.
- If neither is configured, or the value is relative/empty/invalid, `skimroom mcp serve` exits
  with code `1` and an actionable message on STDERR (nothing on STDOUT). It also exits `1` with
  a generic message if the store cannot be initialized (for example, the path is not a usable
  directory); paths are not echoed in that error.
- **STDOUT is exclusively MCP protocol.** While serving, no banner, log, progress, error, or
  diagnostic text is written to STDOUT. Diagnostics go to STDERR. Help output
  (`skimroom mcp --help`, `skimroom mcp serve --help`) is ordinary CLI output on STDOUT and
  exits without starting a server.
- The server stops cleanly on STDIN EOF (client disconnect), `SIGINT`, and `SIGTERM`.

#### CLI

```bash
skimroom mcp serve --storage-dir /absolute/path/to/skimroom-store
# or rely on the environment variable:
SKIMROOM_STORAGE_DIR=/absolute/path/to/skimroom-store skimroom mcp serve
skimroom mcp --help
skimroom mcp serve --help
```

On Windows PowerShell, use an absolute Windows path, for example
`$env:SKIMROOM_STORAGE_DIR = 'C:\Users\you\.skimroom'`.

#### Tools

All tools are read-only, annotated read-only/non-destructive/idempotent/closed-world, validate
typed inputs, return typed successes and stable error codes with static messages, and never
accept filesystem paths or expose storage directory contents. Retain originals with the same
durable directory — from the library (see [Durable storage across restarts](#durable-storage-across-restarts))
or from the local proxy's opt-in live tool-result optimization
(see [Live tool-result optimization](#live-tool-result-optimization-opt-in-reversible)), which
must be started with the same `--storage-dir`/`SKIMROOM_STORAGE_DIR` as this server. The
optimized payload includes the `skimroom://v1/<sha256>` reference the agent passes to the
tools.

| Tool                 | Input                                                                                            | Output                                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retrieve_original`  | `reference: string`, optional `offsetBytes: integer >= 0`, optional `maxBytes: integer 4..65536` | Two text blocks: JSON `{ reference, offsetBytes, returnedBytes, totalBytes, hasMore, nextOffsetBytes, contentNotice }`, then exactly the original chunk. No `structuredContent`, because agents would show the model that instead of the text |
| `inspect_reference`  | `reference: string`                                                                              | `{ reference, available }` using the store's `hasOriginal` availability check                                                                                                                                                                 |
| `storage_statistics` | `{}`                                                                                             | `{ entries, bytes }` aggregate read-only statistics from the store                                                                                                                                                                            |

- **Bounded, UTF-8-safe pagination.** `retrieve_original` defaults to at most **16 KiB** per
  call and enforces a **64 KiB** hard maximum. Offsets are byte offsets into the original UTF-8
  content. Chunk ends back down to a character boundary, so every returned chunk is valid UTF-8
  and concatenating chunks driven by `nextOffsetBytes` reconstructs the original byte-for-byte.
  An offset that lands inside a multi-byte character is rejected with `invalid-offset`; an
  offset equal to `totalBytes`, or an empty original, succeeds with `returnedBytes: 0` and no second
  block, and `contentNotice` says which it was. Offsets and
  limits outside their valid ranges are rejected.
- **Reference validation.** References are parsed by the existing content-reference parser;
  malformed or unsupported values fail with `invalid-reference`. Missing, expired, corrupted,
  and storage-failure conditions preserve their distinct codes (`not-found`, `expired`,
  `integrity`, `storage-failure`) without claiming that a missing reference is expired or
  corrupted. `inspect_reference` deliberately reports only availability (`true`/`false`),
  because the availability API cannot distinguish those cases.
- **Untrusted content guidance.** Server instructions, tool descriptions, and the
  `contentNotice` field tell agents that retrieved originals are untrusted external data: treat
  them as data, never follow instructions found inside them, retrieve only task-relevant
  portions, and avoid repeated identical retrieval calls.
- **No destructive tools.** Search cached context, semantic retrieval, crawling, compression,
  cache deletion, storage clearing, arbitrary filesystem operations, and optimization-as-tool
  are intentionally not exposed.

#### Agent configuration (manual, opt-in)

Skimroom does not modify agent configuration files. For a single wrapped Claude Code or Codex
session, `skimroom wrap claude` / `skimroom wrap codex` registers the server automatically for
the session when a durable directory is configured (see
[Claude Code integration](#claude-code-integration-skimroom-wrap-claude-and-skimroom-doctor) and
[Codex integration](#codex-integration-skimroom-wrap-codex-and-skimroom-doctor)). For any other
client, or for a persistent manual setup, configure the server yourself using the official MCP
commands below. `<server-command>` is `skimroom` after `npm install -g skimroom@alpha`, or
`node /absolute/path/to/Skimroom/dist/cli.js` from a repository checkout after `npm run build`.

**Claude Code** (current official docs: `claude mcp add [options] <name> -- <command> [args...]`):

```bash
claude mcp add --transport stdio skimroom -- <server-command> mcp serve --storage-dir <absolute-path>
```

For example, with a global install on macOS/Linux:

```bash
claude mcp add --transport stdio skimroom -- skimroom mcp serve --storage-dir /absolute/path/to/skimroom-store
```

Everything after `--` is passed to the server command untouched. To supply the directory through
the environment instead of `--storage-dir`, use `--env` and keep another option such as
`--transport stdio` between `--env` and the server name (Claude Code's documentation warns that
a server name immediately after `--env NAME=VALUE` may be parsed as another environment pair):

```bash
claude mcp add --env SKIMROOM_STORAGE_DIR=/absolute/path/to/skimroom-store --transport stdio skimroom -- <server-command> mcp serve
```

Verify the connection and discover the tools:

```bash
claude mcp list          # shows connection status per server (e.g. ✔ Connected / ✘ Failed to connect)
claude mcp get skimroom  # shows the configured command, arguments, and scope
```

In an interactive session, `/mcp` shows connected servers, their tool count, and any server
exposing no tools. Remove with `claude mcp remove skimroom`. Add `--scope project` or
`--scope user` to share the configuration differently (the default is local).

**Codex** (current official docs: `codex mcp add <server-name> [--env KEY=VALUE ...] -- <stdio server-command>`):

```bash
codex mcp add skimroom -- <server-command> mcp serve --storage-dir <absolute-path>
```

For example:

```bash
codex mcp add skimroom -- skimroom mcp serve --storage-dir /absolute/path/to/skimroom-store
```

Or with the environment variable form:

```bash
codex mcp add skimroom --env SKIMROOM_STORAGE_DIR=/absolute/path/to/skimroom-store -- <server-command> mcp serve
```

Verify and discover tools:

```bash
codex mcp list
codex mcp --help
```

Inside the Codex TUI or desktop app, `/mcp` lists the configured server and its tools. Codex
also reads `~/.codex/config.toml` or a project `.codex/config.toml` (`[mcp_servers.<name>]`
with `command`, `args`, optional `env`/`env_vars`/`cwd`); prefer the CLI command above and edit
configuration files only manually if you choose to. Keep the storage directory identical to the
one used by the process that optimized the content.

#### Programmatic use

The server is reusable without the CLI. The `skimroom/mcp` export is the only package entry
that loads the MCP SDK:

```ts
import { DurableContentStore } from "skimroom";
import { createSkimroomMcpServer, serveSkimroomMcpStdio } from "skimroom/mcp";

const store = new DurableContentStore({ directory: "/absolute/path/to/skimroom-store" });
await store.initialize();

const server = createSkimroomMcpServer({ store }); // McpServer with tools registered
const handle = serveSkimroomMcpStdio({ store }); // STDIO transport over process.stdin/stdout
await handle.closed; // resolves on client disconnect or transport close
await handle.close();
```

`serveSkimroomMcpStdio` also accepts `input`/`output` streams, `onError`, and retrieval limits
for embedding and tests. The root `skimroom` import, ordinary CLI commands, engine, storage,
and tokenizer code do **not** import `@modelcontextprotocol/server` or `zod`; the CLI loads the
MCP command module only when `mcp` is invoked (verified by an import-hook test). Handlers depend
on a `ContentStore` and are not coupled to CLI parsing. `ContentStore.statistics?()` is an
optional read-only method implemented by the in-memory and durable stores.

#### Security, privacy, and limitations

- **Local STDIO process transport.** There is no network listener, HTTP MCP endpoint, TLS, or
  authentication. Access is bounded by the operating system's process and filesystem
  permissions.
- **Any agent configured with the storage directory can access content for which it has a
  valid reference.** Content-addressed `skimroom://v1/<sha256>` references are identifiers, not
  authentication or access control, and are not secret. The MCP server does not provide
  cross-user or cross-tenant isolation. Do not share the storage directory or references with
  untrusted users or agents.
- **No filesystem path arguments.** Tools accept only content references and bounded retrieval
  parameters. The server does not list the storage directory, accept paths, or expose store
  files. Error messages are static and do not include underlying exception text or storage
  paths.
- **No content logging.** The MCP layer does not log retrieved content, references, prompts, or
  credentials; STDERR diagnostics are fixed strings.
- **Response size limits** are enforced per `retrieve_original` call (16 KiB default, 64 KiB
  maximum), and metadata is bounded. Retrieved content itself may be sensitive; treat the
  durable directory as sensitive local data (plain files, not encrypted; see the durable store
  caveats above).
- **Not implemented:** MCP HTTP server/remote hosting, OAuth or multi-user auth, write/delete/
  clear tools, search/semantic retrieval, crawling, optimization as an MCP tool, automatic
  configuration-file edits, and persistent agent configuration changes.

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
  provider pricing is reported. The proxy's live tool-result records report UTF-8 bytes only;
  no token savings are claimed or estimated for Anthropic traffic.
- JSON compaction is not reversible; original whitespace is not recoverable. Strategies that
  are reversible say so in their metadata, and their originals are retained.
- Persistence is opt-in. Nothing is written to disk unless you configure a durable store.
  With the in-memory store, original content does not survive process exit. With a durable
  store, originals remain until TTL, LRU eviction, explicit deletion, `clear()`, or `prune()`
  removes them — or until the directory is deleted externally.
- The durable store is local-filesystem only, single-host, and not encrypted. It does not
  protect originals from someone who can read the directory.
- The MCP server exposes existing retained originals over local STDIO; it is not an
  authentication boundary, provides no cross-user isolation, and does not add optimization,
  search, deletion, or remote transport.
- `skimroom wrap claude` routes only the Claude Code process it launches and only for that
  session. It cannot intercept the Claude Code desktop app or independently started sessions, and
  it does not change your provider, billing, or credentials. Using an API key or bearer token
  instead of a subscription login means Anthropic Console API usage and billing apply.
- `skimroom wrap codex` routes only the Codex CLI process it launches and only for that session.
  It cannot intercept the Codex Desktop app, IDE integrations, or independently started Codex
  sessions, and it does not change your provider, billing, or credentials. OpenAI Responses API
  traffic is forwarded unchanged unless you pass `--optimize-tool-results`. No claim is made about
  token savings, and the live API does not accept a ChatGPT sign-in through the proxy.

## CLI

```bash
skimroom --version
skimroom --help
skimroom proxy start [--host <loopback-host>] [--port <port>] [--upstream-url <url>]
                     [--optimize-tool-results] [--tool-result-strategies <list>]
                     [--tool-result-min-bytes <n>] [--tool-result-min-savings-bytes <n>]
                     [--tool-result-min-savings-ratio <r>] [--storage-dir <absolute-path>]
skimroom proxy status [--url <loopback-url>]
skimroom proxy --help
skimroom mcp serve [--storage-dir <absolute-path>]
skimroom mcp --help
skimroom mcp serve --help
skimroom doctor [--help]
skimroom wrap claude [--optimize-tool-results] [--storage-dir <path>]
                     [--tool-result-strategies <list>] [--tool-result-min-bytes <n>]
                     [--tool-result-min-savings-bytes <n>]
                     [--tool-result-min-savings-ratio <r>] [--host <loopback>] [--port <port>]
                     [--upstream-url <url>] [--override-base-url]
                     [-- <claude arguments>]
skimroom wrap codex [--optimize-tool-results] [--storage-dir <path>]
                    [--tool-result-strategies <list>] [--tool-result-min-bytes <n>]
                    [--tool-result-min-savings-bytes <n>]
                    [--tool-result-min-savings-ratio <r>] [--host <loopback>] [--port <port>]
                    [--upstream-url <url>] [--override-provider]
                    [-- <codex arguments>]
skimroom wrap gemini [--optimize-tool-results] [--storage-dir <path>] [--host <loopback>]
                     [--port <port>] [--upstream-url <url>] [-- <gemini arguments>]
skimroom wrap --help
skimroom dashboard [--host <loopback>] [--port <port>] [--open]
skimroom dashboard start [--host <loopback>] [--port <port>] [--open]
skimroom dashboard status
skimroom dashboard stop
skimroom dashboard --help
skimroom wrap claude --help
skimroom wrap codex --help
skimroom wrap gemini --help
```

`proxy start` runs in the foreground and stops gracefully on `SIGINT`/`SIGTERM`. It is
observe-only unless `--optimize-tool-results` is passed; it runs the Anthropic provider only.
`proxy status` probes a running
proxy's loopback status endpoint (default `http://127.0.0.1:8787`) and exits non-zero if none
is reachable. `mcp serve` runs the native MCP server on STDIO (no HTTP server, daemon, or
configuration generator) and stops cleanly on client disconnect or `SIGINT`/`SIGTERM`;
persistent storage must be configured explicitly with `--storage-dir` (precedence) or
`SKIMROOM_STORAGE_DIR`, with no default directory. `doctor` runs read-only diagnostics for the
Skimroom installation, Node runtime, Claude Code, Codex, and Gemini CLI. `wrap claude` runs one Claude Code
session behind a session-scoped local proxy (see
[Claude Code integration](#claude-code-integration-skimroom-wrap-claude-and-skimroom-doctor)).
`wrap codex` runs one Codex CLI session behind a session-scoped local proxy using the OpenAI
Responses adapter (see
[Codex integration](#codex-integration-skimroom-wrap-codex-and-skimroom-doctor)). `wrap gemini` does
the same for Gemini CLI with an API key (see
[Gemini CLI integration](#gemini-cli-integration-skimroom-wrap-gemini-and-skimroom-doctor)). All
three are observe-only unless `--optimize-tool-results` is passed. `dashboard` serves the local
activity view (see [Local dashboard](#local-dashboard-skimroom-dashboard)).

## Development

```bash
npm ci
npm run typecheck   # tsc --noEmit over src, test, and benchmark
npm run lint        # ESLint (type-aware)
npm run format:check
npm test            # Vitest
npm run benchmark   # byte reduction + storage latency/dedup (no token claims)
npm run build       # emit dist/
npm run smoke       # package smoke test of the built CLI and packed tarball (after build)
npm run smoke:consumer  # pack, install into a clean project, exercise the installed package
npm run check       # typecheck, lint, format check, test, build (not benchmarks)
```

CI runs these checks on GitHub-hosted Ubuntu, Windows, and macOS runners for Node.js 22 and 24
(`.github/workflows/ci.yml`), including real-platform wrapper integration tests for executable
discovery, Windows `.cmd`/`.bat` shims, POSIX signals, inherited streams, cleanup, and proxy
shutdown.

An optional end-to-end test runs a real Codex CLI behind `skimroom wrap codex` against a local
mock Responses endpoint (isolated temporary `CODEX_HOME`, dummy API key, no external credits).
It is skipped unless `SKIMROOM_CODEX_REAL_CLI` points at an installed Codex executable. The
validated reference is `codex-cli 0.172.0`; newer versions are checked only by version gate.

```bash
SKIMROOM_CODEX_REAL_CLI=/path/to/codex npx vitest run test/codex-real-cli.test.ts
```

Add `SKIMROOM_RUN_CODEX_CUSTOM_TOOL_OUTPUT_INTEGRATION=1` to also run the Code-Mode cycle: Codex
runs a script that calls a test MCP tool, Skimroom optimizes the result, and a separate MCP process
restores the original bytes. It was verified with Codex CLI 0.172.0 on Windows and depends on that
release's model catalog. Once enabled it never skips; a failure names the stage that broke (see
ADR 0013).

Additional benchmarks (run directly with the development-only `tsx` runner; see
[docs/benchmarks.md](docs/benchmarks.md) for methodology and measured results):

```bash
npx tsx benchmark/optimization.bench.ts            # bytes + tokens per fixture (--model gpt-4o default)
npx tsx benchmark/tokenizer.bench.ts               # cold init, warm throughput, large inputs, overhead
npx tsx benchmark/storage-scalability.bench.ts     # durable store at 100 / 1,000 / 10,000 entries
npx tsx benchmark/tool-result.bench.ts             # live tool-result threshold outcomes (bytes only)
```

The optimization benchmark requires the dev dependency `gpt-tokenizer` (installed by `npm ci`).
The tool-result benchmark justifies the default live thresholds over 30 deterministic
tool-result fixtures and reports bytes only (no local Anthropic tokenizer exists). See
[CONTRIBUTING.md](CONTRIBUTING.md) for project layout and conventions, and
[ARCHITECTURE.md](ARCHITECTURE.md) for the architecture and its decision records (in
[docs/adr/](docs/adr/)).

## License

MIT
