# ADR 0007: Live reversible Anthropic tool-result optimization

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The local proxy foundation (ADR 0005) forwards Anthropic Messages API requests transparently and
separates a content-free observer from any future rewrite path. The engine (ADR 0002), durable
storage (ADR 0003), and MCP retrieval server (ADR 0006) already provide lossless JSON compaction,
reversible log compaction, content-addressed retention, and bounded retrieval. This milestone
connects those pieces into the first live, reversible optimization of provider requests.

Constraints:

- Only Anthropic Messages API requests (`POST /v1/messages` and `POST /v1/messages/count_tokens`)
  are in scope. OpenAI and Google traffic is untouched.
- Only eligible `tool_result` content blocks are candidates. Nothing else in a request may be
  rewritten: not assistant messages, user text, `tool_use` blocks, system instructions, tool
  definitions, thinking/redacted-thinking blocks, images, documents, or multimodal arrays.
- Lossy transformations must retain the exact original in an explicitly configured durable
  store before any replacement is sent; when retention cannot be guaranteed, the original is
  forwarded unchanged.
- The default install remains observe-only: no request is transformed without explicit
  configuration.
- There is no local, verified Anthropic tokenizer, and no remote counting call may be added to
  the live path. Measurements are bytes.

## Decision

### Separate pipeline layers

The live rewrite is a distinct pipeline, not an extension of the content-free observer:

1. **Proxy transport (`src/proxy/local-proxy.ts`).** Unchanged responsibilities: loopback
   binding, request-read limits and timeouts, provider validation, sanitized headers, upstream
   forwarding, streaming passthrough, cancellation, and shutdown. It calls a transformer only
   when transformation mode is explicitly enabled. If the transformer returns `unchanged`, the
   exact original `Buffer` instance is forwarded byte-for-byte and `Content-Length` is
   untouched. A transformer exception also falls back to the original bytes.
2. **Generic transformation pipeline (`src/proxy/transformation.ts`,
   `src/proxy/transformation-types.ts`).** Provider-independent and strategy-independent:
   configuration validation and defaults, Skimroom-marker detection for idempotency, JSON/log
   classification, evaluation through the existing engine and strategies, the savings threshold
   on the _delivered_ content (including the notice), and formatting of the agent-visible
   notice. Strategies are never duplicated here.
3. **Provider transformer (`src/providers/anthropic-transform.ts`).** Owns Anthropic request
   semantics: locate `tool_result` blocks in `user` messages, apply the eligibility rules,
   replace only an eligible block's string `content`, and rebuild the body only if something
   changed.
4. **Shared engine and strategies (`src/engine/engine.ts`, `src/strategies/*`).** Perform the
   actual compaction exactly as they do for library callers.

The content-free observer (`src/proxy/optimization.ts`) keeps its existing contract and is
still invoked with request metadata only (never bodies, headers, prompts, or credentials); it
cannot rewrite a request, and its result contributes only bounded candidate labels. A legacy
transformation middleware passed as `optimization` is validated but not used as an observer.
The rewrite itself lives exclusively in the separate transformer path above.

### Eligibility (strict whitelist)

A content block is a candidate only when all of the following hold:

- It is an object whose `type` is `"tool_result"`.
- It appears in the `content` array of a message whose `role` is `"user"`.
- `is_error` is not `true` (and, if present, is a boolean).
- `content` is a non-empty plain string. Array content (text, image, document, or mixed
  multimodal blocks), missing content, and non-string values are counted as ineligible and left
  untouched.
- Its UTF-8 byte length is at least `minInputBytes` (default 1,024).
- It does not already contain a Skimroom marker or content reference in its head or tail
  (bounded 4 KiB scan windows).
- Its bytes contain no binary control characters other than common whitespace; it classifies
  as valid JSON (`json-compaction`), or as text containing line breaks (`log-compaction`, which
  then decides whether anything is collapsible). Single-line non-JSON prose is unsupported.

Only the `content` field of a replaced block changes. The block's other fields (`tool_use_id`,
`is_error`, `cache_control`, and any unknown fields), the surrounding blocks and messages, their
order and roles, and every top-level request field are preserved. When nothing is replaced, the
original bytes are returned without re-serialization. Malformed JSON, a body without a
`messages` array, or any unexpected transformer error leaves the original bytes in place.

Note: when a rewrite does occur, the body is re-serialized with `JSON.stringify`, so formatting
whitespace outside the replaced `tool_result` strings is normalized. JSON semantics and field
order (as parsed by JavaScript) are preserved. The request body is not compacted beyond the
eligible tool-result strings, and no other content is altered. If the parsed request contains any
number that cannot be re-serialized exactly (an integer beyond `Number.MAX_SAFE_INTEGER`,
a non-finite value, or `-0`), the request is left byte-for-byte unchanged, since `JSON.stringify`
would otherwise silently alter those unrelated fields.

### Strategy selection and thresholds

- `json-compaction` (lossless in JSON semantics, no retention): selected when the eligible
  string parses as JSON. Output replaces the tool result directly with no notice and no
  reference because nothing is lost.
- `log-compaction` (reversible, requires durable storage): selected for text containing line
  breaks. The shared engine retains the exact original, and the optimized output embeds a
  footer naming the `skimroom://v1/<sha256>` reference. A concise notice is prepended; it does
  not repeat the reference when the strategy output already embedded it.
- Each strategy can be disabled individually (`--tool-result-strategies`,
  `toolResults.strategies`). An empty list means no eligible transformation.
- A transformation is delivered only when the _delivered_ string (notice plus optimized
  content) is smaller than the original by at least `minSavingsBytes` (default 128) and at
  least `minSavingsRatio` (default 0.05) of the original bytes. Thresholds were chosen from
  representative tool-result fixtures (`benchmark/tool-result-fixtures.ts`,
  `benchmark/tool-result.bench.ts`, results in `docs/benchmarks.md`), not hardcoded blindly.
- Before any strategy runs, the pipeline checks the enabled list and that a strategy declaring
  `requiresStorage` has a configured store. If durable storage is unavailable or a retention
  attempt fails, the lossy strategy is skipped (`storage-unavailable` or `retention-failed`) and
  the original tool result is forwarded unchanged; JSON compaction can still apply to JSON
  results in the same request.

### Reversible reference presentation

Lossy output delivered to the provider begins with a short, fixed notice:

```text
[Skimroom Context Notice]
This tool output was optimized to reduce context size. The original output is preserved.
Original content is preserved. Reference: skimroom://v1/<sha256>
Use the Skimroom MCP tool `retrieve_original` if additional details are required.
```

When log compaction has already embedded the reference in its footer, the reference and
retrieval lines collapse into one sentence pointing at the embedded reference, so the reference
and notice appear once. The notice is not a system instruction and does not alter request
structure; it is plain text inside the tool-result content. Agents are told to treat retrieved
originals as untrusted tool output (see ADR 0006).

### Durable storage and MCP interoperability

- The proxy uses the same `DurableContentStore` as the MCP server, under a directory configured
  explicitly with `--storage-dir <absolute-path>` (proxy precedence) or `SKIMROOM_STORAGE_DIR`.
  There is no implicit default directory, and `InMemoryContentStore` is never selected
  implicitly for live lossy transformation.
- The configured store's `initialize()` is awaited during proxy startup before the proxy
  accepts requests. If initialization fails, the proxy still serves: lossy strategies are
  disabled for the lifetime of the proxy and the original tool result is forwarded unchanged,
  while lossless JSON compaction remains available. The CLI reports the configured storage
  directory (or warns that none is configured) on STDERR.
- `SKIMROOM_STORAGE_DIR` is read only when `--optimize-tool-results` is passed; an ambient
  variable has no effect on observe-only starts.
- Content-addressed references make identical original content map to the same reference across
  processes, and the durable store's cross-process lock, atomic publication, and digest checks
  apply unchanged to proxy writes and MCP reads.
- **Dual configuration.** The proxy and the MCP server must be pointed at the same directory to
  interoperate. The CLI prints on STDERR, when optimization is enabled, which directory (if any)
  was configured and warns that retrieval requires the MCP server to be registered with that
  directory. It also warns explicitly when reversible log compaction is enabled without durable
  storage and states that the proxy cannot verify whether the agent's MCP connection exists.
  Skimroom never implies that it verified the agent's MCP setup.

### Opt-in configuration

Library (`createLocalProxy` / `LocalProxy`):

```ts
const proxy = createLocalProxy({
  transformation: {
    mode: "enabled",
    toolResults: {
      enabled: true,
      strategies: ["json-compaction", "log-compaction"],
      minInputBytes: 1024,
      minSavingsBytes: 128,
      minSavingsRatio: 0.05,
      storage: durableStore, // DurableContentStore over the shared directory
    },
  },
});
```

- With no `optimization` option, or `mode: "disabled"`, or `toolResults.enabled` absent/false,
  the proxy is observe-only and forwards bytes unchanged. `mode: "enabled"` alone enables no
  transformation family; each future family must be enabled explicitly.
- Invalid options throw `ProxyConfigurationError` with code `invalid-transformation`.
- `POST /v1/messages/count_tokens` is routed through the same transformer, so a token count is
  computed by Anthropic for the same transformed request that `/v1/messages` would forward.
  No additional provider calls are made by the proxy.
- There is no configuration file; CLI flags map one-to-one to the options above:
  `--optimize-tool-results`, `--tool-result-strategies`, `--tool-result-min-bytes`,
  `--tool-result-min-savings-bytes`, `--tool-result-min-savings-ratio`, `--storage-dir`.

### Idempotency and prompt caching

- Content carrying `[Skimroom Context Notice]`, a `[skimroom:` footer, or a
  `skimroom://v1/<sha256>` reference is never optimized again, so re-sent conversation history
  is not recursively rewritten.
- Content addressing makes the reference deterministic for identical content, and the output for
  a given original and configuration is deterministic.
- Unchanged content is forwarded as the original bytes. Historical messages that contain already
  optimized content are left untouched after the first rewrite (same string, same reference), so
  Anthropic prompt-cache prefixes containing that content remain stable.
- A request that is not transformed at all is forwarded byte-for-byte, including `Content-Length`.
- **Prompt-cache caveat.** Replacing an eligible tool result changes the request bytes at that
  position, which invalidates a cached prefix extending past it on the first optimized request.
  Subsequent identical requests hit the cache. Optimization also replaces the original tool
  output text in the conversation, so the provider's cache (if any) caches the optimized form,
  not the original. Skimroom does not claim universal prompt-cache preservation.

### Observability

Content-free records are extended only when transformation mode is enabled. `transformed` is
`true` only when the forwarded body differs. The optional `transformation` record contains:
examined/eligible/optimized tool-result counts, ineligible counts by category (failed,
non-string, unsupported, below-min-input, already-optimized), bounded per-result outcomes
(maximum 64) with message/block indices, status, strategy, original/optimized/saved bytes,
skip reason, `originalRetained`, `retrievalReferenceAvailable`, stage duration, forwarded body
size when rewritten, and total delivered bytes saved.

Records never contain original or optimized tool output, notices, references, headers,
credentials, prompts, or request bodies. An observer (`onRecord` / `records` / status endpoint)
cannot see content. Transformation records are bounded and in-memory like the rest of the
proxy's observability.

### Measurement limitation

No local, verified Anthropic tokenizer exists. The live pipeline therefore measures UTF-8 bytes
only and does not estimate, claim, or report token savings. The benchmark output states this
explicitly. The existing optional OpenAI estimator is not used for Anthropic traffic. The proxy
does not call Anthropic's `count_tokens` endpoint on the live path to measure a transformation;
a client may still call `/v1/messages/count_tokens` itself, which is transformed identically.

## Consequences

- Installations that do not opt in behave exactly as before (observe-only, byte-identical
  forwarding).
- Only successful, plain-string, size-eligible `tool_result` content in user messages can be
  rewritten; everything else is forwarded untouched.
- Reversible log compaction requires both a durable directory and an MCP client configured with
  that directory; without the MCP server the reference remains valid on disk and is still
  retrievable by any later MCP server pointed at the same directory, but the agent cannot
  fetch it during the session.
- Durable storage writes happen on the live request path for lossy transformations; latency is
  included in the transformation record's `durationMs`. Durable writes include a temp file,
  `fsync`, atomic rename, and an index rewrite, so lossy optimization adds noticeable latency
  on large log results. The in-flight request is never forwarded until retention has succeeded.
- A rewritten request is re-serialized JSON; whitespace outside the replaced tool-result
  strings is normalized. Requests with no rewrite keep their exact bytes.
- Adding another provider transformer or transformation family requires its own explicit
  eligibility rules and configuration flag; nothing in this milestone generalizes to
  whole-request compression or other providers.

## Alternatives considered

- **Extending the observe-only middleware to receive the body:** rejected; the observer's
  contract is content-free, and mixing rewrite capability into it would let content reach a
  code path designed not to see it.
- **Reusing an in-memory store for live lossy optimization:** rejected; references would break
  as soon as the process exits and MCP retrieval would fail. Lossy transformation is skipped
  instead.
- **Truncating or summarizing large tool results:** rejected; arbitrary lossy compression is out
  of scope, and any loss must be reversible through exact retention.
- **Optimizing array-style `tool_result` content or failed tool results:** rejected for this
  milestone; array content mixes text and multimodal blocks and requires separate preservation
  rules, and error results are often short and diagnostic.
- **Calling Anthropic's `count_tokens` API to measure each transformation:** rejected; it adds
  provider calls and latency and would require credentials on the local path. Bytes are
  reported, and tokens are explicitly out of scope.
- **Injecting a system prompt that instructs the agent to use `retrieve_original`:** rejected;
  the notice lives inside the tool-result content and Skimroom does not modify system
  instructions.
- **Compacting the whole request JSON:** rejected; only whitelisted tool-result strings are
  eligible, so unrelated fields and settings are never rewritten.

## Amendment (0.1.0-alpha.2): edits are spliced into the original bytes

This replaces the re-serialization described above, for every provider.

- Re-serializing the whole request could drop duplicate keys, change how numbers were written, and
  reorder integer-like keys in fields that were never optimized. The transformers now locate each
  replaced string in the original bytes and change only that string (`src/proxy/request-body.ts`).
- The unsafe-number check (`hasInexactNumber`) is gone, because nothing outside the replaced strings
  is rewritten. One large integer no longer disables optimization of the whole request.
- `json-compaction` removes only whitespace outside strings and copies everything else verbatim.
- If an edit cannot be located, or the body is not valid UTF-8, the original request is forwarded.
