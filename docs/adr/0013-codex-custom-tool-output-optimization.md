# ADR 0013: Codex Code-Mode `custom_tool_call_output` optimization

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

ADR 0011 identified that real Codex 0.172.0's default tool-execution path --
Code Mode -- submits real shell and MCP tool results as
`custom_tool_call_output` items, not the `function_call_output` shape ADR
0010's optimizer targets. That gap was recorded as the clearest concrete next
step and deliberately left open rather than rushed. This milestone closes it.

## Decision

### Part A: eligibility and shape

`custom_tool_call_output.output` is always an array of typed blocks, never a
plain string. Only well-formed `{ type: "input_text", text: string }` blocks
are eligible. If the array contains _any_ other block (a malformed
`input_text`, a multimodal/image block, or an unknown future block type), the
**entire item** is left unchanged -- conservative, no partial-semantics
guessing about what a mixed array means. Eligible blocks are then optimized
**independently**: block count, order, and every other block's content are
always preserved exactly; blocks are never concatenated or reordered.

This matches the same conservative pattern ADR 0010 used for
`function_call_output`'s array-valued `output` (always skipped rather than
guessed at), just one level deeper.

### Part B: implementation

Extended `src/providers/openai-transform.ts` in place -- no new provider, no
new transformer module, no new compression algorithm. The existing
`function_call_output` loop now also recognizes `custom_tool_call_output`
items in the same single pass over the request's `input` array, reusing
`classifyToolResult`/`evaluateToolResult`/`containsSkimroomMarker` block-by-
block exactly as every other transformer in this codebase does.

`ProxyTransformationRecord`'s `"function-outputs"` variant gained four new
**optional** fields (`examinedCustomToolOutputs`, `ineligibleCustomToolOutputs`,
`eligibleCustomToolOutputs`, `optimizedCustomToolOutputs`) and its `outcomes`
array is now typed as a union of `FunctionOutputOutcomeRecord` (one per
`function_call_output` item) and the new `CustomToolOutputOutcomeRecord` (one
per eligible block, carrying both `itemIndex` and `blockIndex`), discriminated
structurally by the presence of `blockIndex`. This is additive only: every
existing `function_call_output` test and consumer is unaffected, since the
new fields are omitted entirely when no `custom_tool_call_output` items are
present in a request (verified: existing OpenAI transformer tests pass
unchanged).

The dashboard's event summarizer (`src/dashboard/events.ts`) now sums
`optimizedFunctionOutputs + optimizedCustomToolOutputs` when classifying an
event as "optimized," so Code-Mode optimizations are counted correctly
without a new dashboard record kind.

### Part C: real Codex Code-Mode verification, and an honest, reported limitation

A real, installed Codex CLI (0.172.0, the same version ADR 0011 investigated)
was used for this milestone -- a genuine real-CLI attempt, not a
protocol-fixture-only test. `test/codex-real-cli.test.ts` gained a new opt-in
test (`SKIMROOM_RUN_CODEX_CUSTOM_TOOL_OUTPUT_INTEGRATION=1`) that scripts a
`custom_tool_call` turn naming the `exec` tool, with JavaScript input calling
a deterministic test MCP tool through Code Mode's documented
`tools.mcp__<server>__<tool>(...)` interface, then inspects whatever real
Codex actually submits on the next real request through the real local
proxy.

**Confirmed finding:** real Codex 0.172.0's own router replied to this
externally-scripted `custom_tool_call` with a plain-string output --
`"unsupported custom tool call: exec"` -- rather than executing Code Mode.
This is the same "unsupported" response shape its router already uses for an
unrecognized `function_call` name (ADR 0011, Part B). It means a model-issued
`custom_tool_call` naming `exec` cannot simply be synthesized by name; real
Codex's internal mechanism for invoking its own Code-Mode exec tool is tied
to something more specific than the `{ type, name, call_id, input }` shape
documented for OpenAI's general-purpose custom/freeform tool contract --
most plausibly the exact `additional_tools` tool declaration/id Codex itself
sent on the session's first request (ADR 0011, Part A), which this milestone
did not attempt to reverse-engineer further.

Per this project's explicit rule against fabricating real-CLI success, and
per this milestone's explicit "do not rediscover the Codex protocol from
scratch" instruction, this is reported as an honest, confirmed limitation
rather than worked around: the test detects this exact "unsupported custom
tool call" response and reports it as an explicit skip reason distinct from
a Skimroom defect, instead of asserting a fabricated pass. The optimizer
itself was validated directly against hand-built but protocol-accurate
`custom_tool_call_output` request bodies in the unit/integration test suite
(`test/openai-transform.test.ts`), which does not depend on this open
question.

### Part D: regression

The full existing suite (Anthropic, Gemini, OpenAI `function_call_output`,
Codex wrapper, dashboard, MCP retrieval) was re-run unchanged and passes,
confirming this addition does not affect any other provider or the existing
`function_call_output` path.

## Consequences

- Real Codex Code-Mode's `custom_tool_call_output` shape is now optimized by
  the same reversible pipeline as every other provider's tool-output
  content, closing the gap ADR 0011 identified.
- The real mechanism for a model to request Codex's own `exec` tool by name
  remains unverified and is recorded here as the clearest next step for
  anyone pursuing a fully real-CLI-driven Code-Mode execution test, rather
  than silently dropped or claimed solved.
- No claim is made about token savings; only exact UTF-8 byte measurements.

## Alternatives considered

- **Treating the whole `output` array as a single joined string and
  optimizing it as one unit:** rejected; would require inventing a
  join/split convention between blocks that the Responses API itself does
  not define, and would silently corrupt multi-block arrays whose blocks are
  semantically independent.
- **Optimizing individual blocks within an item that also contains an
  unsupported/multimodal block:** rejected; partial optimization of a mixed
  array risks guessing at semantics the API does not document, so the whole
  item is conservatively left untouched instead.
- **Attempting to reverse-engineer the exact real `custom_tool_call`
  invocation mechanism for `exec` through further live experimentation:**
  rejected for this milestone; explicitly out of scope per the instruction
  not to repeat the kind of open-ended protocol rediscovery already
  performed in ADR 0011, and not required to deliver or validate the
  optimizer itself.
