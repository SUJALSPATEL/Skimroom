# ADR 0011: Codex full tool-loop verification and proxy hardening

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

ADR 0010 shipped OpenAI Responses `function_call_output` optimization and wired it into
`skimroom wrap codex --optimize-tool-results`, but no test had driven the real, installed Codex
CLI through a complete tool-execution cycle (model issues a tool call, Codex executes it, Codex
submits the resulting output, Skimroom optimizes it, the original is retrievable via MCP). This
milestone investigates the actual real-CLI tool-call lifecycle and closes that verification gap,
without expanding scope into new optimization categories, Gemini, or WebSocket proxying.

**Tested Codex CLI version:** `codex-cli 0.172.0` (same reference version as ADR 0009), on
Windows 11, Node 22/24.

## Decision

### Part A: real tool-call architecture, investigated by direct request capture

Scripted a local mock Responses endpoint and captured actual request/response bodies from the
real CLI (not assumed from documentation). Findings:

1. **Real Codex 0.172.0 does not declare a `tools` array on the Responses API request at all.**
   Tool metadata is instead embedded as a `type: "additional_tools"` input item (role
   `developer`) describing a namespaced tool tree. (Later finding, ADR 0013: this holds for
   models whose catalog entry enables Code Mode; others get a normal top-level `tools` array.)
2. **The model's default, primary execution path is a single custom freeform tool named `exec`**
   (`type: "custom"`, OpenAI's "Code Mode"): the model submits raw JavaScript, which Codex runs in
   a real, sandboxed V8 isolate. Nested capabilities -- including `exec_command` (actual shell
   execution) and every configured MCP server's tools (`mcp__<server>__<tool>`) -- are exposed
   only as `tools.xxx(...)` calls _inside_ that JavaScript, discoverable via a global `ALL_TOOLS`
   array, confirmed by introspecting it from inside a real `exec` call.
3. **Consequently, real shell command output and real MCP tool results are submitted back as
   `custom_tool_call_output` items, not `function_call_output`.** Per the Responses API's own
   custom-tool contract, `custom_tool_call_output.output` is an array of `{type: "input_text",
text}` blocks, not a plain string -- confirmed by capturing a real `exec_command` output and a
   real MCP tool result through this path.
4. **`function_call`/`function_call_output` -- the shape ADR 0010's OpenAI transformer targets --
   is still genuinely produced by real Codex**, but only for a function call the model's own tool
   router resolves directly without entering Code Mode (verified: a `function_call` naming a tool
   Codex does not recognize produces a real `function_call_output` on the next real request,
   carrying Codex's own "unsupported call" text).

**Consequence for this milestone and the next:** M10's `function_call_output` optimization is
real and reachable, but it is not the shape real Codex 0.172.0 uses for its default shell/MCP
execution path under Code Mode. Extending optimization to `custom_tool_call_output` is a new,
larger-scoped eligibility problem (different output shape, different idempotency-marker
placement across multiple `input_text` blocks) and is explicitly **out of scope** for this
milestone (see Non-goals); it is recorded here as the clearest concrete next step.

### Part B: full real-CLI tool-cycle test, and an honest, reported limitation

Two things were attempted and their outcomes are reported separately, as required:

- **Real OS command execution via `exec_command` could not be driven in this environment.**
  Investigated directly: Codex's Windows sandbox uses an "elevated" backend requiring
  machine-wide, per-`CODEX_HOME` administrator provisioning (confirmed present in the real user's
  `$CODEX_HOME` as `.sandbox`, `.sandbox-bin`, `.sandbox-secrets`, `cap_sid`, and
  `.codex-provisioning-*.guard`; `codex doctor` reports `sandbox backend: elevated`). A disposable,
  isolated `CODEX_HOME` -- required so the test never touches real credentials or project state --
  has none of this provisioning. Direct confirmation: `codex sandbox echo hello` against an
  isolated `CODEX_HOME` fails before reaching the command at all. No `--dangerously-bypass-*` or
  `danger-full-access` flag was used to work around this, per the explicit constraint against
  weakening the sandbox boundary. The real MCP tool-call path (below) does not depend on this
  provisioning and was verified instead.
- **A genuine, real-CLI, wire-level `function_call`/`function_call_output` cycle was verified**
  (`test/codex-real-cli.test.ts`, new test): real Codex 0.172.0 issues a real `function_call`,
  and Codex's own router -- not this test -- produces the `function_call_output` submitted on the
  real next request, through the real local proxy, with `--optimize-tool-results` and durable
  storage both enabled and not breaking the session. A real MCP client, spawned as a separate
  process afterward, connects against the same configured durable directory.
- **Real MCP tool execution through Code Mode was separately confirmed working** (investigation
  only, not committed as a new test, since it exercises `custom_tool_call_output` which this
  milestone does not optimize): a real `exec` call invoking
  `tools.mcp__skimroom__storage_statistics({})` produced a genuine `mcp_tool_call`
  JSONL event and a real result from Skimroom's actual MCP server process.

This satisfies the assignment's explicit fallback: the full literal cycle (real OS command →
`function_call_output` → optimization) could not be made deterministic with this Codex version in
this environment for the reasons above; the real, deterministic, wire-level `function_call_output`
cycle that the optimizer actually targets was preserved and is clearly distinguished from the
unavailable OS-command path.

### Part C: observe-only / opt-in regression coverage

Reused existing coverage rather than duplicating it: `test/codex-wrapper.test.ts` (ADR 0010)
already proves default observe-only forwarding, `--optimize-tool-results` enabling the OpenAI
transformer end-to-end, and Claude/Anthropic behavior being unaffected;
`test/openai-transform.test.ts` already proves log-compaction-without-storage skip, idempotency, and ineligible-item pass-through
at the transformer level. No new tests duplicate this; the new real-CLI test in Part B adds the
one genuinely missing layer (the same guarantees, driven by the real CLI).

### Part D: authentication forwarding

- **D1 (API-key path):** already covered by the existing real-CLI test, which asserts the exact
  expected `Authorization: Bearer <key>` header reaches the mock unaltered and never appears in
  captured stdout/stderr.
- **D2 (ChatGPT-subscription path):** new opt-in probe,
  `test/codex-subscription-auth-probe.test.ts`
  (`SKIMROOM_RUN_CODEX_SUBSCRIPTION_AUTH_PROBE=1`, skipped otherwise). Checks `codex login status`
  first (never reads `auth.json`); skips with an explicit reason if not ChatGPT-authenticated.
  Manually run and verified passing on a real ChatGPT-authenticated installation: the real wrapper
  runs the real CLI against the user's real stored session, pointed at a loopback-only mock, and
  the probe confirms an authentication header reaches the mock and the proxy forwards it
  unaltered -- asserted by presence/length only, the raw value is never printed, logged, or
  persisted, and no request ever leaves loopback. This verifies steps 1-3 of the chain Codex
  accepts the mode, Codex sends a credential, Skimroom forwards it; it explicitly does not and
  cannot verify that OpenAI's live API would accept that credential.

### Part E: proxy/MCP safety review findings

Reviewing the actual subprocess lifecycle surfaced one genuine defect, fixed in this milestone:

- **Orphaned grandchild process on forced termination (Windows).** `buildAgentSpawnCommand` wraps
  a `.cmd`/`.bat` agent shim (for example npm-installed `codex.cmd`) in an intermediate
  `cmd.exe` process. Confirmed by direct process inspection: `child.kill("SIGKILL")` on that
  spawned handle terminates only the `cmd.exe` wrapper; the real `codex.exe` it launched keeps
  running, still holding its working directory and `CODEX_HOME` locks. Fixed in
  `src/agents/wrap.ts` with `forceKillProcessTree()`: on `win32` the existing `signalGraceMs`
  force-kill path now runs `taskkill /pid <pid> /T /F` to terminate the whole process tree; other
  platforms are unaffected (no such intermediate shell exists for their spawns). No behavior
  change for the common case where the agent exits on its own before the grace timer fires.
- Everything else reviewed (Authorization header handling, diagnostics/body logging, temporary
  config generation and cleanup, proxy shutdown on exit/failure, durable storage directory
  sharing, cross-process retrieval integrity, concurrent-session isolation) matched existing,
  already-tested guarantees from ADR 0008/0009/0010; no further defects were found.

### Part F: WebSocket compatibility

Every real-CLI request across all tests in this milestone (default observe-only, optimization
enabled, the subscription probe) was forwarded correctly over the existing HTTP/SSE proxy path;
`supports_websockets = false` in the session-scoped `skimroom` provider never caused a failure.
Separately, `codex doctor` shows Codex's _own_ `chatgpt.com` backend connectivity check uses a
WebSocket handshake -- but that is Codex's unrelated built-in ChatGPT-account connectivity probe,
not traffic through the `skimroom` custom provider. **Conclusion: WebSocket transport is not
required for the Codex workflows exercised by this integration; HTTP/SSE remains sufficient.**
WebSocket proxying remains a separate, not-yet-needed engineering decision, as ADR 0009 already
concluded.

## Consequences

- The `function_call_output` optimization path (ADR 0010) is now verified against a genuine
  real-CLI wire cycle, not only mock-wrapper and direct-transformer tests.
- The dominant real-world Codex tool-execution shape (`custom_tool_call_output`, Code Mode) is
  explicitly documented as **not** covered by the current optimizer -- an honest scope boundary,
  not a defect, and the clearest concrete next milestone.
- Windows sessions spawned through a `.cmd`/`.bat` shim no longer leave an orphaned agent process
  behind when a session is force-terminated after its grace period.
- ChatGPT-subscription authentication forwarding is verified locally (opt-in, manual-triggered);
  live OpenAI API acceptance remains explicitly unverified and unclaimed.

## Alternatives considered

- **Using `--dangerously-bypass-approvals-and-sandbox` or `danger-full-access` to force real shell
  execution in the isolated test `CODEX_HOME`:** rejected; explicitly forbidden by the assignment,
  and would validate a security posture no real user session actually runs under.
- **Extending the optimizer to `custom_tool_call_output` as part of this milestone:** rejected;
  explicitly a new optimization category, out of scope, and the output shape (array of
  `input_text` blocks vs. a plain string) needs its own eligibility design, not a quick patch.
- **Claiming the literal shell-command cycle succeeded using a fabricated request:** rejected per
  the assignment's explicit instruction not to fake a successful result; the real, deterministic
  coverage that was achievable is preserved and clearly labeled instead.
