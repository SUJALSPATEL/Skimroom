# Skimroom Roadmap

This roadmap is a living document. It records what is **done**, what is **implemented** in the
current codebase, what is **actively in development**, what is **recommended next**, and what is
**upcoming** or **deferred**. A capability is marked complete only when code and tests exist; it
is never marked complete based on intent.

Status values:

- **DONE** — merged to `main` and validated.
- **IMPLEMENTED** — present in the codebase on the current branch, with tests.
- **IN PROGRESS** — actively being built.
- **NEXT** — recommended next step, not started.
- **UPCOMING** — planned, not started.
- **DEFERRED** — deliberately not on the near-term path.

---

## DONE

- **Core runtime foundation.** TypeScript/Node.js runtime decision (ADR 0001), typed
  optimization contracts, extensible engine, deterministic JSON compaction, byte statistics,
  optional token-estimation interface, minimal CLI, CI on Node 22/24.
- **Reversible optimization and durable storage (merged).** Async engine, content-addressed
  `ContentStore` contract with in-memory and durable filesystem stores (ADR 0002, ADR 0003),
  hardened reversible `log-compaction` `1.2.0`, `retrieveOriginal`/`hasOriginal`,
  `createSkimroom` SDK, and typed retention/retrieval errors.
- **Token intelligence (merged).** Token-measurement contracts, optional OpenAI-compatible
  token estimator behind `skimroom/tokenizers/openai` (ADR 0004), token-aware optimization
  benchmark harness, tokenizer and durable-storage scalability benchmarks and findings.
- **Local proxy foundation (merged).** Provider adapter contract and Anthropic adapter,
  loopback-only HTTP proxy transport, request/response security, transparent streaming,
  observe-only optimization boundary, content-free observability, and `skimroom proxy
start`/`status` CLI (ADR 0005).
- **MCP integration (merged).** Native read-only MCP server over STDIO (`retrieve_original`,
  `inspect_reference`, `storage_statistics`) sharing the durable store, the `skimroom/mcp`
  export, `skimroom mcp serve`, and agent configuration documentation (ADR 0006).
- **Live reversible Anthropic tool-result optimization (merged, opt-in).** Separate
  transformation pipeline behind the proxy (observed content-free boundary unchanged; ADR 0007).
  Eligible plain-string `tool_result` blocks in Anthropic `user` messages (`/v1/messages` and
  `/v1/messages/count_tokens`) can be compacted with the existing `json-compaction` (lossless,
  no retention) or `log-compaction` (reversible via the shared durable store) before
  forwarding. Observe-only remains the default; opt-in via
  `--optimize-tool-results`/`transformation: { mode: "enabled", toolResults: { enabled: true, ... } }`.
  Reversible output carries a concise `[Skimroom Context Notice]` with the exact
  `skimroom://v1/<sha256>` reference and MCP `retrieve_original` guidance. Content
  preservation, idempotency, byte-identical forwarding when unchanged, storage-failure skip,
  content-free observability, CLI validation, end-to-end retrieval after proxy restart, and a
  threshold benchmark (30 tool-result fixtures, bytes only) are covered by tests and docs.
- **Claude Code integration and runtime orchestration (merged, ADR 0008).**
  - `skimroom wrap claude [Skimroom options] [-- <claude arguments>]` runs one interactive
    Claude Code session behind a programmatically managed in-process Skimroom proxy: Claude Code
    discovery (native executables and npm `.cmd` shims, safe Windows quoting), auth
    compatibility classification from the environment and `claude auth status --json` (only
    documented fields parsed, never printing the response), conflicting provider/endpoint
    detection (environment, cloud-provider variables, managed settings, user/project settings),
    explicit `--override-base-url` for safe custom-endpoint overrides and hard refusal for
    cloud-provider or managed-policy conflicts, session-scoped temporary `--settings` (routing
    only, no credentials, removed after exit) and optional `--mcp-config` registering the
    Skimroom MCP server over STDIO with the same absolute durable directory as the proxy,
    ephemeral loopback ports by default, child STDIO inheritance (Ctrl+C reaches Claude Code),
    exit-code and signal-status propagation, cleanup on every failure path, and verbatim
    forwarding of arguments after `--` (composing user `--settings`/`--mcp-config` when safe).
  - Reuses the existing live tool-result optimization (ADR 0007) untouched; default observe-only.
    Reversible `log-compaction` inside a wrapped session requires durable storage and fails
    before launch when it cannot be initialized; lossless `json-compaction` can run without
    storage.
  - `skimroom doctor`: read-only checks with `PASS`/`WARNING`/`FAIL`/`NOT CONFIGURED` for the
    Skimroom installation, Node runtime, Claude Code discovery/invocation, authentication
    compatibility and provider conflicts, proxy readiness, durable storage, and MCP integration.
    Never prints credential values, never creates directories, never edits settings.
  - Tests cover argument parsing, config composition, lifecycle, cleanup, concurrent-session
    isolation, MCP STDIO registration with a shared store, Windows `.cmd` shims, failure paths,
    and doctor checks; validated on Node 22 and Node 24.
- **Codex integration and OpenAI Responses support (merged, ADR 0009).**
  - OpenAI Responses API provider adapter (`src/providers/openai.ts`) for `POST /v1/responses`
    only: byte-for-byte body forwarding (no Responses <-> Chat Completions or Anthropic
    translation, no invented endpoints), `Authorization: Bearer` and `api-key` header passthrough
    without logging or storage, accurate provider error forwarding, no automatic retries,
    content-free observability, and transparent SSE streaming.
  - Shared agent adapter abstraction (`src/agents/adapter.ts` + `wrap.ts`) with one lifecycle
    (preflight, storage, proxy, MCP resolution, child spawn/stdio, signals, cleanup, exit status)
    across agents; `claude-adapter.ts` and `codex-adapter.ts` isolate agent-specific discovery,
    auth, conflict detection, and session configuration.
  - `skimroom wrap codex`: session-scoped custom provider `skimroom` via `-c`/`--config`
    (`wire_api = "responses"`, `supports_websockets = false`, `requires_openai_auth = true` or
    `env_key = OPENAI_API_KEY|CODEX_API_KEY`), with no Codex configuration file, `CODEX_HOME`,
    auth file, existing MCP server, or shell profile modified; auth planning from `codex login
status` classification (raw output discarded, `auth.json` never read); read-only TOML/config
    conflict inspection (`codex-config.ts`) requiring `--override-provider` for custom-provider
    conflicts; session-scoped MCP registration via `-c mcp_servers.skimroom={ command, args }`;
    Codex CLI `0.20.0` minimum version check; pinned real Codex CLI (`0.172.0`) integration test
    against a mock Responses endpoint.
  - Doctor Codex diagnostics, a six-combination cross-platform CI matrix (Ubuntu/Windows/macOS x
    Node 22/24), real-platform wrapper integration tests, and a durable-storage fsync-bound
    concurrency test timeout fix.
- **OpenAI Responses function-call-output optimization (merged, ADR 0010).** Extends the live,
  reversible transformation pipeline from ADR 0007 to OpenAI Responses API requests, reusing the
  exact same engine, strategies, thresholds, durable store, and MCP retrieval — no new
  compression algorithm, no duplicated classification logic.
  - `src/providers/openai-transform.ts` (new): locates `function_call_output` items in a
    top-level array `input`, replaces only an eligible item's plain-string `output`, and never
    touches `function_call` items, message/reasoning items, array-valued output, or any
    unrelated field (`call_id`, `id`, `status`, `previous_response_id`, `conversation`, `tools`,
    `metadata`). A string `input` short-circuits the transformer with the body unchanged.
  - `ProxyTransformationRecord` generalized into a discriminated union
    (`kind: "tool-results"` | `kind: "function-outputs"`); `ProviderRequestTransformer<Record>`
    and `TransformationOutcome<Record>` parametrized so each transformer's own module sees its
    narrowed fields without a `kind` check, while `local-proxy.ts` selects the transformer purely
    by `provider.id`. `hasInexactNumber` moved into the shared `transformation.ts` module so both
    transformers use one number-safety check instead of a duplicate.
  - `skimroom wrap codex --optimize-tool-results [--tool-result-strategies ...]
[--storage-dir <path>]` now enables it, reusing the exact CLI option parsing already
    implemented for `skimroom wrap claude`; the Codex adapter's
    `supportsToolResultOptimization` flag flipped from `false` to `true`, the only change needed
    in the shared `runWrapSession` lifecycle. `--override-base-url` remains Claude-specific and
    rejected for Codex. Default `skimroom wrap codex` (no flag) stays observe-only.
  - `openAiAdapter`, `createOpenAiAdapter`, `createOpenAiFunctionOutputTransformer`, and the
    `OPENAI_*` constants are now exported from the package root alongside the existing Anthropic
    exports.
  - Tests: `test/openai-transform.test.ts` (eligibility, integrity, idempotency, deterministic
    references, mirroring the Anthropic transformer test suite), `test/codex-wrapper.test.ts`
    (end-to-end: an eligible `function_call_output` is optimized through the full wrap-proxy
    pipeline when `--optimize-tool-results` is passed, and stays byte-identical when it is not),
    `test/openai-proxy-mcp-e2e.test.ts` (OpenAI-configured `LocalProxy` → durable store → a
    separately spawned MCP server process retrieves the exact original, plus a regression
    confirming the OpenAI transformer selection does not affect an unrelated Anthropic-configured
    proxy instance).
  - Documentation: ADR 0010, README "Live function-output optimization (OpenAI Responses API)"
    and "Optimizing function-call outputs in a wrapped Codex session" sections, updated
    ARCHITECTURE and ROADMAP.

---

## DONE (continued)

- **Codex full tool-loop verification and proxy hardening (merged, ADR 0011).**
  - Investigated the actual real Codex 0.172.0 Responses API request shape by direct capture:
    discovered Codex declares no top-level `tools` array; tool metadata is embedded via an
    `additional_tools` input item, and the model's default execution path is a single custom
    freeform `exec` tool ("Code Mode") that runs real JavaScript in a real sandboxed V8 isolate.
    Real shell execution (`exec_command`) and real MCP tool calls are both invoked as nested
    `tools.xxx(...)` calls inside that sandbox, and their results return as
    `custom_tool_call_output` items (an array of `input_text` blocks), not `function_call_output`.
    `function_call`/`function_call_output` -- what the OpenAI transformer targets -- is still
    genuinely produced by real Codex for calls its own router resolves outside Code Mode,
    confirmed by capturing a real two-turn exchange.
  - `test/codex-real-cli.test.ts`: new opt-in real-CLI test driving a genuine
    `function_call`/`function_call_output` cycle with `--optimize-tool-results` and durable
    storage enabled, followed by a separately spawned MCP client connecting against the same
    directory -- real Codex originates every request; nothing is hand-constructed.
  - `test/codex-subscription-auth-probe.test.ts`: new opt-in probe
    (`SKIMROOM_RUN_CODEX_SUBSCRIPTION_AUTH_PROBE=1`) verifying, against a real
    ChatGPT-authenticated Codex installation and a loopback-only mock, that an authentication
    header reaches the mock and is forwarded unaltered, without ever printing, logging, or
    persisting its value, and without contacting the live OpenAI API.
  - `src/agents/wrap.ts` fix: a genuine orphaned-process defect was found and fixed --
    `child.kill("SIGKILL")` on a Windows `.cmd`-shim-spawned agent (for example `codex.cmd`) only
    terminated the intermediate `cmd.exe` wrapper, leaving the real agent executable running.
    `forceKillProcessTree()` now uses `taskkill /T /F` on Windows in the existing `signalGraceMs`
    force-kill path.
  - Investigated real OS command execution (`exec_command`) in an isolated test `CODEX_HOME`:
    confirmed blocked by Windows's "elevated" sandbox backend, which requires machine-wide,
    per-`CODEX_HOME` administrator provisioning not present for a disposable test home. No
    bypass/danger flag was used to route around this; it is reported as an environment
    limitation, not fixed or faked.
  - WebSocket conclusion: every real-CLI request in this milestone (observe-only, optimized, and
    the auth probe) was forwarded correctly over the existing HTTP/SSE proxy; WebSocket transport
    is confirmed not required for the tested Codex workflows.
  - Documentation: ADR 0011.

---

## DONE (continued, 2)

- **Gemini CLI + Gemini API integration (merged).** Scope: the Gemini API-key authentication path only
  (`GEMINI_API_KEY`); Vertex AI, Google sign-in (OAuth), and Gemini Code Assist are out of scope
  and are not detected or handled.
  - Native Gemini provider adapter (`src/providers/gemini.ts`) for
    `POST /{version}/models/{model}:generateContent` and `:streamGenerateContent`: version and
    model are parsed from the request path (never hardcoded), `x-goog-api-key`/`?key=` auth is
    forwarded unaltered, and SSE (`alt=sse`) responses are forwarded transparently by the
    existing transport with no provider-specific buffering code.
  - Gemini-native function-response optimization (`src/providers/gemini-transform.ts`) targeting
    `contents[].parts[].functionResponse.response.output` (plain string only), reusing the exact
    classification/strategy pipeline and durable-store retention from ADR 0007/0010 with no new
    compression algorithm. `functionCall` parts, `thought`/`thoughtSignature` fields, multimodal
    parts (`inlineData`/`fileData`), `systemInstruction`, `tools`, `toolConfig`,
    `generationConfig`, and structured/non-string `response.output` values are never touched.
    `ProxyTransformationRecord` extended with a third `kind: "function-responses"` variant
    alongside the existing Anthropic and OpenAI shapes.
  - `skimroom wrap gemini [options] [-- <gemini arguments>]` reuses the shared `runWrapSession`
    lifecycle: `GOOGLE_GEMINI_BASE_URL` points the child process at the session proxy,
    `GEMINI_API_KEY` is inherited unchanged and never read/logged/copied, and MCP registration
    plus telemetry/auto-update settings are written only to a disposable, session-scoped home
    directory (`HOME`/`USERPROFILE` override for the child only) so the real
    `~/.gemini/settings.json` and any project `.gemini/settings.json` are never read or modified.
    The Skimroom MCP server is registered under the alias `skimroom-mcp` (no underscores).
  - `skimroom doctor` extended with read-only Gemini CLI discovery, version probe, and
    `GEMINI_API_KEY` presence checks; no secret value is ever printed.
  - `test/gemini-real-cli.test.ts`: opt-in real-CLI probe
    (`SKIMROOM_RUN_GEMINI_CLI_INTEGRATION=1`). No Gemini CLI installation was available in the
    environment this was built in, so the probe reports an explicit skip reason rather than
    fabricating success when `gemini` is not on PATH or does not behave as scripted; it asserts
    real findings only when a genuine request reaches the loopback mock.
  - Tests: `test/gemini-provider.test.ts`, `test/gemini-transform.test.ts`,
    `test/wrap-gemini.test.ts` (mirroring the OpenAI/Codex test suites for eligibility,
    preservation, routing, and regression coverage that Claude/Codex/Anthropic/OpenAI traffic is
    unaffected).
  - **Not covered by this milestone:** the Codex `custom_tool_call_output` gap from ADR 0011
    (NEXT item 1 below) is unrelated to Gemini's `functionResponse` shape and remains open; this
    milestone does not close it.

---

## DONE (continued, 3)

- **Local dashboard and observability (merged).** A browser dashboard that visualizes Skimroom's existing
  proxy activity, optimization metrics, agent integration status, and durable storage state. No
  new metrics or claims beyond what the runtime already collects; read-only in this release (no
  mutation endpoints, no settings editor, no content-store administration).
  - **Content-free event journal** (`src/dashboard/events.ts`): a bounded, append-only JSONL file
    (`dashboard-events.jsonl`, capped at 5,000 events, truncated to the newest half past that)
    written as a sibling of the existing durable content store directory (`--storage-dir`/
    `SKIMROOM_STORAGE_DIR`) rather than a new, separately configured location. Built entirely from
    the existing content-free `ProxyRequestRecord` observability shape (ADR 0005/0007); never
    reads or persists prompts, responses, tool output, headers, or credentials. Malformed/
    truncated lines are skipped on read rather than failing the whole journal. Wired into
    `skimroom wrap claude/codex/gemini` via the existing `observability.onRecord` extension point
    (no proxy/transport code changed); writes are fire-and-forget and swallow failures so a
    telemetry problem can never affect request forwarding. (Not yet wired into `skimroom proxy
start`, a secondary path — a stated limitation.)
  - **Metrics aggregation** (`src/dashboard/metrics.ts`): time-range filtering (1h/24h/7d/all),
    overview metrics (requests, optimized/skipped/failed/observed counts, bytes saved, savings
    ratio computed only over optimized requests' input bytes, strategy usage, active sessions),
    and time-series bucketing for charts. An "optimized" count requires an actual transformed
    request, never merely an eligible candidate.
  - **`ContentStore.listReferences()`** (`src/storage/content-store.ts`, optional like the
    existing `statistics()`): a bounded, paginated, content-free page of reference metadata
    (reference, bytes, storedAt, lastAccessedAt, expiresAt) for the storage explorer, implemented
    on both `DurableContentStore` and `InMemoryContentStore`. Never returns retained content.
  - **Local HTTP API** (`src/dashboard/api.ts`, `server.ts`) under `/api/v1/` (health, overview,
    timeseries, activity, integrations, storage, storage/references): typed, read-only, paginated,
    input-validated, and loopback-only. Security posture matches the existing local proxy: binds
    only to a loopback host, validates the `Host` header on every request (DNS-rebinding
    protection), sends no CORS headers, accepts only `GET`, returns a generic `500` rather than a
    raw stack trace, and serves static assets with normalized-path containment checks that reject
    any `../` traversal.
  - **`skimroom dashboard [start|status|stop]`** (`src/dashboard/cli.ts`, `lifecycle.ts`): the
    bare form runs in the foreground (same convention as `skimroom proxy start`); `start` spawns a
    detached background process tracked by a single well-known lock file (liveness-checked via
    `process.kill(pid, 0)`, with stale locks from a dead process detected and cleared
    automatically rather than blocking a fresh start); `status`/`stop` operate on that lock.
    Defaults to `127.0.0.1:7878`; a non-loopback `--host` is rejected.
  - **Integrations page data** (`src/dashboard/integrations.ts`): cheap, non-intrusive static
    detection only (PATH discovery, environment-variable _presence_) for Claude Code, Codex, and
    Gemini CLI, reusing the existing `findClaudeExecutable`/`findCodexExecutable`/
    `findGeminiExecutable` helpers. Never spawns a version probe, never reads credential files,
    and `connectivityVerified` is always `false` -- static support and configured-presence are
    never conflated with verified runtime connectivity.
  - **Frontend** (`src/dashboard/public/{index.html,styles.css,app.js}`): a dark, dependency-free,
    no-CDN single-page UI (Overview/Activity/Integrations/Storage tabs) polling the local API, with
    empty/loading/error states and no fabricated real-time animation. Shipped in the published npm
    package via a new `scripts/copy-dashboard-assets.mjs` build step (verified with `npm pack
--dry-run`).
  - Tests: `test/dashboard-events.test.ts`, `test/dashboard-metrics.test.ts`,
    `test/dashboard-server.test.ts` (including the security checks above), `test/dashboard-
storage-summary.test.ts`, `test/dashboard-lifecycle.test.ts`, `test/dashboard-cli.test.ts`.
    Full existing suite re-run unchanged and passing.
  - **Known limitations** (stated, not hidden): dashboard events are only visible cross-process
    when a wrapped session configures durable storage; `skimroom proxy start` does not yet feed
    the journal; the daemon lifecycle has no Windows-service integration (it is a detached child
    process with a lock file, not a service); the storage explorer's real-CLI-adjacent detection
    inherits the same "static support, not verified connectivity" limitation already documented
    for the Gemini/Codex integrations; the event journal's rotation has no cross-process lock, so
    two sessions rotating (or rotating while a third appends) at nearly the same moment can lose
    a handful of recent events to a last-writer-wins rename -- never corrupts the file, bounded
    to the cap boundary, accepted rather than adding real locking to a best-effort telemetry
    journal; and `dashboard stop`'s liveness check is pid-only, so an unclean dashboard exit
    followed by OS pid reuse before the next `stop` could in principle signal an unrelated
    process (a narrow window, consistent with how other local dev tools track one background
    process).

---

## DONE (continued, 4)

- **Codex Code-Mode `custom_tool_call_output` optimization (ADR 0013, merged).** Closes the ADR 0011 gap:
  Codex's Code-Mode shell/MCP execution path submits results as
  `custom_tool_call_output` (an array of typed blocks), not `function_call_output` (a plain
  string), and the optimizer previously only examined the latter.
  - Extended `src/providers/openai-transform.ts` in place: no new provider, no new transformer
    module, no new compression algorithm. Only well-formed `{ type: "input_text", text: string }`
    blocks are eligible; an item with any other block (malformed, multimodal, or an unknown
    future type) is left entirely unchanged. Eligible blocks are optimized independently --
    block count, order, and every other block are always preserved exactly.
  - `ProxyTransformationRecord`'s `"function-outputs"` variant gained optional
    `examined/ineligible/eligible/optimizedCustomToolOutputs` fields and a discriminated
    `outcomes` union (`FunctionOutputOutcomeRecord | CustomToolOutputOutcomeRecord`, told apart by
    `blockIndex`) -- additive only; every existing `function_call_output` record and test is
    unaffected. The dashboard's event summarizer now counts both kinds of optimization.
  - `test/openai-transform.test.ts`: 13 new focused tests covering eligibility, multi-block
    independence, multi-item handling, conservative whole-item skip on malformed/mixed blocks,
    idempotency, reversibility (exact original retrieval via `DurableContentStore`), unsafe-number
    protection, and non-interference with existing `function_call_output` optimization.
  - `benchmark/custom-tool-output-fixtures.ts`/`.bench.ts`: representative Code-Mode output shapes
    (repetitive shell logs, JSON tool output, mixed multi-block arrays, below-threshold content)
    measured through the real transformer. Bytes only; no token-savings claim.
  - Full existing suite (Anthropic, Gemini, OpenAI `function_call_output`, Codex wrapper,
    dashboard, MCP retrieval) re-run unchanged and passing.
- **Codex native Code-Mode invocation verified end to end (ADR 0013).** The earlier
  `"unsupported custom tool call: exec"` result came from testing with a model that does not enable
  Code Mode, not from a Codex routing restriction.
  - Routing uses only the call's `namespace` (default `functions`) and `name`; the
    `additional_tools` item ID is not involved.
  - The opt-in real-CLI test now runs the complete cycle with Codex CLI 0.172.0 and fails with a
    named stage instead of skipping. It restores the original through a separate MCP client, not
    through Codex.
  - Test and documentation changes only; the transformer needed no fix.

---

## DONE (continued, 5)

- **npm public alpha (`0.1.0-alpha.1`).** Package metadata, a README written for people who have
  never cloned the repository, a changelog, and a consumer test (`npm run smoke:consumer`) that
  packs the package, installs it into an empty project, and exercises the CLI, SDK, MCP server,
  tokenizer, storage, and dashboard from the installed copy. CI runs it on every platform. No
  optimization behavior changed. Published on 2026-12-22.

---

## IN PROGRESS

- **`0.1.0-alpha.2` (not published yet).** Three correctness fixes from the December 26 audit:
  - `retrieve_original` returns the original where Claude Code and Codex show it to the model
    (ADR 0006 amendment).
  - JSON compaction removes only whitespace, and optimizing one field no longer re-serializes the
    rest of the request (ADR 0007 amendment).
  - A crashed process that held the storage lock can no longer cause retained originals to be lost.
- Using the published package in observe-only mode to find real issues before changing the
  optimizer.

---

## KNOWN ISSUES (reproduced in the audit, not fixed in alpha.2)

- The dashboard shows rejected requests (for example 401) as observed instead of failed.
- An oversized request usually ends in a dropped connection instead of a readable 413.
- Waiting for a busy storage lock can delay a request by up to five seconds per log.
- Colored (ANSI) tool output is always skipped, because it is classified as binary.
- `skimroom dashboard start` can report success when another process already uses the port.

---

## NEXT (recommended)

1. **Build a Claude Code hook** that shortens large shell output without a proxy, so that it works
   with a Claude subscription, which the proxy cannot use. Experimental, and not part of the
   published package. Shell results over 8,000 characters made up 22% of tool-result text in this
   project's own sessions and 58% in twelve others. That is their size, not a measured saving: the
   proxy saved 0.17% of the tokens in 4,712 recorded tool results from this project.
   **The public announcement waits until the hook works with a Claude subscription.**
2. **Prove retrieval with a live model.** Opt-in tests exist (`test/mcp-agent-live.test.ts`); they
   use the developer's own subscription, so they never run in CI.
3. **Re-verify Code Mode on other Codex versions and platforms.** The end-to-end test has been run
   with 0.172.0 on Windows only (ADR 0013).
4. **WebSocket proxy evaluation.** Confirmed not required for the Codex workflows tested so far
   (ADR 0011); only revisit if a real Codex usage pattern is found that requires WebSocket
   transport to `openai_base_url`.
5. ~~Real Codex CLI coverage of the function-output optimization path.~~ Done: the real
   multi-turn `function_call`/`function_call_output` cycle is verified (ADR 0011); so is
   the complete Code-Mode `custom_tool_call_output` cycle (ADR 0013).
6. **Broader proxy optimization** applying the engine to additional validated, eligible request
   content (beyond Anthropic `tool_result` strings and OpenAI `function_call_output` strings —
   system, tools, user text) with explicit eligibility and preservation guarantees per content
   area.
7. **Additional optimization strategies with measured token results.** The benchmark harness can
   evaluate new strategies directly (for example HTML-to-text or source-code whitespace
   handling); any information-dropping strategy must be reversible via retention.
8. **Additional provider adapters** implementing the `ProviderAdapter` contract without transport
   changes. Gemini is now implemented (API-key path only); Vertex AI and Gemini Code Assist
   remain out of scope.
9. **Engine statistics recording** (per-call byte and token measurements, retention decisions)
   as the data source for the dashboard and cache inspection; keep provider pricing out
   of it.
10. **Provider token counting as opt-in remote integrations.** Design separate, explicit,
    asynchronous integrations for Anthropic `messages.count_tokens` and Google Gemini
    `countTokens` only if users need them, with per-request or per-session consent, provider
    credentials, and clear scope metadata. The local core never calls a provider.
11. **Revisit durable storage at very large entry counts** only if a concrete use case requires
    tens of thousands of live entries with low write/recency-read latency; measurements at
    100–10,000 entries do not justify a segmented or log-structured index today.
12. **Extend the MCP surface only after real usage feedback:** for example opt-in search or
    retrieval guidance, additional read-only inspection tools, or installation helpers — keeping
    the existing read-only, bounded, STDIO-only security model unless a separate design justifies
    otherwise.

---

## UPCOMING

- **Anthropic token measurement option** (for example an explicit opt-in remote counting
  integration) if a verified measurement is needed; no token savings are claimed today.
- **Framework middleware** for agent frameworks, building on `createSkimroom`.
- **Dashboard enhancements** beyond the read-only M13 release: a settings editor, cross-process
  session discovery beyond the durable-storage-gated event journal, and `skimroom proxy start`
  feeding the same event journal `skimroom wrap` sessions already do.
- **Wrappers for other agents.** Claude Code, Codex, and Gemini CLI are supported
  (`skimroom wrap claude`, `skimroom wrap codex`, `skimroom wrap gemini`); nothing else is
  wrapped today and there is no `unwrap` command.
- **Additional strategies**: HTML-to-text, source-code whitespace/comment handling, tool-output
  normalization. Any that drop information must be reversible via retention.
- **Provider prompt-cache awareness** so stable prefixes stay stable.
- **Statistics recording** to feed the dashboard and cache inspection.

---

## DEFERRED

- **Removing repeated content (for example re-read files).** Measured on 2026-12-27 over 10,281 tool
  results from this project and twelve others: 2.0-3.5% of tool-result text repeats something still
  in the agent's context, for an estimated net saving of 1-3% at best. Most repetition comes after
  the agent compacts its context, when the earlier copy is gone. Not worth a prototype now.
- **Semantic / embedding-based optimization.** Deferred: non-deterministic, hard to measure,
  and dependent on a second runtime or a hosted model.
- **Rust Node-API addon.** Only if profiling demonstrates a real hotspot.
- **Python runtime.** Only if a concrete ML or integration requirement justifies a second
  runtime.
- **Hosted infrastructure, multi-user auth, managed services.** Out of scope for a local-first
  tool.
- **Web crawling / browser rendering.** Separate concern from context optimization.
- **Persistent cross-session optimization cache.** The durable content store now gives original
  content a persistent home, but caching optimization _decisions_ still needs a design for
  invalidation, strategy-version coupling, and privacy.

---

## Non-goals (for now)

- Being a proxy-only or compression-only tool.
- Claiming token or cost savings without measurement.
- Silently dropping content.
- Any provider-specific integration in the core engine.
