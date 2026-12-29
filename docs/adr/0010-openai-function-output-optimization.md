# ADR 0010: Live reversible OpenAI Responses function-call-output optimization

- **Status:** Accepted
- **Date:** 2026-12-21
- **Amended by:** ADR 0014 (lists of text blocks are eligible; more opt-in strategies)

## Context

ADR 0009 added an OpenAI Responses API provider adapter and `skimroom wrap codex`, but kept the
OpenAI path strictly observe-only: requests were forwarded byte-for-byte with no transformation.
ADR 0007 already connected the generic optimization engine, durable storage, and MCP retrieval to
Anthropic Messages requests through a separate, explicitly opt-in transformation pipeline. This
milestone extends that same pipeline to OpenAI Responses API `function_call_output` items, without
adapting Anthropic's request-shape logic and without touching Claude Code's behavior.

Constraints:

- Only `POST /v1/responses` requests whose top-level `input` is an _array_ of typed items are in
  scope. A string `input` is left completely unchanged — there are no typed items to inspect.
- Only items with `type === "function_call_output"` are candidates. A `function_call` item (the
  model's own tool invocation) must never be confused with the output returned by executing it.
- Only a plain string `output` is eligible. An array-valued `output` (image/file/other content
  items), a missing `output`, and any other shape are never modified.
- Only the eligible `output` field is replaced. `call_id`, `id`, `type`, `status`, every other
  known or unknown field, item ordering, and every unrelated top-level request property
  (`previous_response_id`, `conversation`, `instructions`, `tools`, `metadata`, and anything not
  yet defined by the API) must be preserved exactly.
- The existing JSON/log classification, strategies, savings thresholds, and Skimroom Context
  Notice must be reused unchanged; no new compression algorithm and no duplicated eligibility
  logic.
- Default behavior for both Claude Code and Codex must remain unchanged unless the user passes
  `--optimize-tool-results`.
- No translation between Responses API, Chat Completions, and Anthropic Messages; no new
  endpoints; no OpenAI request optimization beyond function-call outputs; no streaming output
  rewriting; no WebSocket proxy.
- Only `function_call_output` items present in the current request body are ever examined;
  provider-managed conversation state referenced by `previous_response_id` or `conversation` is
  never read or altered, because it is not present in the request.

## Decision

### Reusing the ADR 0007 pipeline layers, not duplicating them

The same four-layer separation applies, with one new provider transformer:

1. **Proxy transport (`src/proxy/local-proxy.ts`).** Unchanged responsibilities. `prepareTransformation`
   now selects a transformer by `this.config.provider.id`: the existing Anthropic transformer for
   `"anthropic"`, or the new OpenAI transformer for `"openai"`. Neither is constructed for the
   other provider. A new `createTransformerFor` helper rebuilds the _correct_ provider's
   transformer when a configured store failed initialization mid-request (previously hardcoded to
   the Anthropic transformer), and the transform-failure fail-open path asks the active
   transformer for its own `emptyRecord(durationMs)` instead of hardcoding a `"tool-results"`
   shape — so a thrown error during OpenAI transformation now reports a `"function-outputs"`
   record, not a mislabeled Anthropic one.
2. **Generic transformation pipeline (`src/proxy/transformation.ts`,
   `src/proxy/transformation-types.ts`).** Completely unchanged in behavior; `hasInexactNumber`
   (previously private to the Anthropic transformer) moved here so both provider transformers share
   one number-safety check instead of a duplicated copy.
3. **Provider transformer (`src/providers/openai-transform.ts`, new).** Owns Responses API
   semantics: locate `function_call_output` items in the top-level `input` array, apply the
   eligibility rules above, replace only an eligible item's string `output`, and rebuild the body
   only if something changed. Classification, strategy execution, retention, and notice
   formatting are all delegated to the same `classifyToolResult`/`evaluateToolResult` functions
   the Anthropic transformer calls — nothing is reimplemented.
4. **Shared engine and strategies (`src/engine/engine.ts`, `src/strategies/*`).** Untouched.

### A discriminated `ProxyTransformationRecord`, not a second type system

`ProxyTransformationRecord` (`src/proxy/types.ts`) became a union:
`{ kind: "tool-results"; ... }` (Anthropic, unchanged field names) |
`{ kind: "function-outputs"; examinedFunctionOutputs; ineligibleFunctionOutputs:
IneligibleFunctionOutputCounts; eligibleFunctionOutputs; optimizedFunctionOutputs; outcomes:
FunctionOutputOutcomeRecord[]; ... }` (OpenAI, mirroring the Anthropic shape field-for-field under
different names, since the underlying concepts — examined/eligible/optimized counts, per-item
outcomes, bytes saved — are identical). `IneligibleFunctionOutputCounts` replaces
`IneligibleToolResultCounts`'s `failed`/`nonStringContent` with `arrayOutput`/`missingOutput`/
`nonStringOutput`, reflecting that a Responses API item has no `is_error` flag and can carry an
array-valued output that must always be left alone rather than counted as a structural anomaly.

`ProviderRequestTransformer<Record>` and `TransformationOutcome<Record>`
(`src/proxy/transformation-types.ts`) are now parametrized over the specific record variant.
`Record` only ever appears in output (return) position, so `createAnthropicToolResultTransformer`
returns `ProviderRequestTransformer<ToolResultsRecord>` and
`createOpenAiFunctionOutputTransformer` returns `ProviderRequestTransformer<FunctionOutputsRecord>`
— each module's own code sees its narrowed fields directly without a `kind` discriminant check at
every call site — while both remain assignable to the general
`ProviderRequestTransformer<ProxyTransformationRecord>` the proxy holds. Existing
`ProxyRequestRecord.transformation` consumers (tests reading `proxy.records[0]`) narrow on `.kind`
where they need provider-specific fields; nothing else changed.

### Eligibility (strict allow-list)

An item is a candidate only when all of the following hold:

- The request's top-level `input` is an array (a string `input` short-circuits the whole
  transformer with the body unchanged).
- The item is an object whose `type` is `"function_call_output"`.
- `output` is present and is a non-empty plain string. An array-valued `output`, a missing
  `output`, and any other non-string value are counted as ineligible by category
  (`arrayOutput`/`missingOutput`/`nonStringOutput`) and left untouched.
- Its UTF-8 byte length is at least `minInputBytes` (default 1,024, the same threshold already
  justified for tool-result content in `docs/benchmarks.md`).
- It does not already contain a Skimroom marker or content reference (`containsSkimroomMarker`,
  unchanged, bounded 4 KiB scan windows) — identical idempotency behavior to Anthropic.
- Its bytes contain no binary control characters other than common whitespace, and classify as
  valid JSON (`json-compaction`) or text containing line breaks (`log-compaction`), via the exact
  same `classifyToolResult` function the Anthropic transformer uses.

Only the `output` field of a replaced item changes. The item's `call_id`, `id`, `type`, `status`,
and any unknown fields, the surrounding items and their order, and every top-level request field
(`model`, `previous_response_id`, `conversation`, `instructions`, `tools`, `metadata`, and unknown
future fields) are preserved. When nothing is replaced, the original bytes are returned without
re-serialization. Malformed JSON, a non-object body, a string `input`, or any unexpected
transformer error leaves the original bytes in place (fail-open, mirroring the Anthropic
transformer's `try`/`catch` structure exactly).

As in ADR 0007: when a rewrite does occur, the body is re-serialized with `JSON.stringify`, so
whitespace outside the replaced `output` strings is normalized, and JSON semantics and field order
are otherwise preserved. If the parsed request contains any number that cannot be re-serialized
exactly (an integer beyond `Number.MAX_SAFE_INTEGER`, a non-finite value, or `-0`), the request is
left byte-for-byte unchanged, using the same shared `hasInexactNumber` check the Anthropic
transformer uses.

### Strategy selection, thresholds, notice, and idempotency

Identical to ADR 0007, because they are the literal same functions:

- `json-compaction` (lossless, no retention) for eligible strings that parse as JSON.
- `log-compaction` (reversible, requires durable storage) for text containing line breaks; the
  output embeds a `skimroom://v1/<sha256>` footer naming the retained original, with the same
  `[Skimroom Context Notice]` prepended, pointing to the MCP `retrieve_original` tool.
- The same `minSavingsBytes` (default 128) / `minSavingsRatio` (default 0.05) thresholds, applied
  to the delivered `output` string.
- Storage-unavailable or retention-failed items fall back to the unmodified `output`; JSON
  compaction can still apply to other eligible items in the same request.
- Content already carrying a Skimroom marker or reference is never re-optimized, so re-sent
  conversation history (a prior `function_call_output` forwarded back to the model in a later
  turn) is idempotent exactly as Anthropic tool-result history is.

### Durable storage and MCP interoperability

Unchanged mechanism, same store class, same directory-sharing contract as ADR 0007 and ADR 0009:
the proxy and the Skimroom MCP server must be pointed at the same `DurableContentStore` directory.
`test/openai-proxy-mcp-e2e.test.ts` proves a `function_call_output` optimized by an
OpenAI-configured `LocalProxy` is retrievable by a separately spawned MCP server process via the
embedded reference, across a durable directory shared exactly as the Anthropic MCP end-to-end test
already proves.

### Codex wrapper integration

`skimroom wrap codex --optimize-tool-results [--storage-dir <path>]` now enables this
transformation, reusing the identical CLI option names, parsing, and validation already
implemented for `skimroom wrap claude` (`parseCodexWrapArguments` gained the same
`--optimize-tool-results`/`--tool-result-strategies`/`--tool-result-min-bytes`/
`--tool-result-min-savings-bytes`/`--tool-result-min-savings-ratio` flags; `--override-base-url`
remains rejected for Codex since provider conflicts there use `--override-provider`). The Codex
adapter's `supportsToolResultOptimization` flag — previously `false` — is now `true`, which is the
only change needed in `src/agents/wrap.ts`'s shared `runWrapSession` lifecycle: it already gated
storage requirements, transformation construction, and mode-label reporting on that one boolean
for Claude Code, and applies identically to Codex. No Anthropic-specific transformation is ever
applied to Codex traffic — `createOpenAiFunctionOutputTransformer` is selected purely by
`provider.id === "openai"` inside `local-proxy.ts`, with no agent-specific branching. The default
`skimroom wrap codex` (no flag) remains observe-only, verified by a regression test asserting
byte-identical forwarding.

### Observability

Content-free records are extended only when transformation mode is enabled, following the exact
shape of the Anthropic `"tool-results"` record under the new `"function-outputs"` discriminant:
examined/eligible/optimized function-output counts, ineligible counts by category (`arrayOutput`,
`missingOutput`, `nonStringOutput`, `unsupported`, `belowMinInputBytes`, `alreadyOptimized`),
bounded per-item outcomes (maximum 64) with item index, status, strategy, original/optimized/saved
bytes, skip reason, `originalRetained`, `retrievalReferenceAvailable`, stage duration, forwarded
body size when rewritten, and total delivered bytes saved. Records never contain original or
optimized output, notices, references, headers, credentials, prompts, or request bodies.

### Measurement limitation

No local, verified OpenAI tokenizer is used for Responses API output measurement in this
milestone. The live pipeline measures UTF-8 bytes only; token savings are not estimated or
claimed for this path, matching the same limitation already stated in ADR 0007 for Anthropic.
Byte and token savings remain reported as distinct, separately labeled metrics wherever either
appears.

### Prompt-cache caveat

Replacing an eligible `function_call_output` string changes the request bytes at that position,
which can invalidate a cached prefix extending past it on the first optimized request; subsequent
identical requests (including re-sent history, made idempotent by marker detection) hit the
cache. Skimroom does not claim universal prompt-cache preservation for OpenAI Responses requests,
exactly as it does not for Anthropic.

## Consequences

- Installations that do not opt in behave exactly as before: the OpenAI path remains observe-only
  by default, byte-identical forwarding.
- Only `function_call_output` items with a plain-string, size-eligible `output` inside an
  array-valued `input` can be rewritten; a string `input`, `function_call` items, message items,
  reasoning items, array-valued outputs, and every top-level field are forwarded untouched.
- Reversible log compaction on Codex traffic requires the same durable-directory and MCP-client
  pairing already required for Claude Code; `skimroom wrap codex --optimize-tool-results` without
  `--storage-dir`/`SKIMROOM_STORAGE_DIR` (and with log-compaction among the allowed strategies)
  is refused before Codex launches, matching the existing Claude Code refusal exactly.
- Adding a third provider's function/tool-output optimization would follow the same pattern:
  implement eligibility and item traversal in a new `src/providers/<provider>-transform.ts`,
  extend the `ProxyTransformationRecord` union with one more `kind`, and select it in
  `local-proxy.ts` by `provider.id`. The generic engine, strategies, and CLI options would not
  change again.

## Alternatives considered

- **Duplicating the Anthropic transformer's traversal logic into the Responses API shape by
  copy-paste:** rejected per the explicit assignment constraint; the generic classification,
  strategy execution, and notice formatting are shared instead, and only the item-traversal and
  eligibility code (which genuinely differs between `tool_result` blocks nested in message content
  arrays and top-level `function_call_output` items) is provider-specific.
- **A single non-discriminated `ProxyTransformationRecord` shape reused for both providers (for
  example generic `examined`/`eligible`/`optimized` field names covering both tool results and
  function outputs):** rejected; `is_error`/array-content-block distinctions on the Anthropic side
  have no Responses API equivalent, and forcing one shape would either lose information or invent
  meaningless fields for one provider. A discriminated union keeps each provider's own vocabulary
  while still sharing the pipeline.
- **Treating the Codex wrapper's optimization flag as a new, Codex-specific CLI option:** rejected;
  reusing the exact `--optimize-tool-results` family already documented and tested for Claude Code
  keeps one consistent user-facing surface, and the help text explains which transformation family
  applies to which agent.
- **Enabling WebSocket transport or Chat-Completions translation as part of this milestone:**
  out of scope per the explicit constraints in both ADR 0009 and this assignment; neither is
  implemented or evaluated here.

## Amendment (0.1.0-alpha.2)

The re-serialization and `hasInexactNumber` check described above no longer exist. See the amendment
to ADR 0007.
