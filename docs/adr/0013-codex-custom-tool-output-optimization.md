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

### Part C: how real Codex declares and routes `exec`

Verified against the installed `codex-cli 0.172.0` on Windows 11, by capturing its
requests through the real wrapper and reading the matching source tag
(`rust-v0.172.0`).

**Correction.** This ADR originally reported that Codex rejects an externally
scripted `custom_tool_call` for `exec`, and guessed that routing depended on the
`additional_tools` declaration ID. Both were wrong. The original test selected
`--model gpt-5`, which is not in this release's model catalog. Codex fell back to
default metadata, did not enable Code Mode, and never declared `exec`; its
`"unsupported custom tool call: exec"` reply was correct.

**Code Mode depends on the model.** A bundled catalog entry can set
`tool_mode: code_mode_only` (`codex debug models --bundled` lists them;
`gpt-5.6-luna` is one, `gpt-5.5` is not). The two request shapes observed:

| Model          | Top-level `tools`     | `additional_tools` item | `exec` declared |
| -------------- | --------------------- | ----------------------- | --------------- |
| `gpt-5`        | functions, namespaces | absent                  | no              |
| `gpt-5.6-luna` | absent                | first `input` item      | yes             |

For `gpt-5.6-luna` the declaration is:

```text
{ type: "additional_tools", id: "at_<uuid>", role: "developer", tools: [
  { type: "namespace", name: "functions", tools: [
    { type: "custom", name: "exec", format: { type: "grammar", syntax: "lark", ... } },
    { type: "function", name: "wait", ... },
    { type: "function", name: "request_user_input", ... } ] } ] }
```

**Routing rule.** `core/src/tools/router.rs` builds the lookup key from the call's
`namespace` and `name` only, and a missing or empty namespace becomes `functions`
(`protocol/src/tool_name.rs`). Observed results agree:

| `namespace` | `name`            | Result                         |
| ----------- | ----------------- | ------------------------------ |
| absent      | `exec`            | runs                           |
| `functions` | `exec`            | runs                           |
| `other`     | `exec`            | `unsupported custom tool call` |
| absent      | `functions__exec` | `unsupported custom tool call` |

The `additional_tools` item ID takes no part in routing, and no session-specific
identifier is needed. `call_id` is echoed on the output.

**Input.** `input` is raw JavaScript, optionally preceded by one `// @exec:` pragma
line. MCP tools are `await tools.mcp__<server>__<tool>(args)`; `text(value)` emits
an output block. The result is a `custom_tool_call_output` whose first
`input_text` block is a short status header (`Script completed`, wall time) and
whose later blocks hold what the script emitted. The header is below the size
threshold, so only the result block is optimized.

**MCP approval.** Under `codex exec` the approval policy is `never`, so a tool that
needs approval fails. Codex requires none for a tool annotated
`readOnlyHint: true`; the test's tool really is read-only and says so. No approval
or sandbox override is used.

### Part C2: the verified cycle

`test/codex-real-cli.test.ts`
(`SKIMROOM_RUN_CODEX_CUSTOM_TOOL_OUTPUT_INTEGRATION=1`) runs the whole path with
the real CLI: Codex declares `exec`, the mock calls the declared tool, Code Mode
runs the JavaScript, the MCP tool executes once, Codex submits the output,
Skimroom optimizes it, a separately spawned MCP process restores the original
bytes, and Codex finishes the turn. A recording relay between Codex and Skimroom
captures what Codex sent, so the test can show that one block changed and nothing
else did. In that run a 5,599-byte log was delivered as 522 bytes.

Failures name the stage that broke, and nothing is skipped once the test is
enabled. Codex 0.172.0 also attempts connections to `github.com`,
`api.github.com`, `chatgpt.com`, and `ab.chatgpt.com`; the test points Codex at a
loopback proxy that refuses and records them. This relies on Codex honoring the
standard proxy variables; it is not an OS-level firewall. The relay buffers
responses and the comparison covers request bodies, so response streaming and
headers are left to the proxy's own tests.

No production code changed: the existing transformer handled the real request
correctly.

### Part D: regression

The full existing suite (Anthropic, Gemini, OpenAI `function_call_output`,
Codex wrapper, dashboard, MCP retrieval) was re-run unchanged and passes,
confirming this addition does not affect any other provider or the existing
`function_call_output` path.

## Consequences

- Real Codex Code-Mode's `custom_tool_call_output` shape is now optimized by
  the same reversible pipeline as every other provider's tool-output
  content, closing the gap ADR 0011 identified.
- The cycle is verified for one CLI version (0.172.0), one model entry
  (`gpt-5.6-luna`), and one platform (Windows 11). Other Codex versions may use a
  different wire shape or model catalog.
- The mock scripts the model's turn, so this shows that Codex accepts and runs
  such a call, not that a live model would produce it.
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
- **Approving the test tool through configuration**
  (`default_tools_approval_mode`): unnecessary, because an accurate read-only
  annotation already avoids the prompt.

## Amendment (0.1.0-alpha.2): what the retrieval step proved

The test restored the original through its own MCP client. It did not show that Codex passes the
original to its model, and in 0.1.0-alpha.1 it did not. See the amendment to ADR 0006.
