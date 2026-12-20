# ADR 0009: OpenAI Responses API proxy support and Codex session orchestration (`skimroom wrap codex`)

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Skimroom's local proxy (ADR 0005) and session orchestration (ADR 0008) targeted Anthropic's
Messages API and Claude Code. Codex CLI sends generation traffic to the OpenAI Responses API
(`POST /v1/responses`) and keeps its own configuration, authentication state, and MCP settings.
Bringing Codex behind the loopback proxy needs three things at once: a provider adapter for the
Responses API, a wrapper that is safe against the user's existing Codex setup, and an
orchestration layer that does not turn into a copy of the Claude Code implementation.

Constraints:

- The initial Codex integration is **observe-only**. OpenAI Responses API requests are forwarded
  byte-for-byte. No Anthropic `tool_result` transformation is applied to Responses API input, and
  no OpenAI request optimization, compression, rewriting, or token-saving claim is made.
- Requests must never be translated between Responses API, Chat Completions, and Anthropic
  Messages, and the adapter must not invent endpoints beyond the one Codex actually uses.
- Streaming must remain a transparent byte pipe. SSE event names, payload bytes, ordering,
  comments/keep-alives, status, headers, and termination semantics are preserved; TCP/HTTP chunk
  boundaries are not treated as SSE event boundaries and streams are never buffered or
  reserialized. WebSocket transport is not supported and must not be enabled in Codex
  configuration unless a separate WebSocket proxy is designed and tested.
- Authentication state and billing mode must not change. Skimroom never reads or prints
  `auth.json`, never copies tokens into temporary files, never runs login/logout, and never
  silently moves a user from ChatGPT subscription sign-in to API-key billing. Where a credential
  cannot be verified without exposing it (or without an actual request), the limitation is
  reported honestly.
- Codex configuration is user-owned. `CODEX_HOME`, `~/.codex/config.toml`, project
  `.codex/config.toml`, existing MCP configuration, auth files, and shell profiles are never
  modified, and the parent process environment is never mutated. A conflicting custom provider
  must produce an actionable refusal or an explicit override, never a silent replacement.
- The orchestration layer should share one lifecycle between Claude Code and Codex while keeping
  agent-specific behavior isolated, without a large speculative refactor and without changing
  Claude Code's behavior.
- Verification must run on real Linux, macOS, and Windows CI runners; Windows-only
  platform-parameterized unit tests do not establish POSIX compatibility.

## Decision

### OpenAI Responses API provider adapter (`src/providers/openai.ts`)

The existing `ProviderAdapter` contract gains an OpenAI implementation, reusing the proxy
transport unchanged:

- **Route.** Only `POST /v1/responses` is declared (`OPENAI_RESPONSES_ROUTE`). Retrieval
  endpoints (`GET /v1/responses/{id}`), model discovery, and every other path are not guessed:
  the proxy answers unsupported methods/routes locally with JSON errors and never contacts
  upstream. Query strings are preserved on the matching route.
- **Request forwarding.** Validation inspects only what routing and observability need: JSON
  content type, presence of an `Authorization` or `api-key` header, a JSON object body with a
  non-empty string `model`, and valid types for `input` (string or array), `stream` (boolean),
  and `tools` (array for the tool count). The original body `Buffer` is forwarded byte-for-byte;
  model ids, input items, instructions, tool definitions, reasoning configuration,
  `previous_response_id`, structured-output settings, metadata, and multimodal inputs are not
  read into a new representation or rewritten. No Responses <-> Chat Completions or
  Anthropic <-> Responses translation exists.
- **Authentication passthrough.** Both documented OpenAI auth header patterns
  (`Authorization: Bearer ...` and `api-key: ...`) are accepted and forwarded verbatim through
  the existing header sanitizer; Skimroom never logs, stores, or regenerates credentials. An
  existing API key, bearer token, or Azure-style `api-key` remains the user's own.
- **Errors and retries.** Upstream status codes, error bodies, and provider headers (for example
  `x-request-id`, `retry-after`) are forwarded as received and mapped only to the proxy's
  content-free error category. Requests are never retried automatically.
- **Streaming.** The existing transparent pipe is reused without parsing or re-serializing:
  fragmented SSE events, partial chunks, empty writes, comments/keep-alives, failed responses,
  connection interruption, client cancellation, backpressure, and cleanup behave exactly as for
  Anthropic traffic. The Responses API adapter has no separate streaming path.
- **Observability.** Content-free records gain the same metadata fields (`provider: "openai"`,
  model, streaming flag, message/input-item count, system/developer presence, tool count, byte
  counts, timing, error category). Bodies, headers, prompts, outputs, and credentials are never
  recorded.
- **Exposure.** The adapter is used by `skimroom wrap codex` and `doctor`; the standalone
  `skimroom proxy start` command continues to run the Anthropic provider, and the package root
  does not export a new public OpenAI surface. A `--provider openai` CLI mode and public
  exports are deliberately not added until a concrete standalone use case exists.
- **Transformation boundary.** The live tool-result transformer is Anthropic-specific and is
  never attached to an OpenAI proxy session. `skimroom wrap codex` rejects
  `--optimize-tool-results` and related flags instead of ignoring them, and always reports
  `Mode: Observe-only (no transformations)`.

### Provider configuration strategy for wrapped Codex sessions

Two approaches were evaluated for routing Codex through the local proxy:

- **Approach A — built-in OpenAI provider via `openai_base_url`.** Rejected. The built-in
  provider's transport and auth behavior are not fully controllable from configuration: Codex
  CLI 0.172.0 still attempts WebSocket transport for the built-in OpenAI provider against
  `openai_base_url`, and Skimroom has no WebSocket proxy. Pointing the built-in provider at a
  plain HTTP proxy either fails or depends on version-specific fallback behavior, and it offers
  no explicit control over the auth mechanism (`requires_openai_auth` vs `env_key`).
- **Approach B — session-scoped custom provider (selected).** Codex CLI accepts inline TOML
  overrides through `-c`/`--config`, which take precedence over `config.toml` values for that
  process. The wrapper prepends:

  ```text
  -c model_providers.skimroom={ name = "Skimroom", base_url = "http://127.0.0.1:<port>/v1",
     wire_api = "responses", supports_websockets = false,
     requires_openai_auth = true | env_key = "OPENAI_API_KEY" | env_key = "CODEX_API_KEY" }
  -c model_provider="skimroom"
  ```

  `wire_api = "responses"` selects the Responses API; `supports_websockets = false` disables the
  unsupported WebSocket transport explicitly. The provider id `skimroom` is session-scoped: the
  user's own `config.toml` is untouched, and any existing unrelated provider tables remain
  present. Model, approval, sandbox, and project-trust settings from the user config are not
  overridden, and the user's forwarded arguments follow the session overrides unchanged and in
  order (`-c` values passed later by the user can still override session keys; see conflicts
  below). Multiple `-c` args are used for distinct top-level keys rather than relying on
  array/table merging.

The exact provider shape is pinned by tests (`test/codex-config.test.ts`,
`test/codex-wrapper.test.ts`) and validated against the pinned official Codex CLI in the
integration test (see below).

### Authentication planning (`planCodexAuth` in `src/agents/codex-adapter.ts`)

Login state is read only through `codex login status`; its raw output is classified into
`chatgpt | api-key | not-logged-in | unknown` and discarded because Codex prints masked
credential fragments alongside the status line. `auth.json` is never read, opened, or copied.

| Situation                                               | Session auth plan                                                                                                                      |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Stored ChatGPT sign-in                                  | `requires_openai_auth = true` — preserves the existing stored sign-in. Notes state it is not request-level verified through the proxy. |
| Stored API key                                          | `requires_openai_auth = true` — preserves the existing stored credential.                                                              |
| No stored sign-in, `OPENAI_API_KEY` set                 | `env_key = "OPENAI_API_KEY"`; the variable is inherited unchanged and never logged or copied.                                          |
| No stored sign-in, only `CODEX_API_KEY` set             | `env_key = "CODEX_API_KEY"`.                                                                                                           |
| Only `CODEX_ACCESS_TOKEN` set, no stored login          | Refused before launch: Skimroom cannot verify that Codex attaches `CODEX_ACCESS_TOKEN` to custom-provider requests.                    |
| No stored login and no `OPENAI_API_KEY`/`CODEX_API_KEY` | Refused before launch with instructions to run `codex login` or set a supported API-key variable. Never runs login/logout.             |
| Stored login **and** env API keys                       | Stored login is preserved; notes say the environment keys are not used by the session provider.                                        |

Stored sign-in takes precedence because it is the user's existing authentication state. The
wrapper never switches between ChatGPT subscription sign-in and API-key billing on its own,
and it never claims that ChatGPT-subscription authentication works through the proxy: the
stored sign-in is preserved and the limitation is printed. Request-level verification is still
required before such a claim could be made.

### Session-scoped MCP registration

When durable storage is configured (`--storage-dir` resolved against cwd, or an absolute
`SKIMROOM_STORAGE_DIR`), the wrapper adds a third `-c` override:

```text
-c mcp_servers.skimroom={ command = "<node executable>", args = [
     "<installed Skimroom CLI entrypoint>", "mcp", "serve", "--storage-dir", "<absolute dir>" ] }
```

- The same durable directory is initialized before launch and shared by the proxy and the MCP
  server, so `retrieve_original` can resolve references the proxy retains.
- `codex mcp add` is **not** used because it writes user configuration; no temporary
  `CODEX_HOME` is created because that would isolate the user's existing login credentials and
  session state. Existing `[mcp_servers.*]` entries in user or project config are untouched
  because only the `mcp_servers.skimroom` key is overridden at the CLI level.
- Without durable storage the wrapper runs observe-only, does not register MCP, and prints that
  retrieval is unavailable for the session.
- If a forwarded `-c mcp_servers.skimroom...` argument would shadow the session registration
  (a later CLI value replaces the prepended one), the wrapper refuses to launch rather than
  silently dropping the Skimroom MCP integration; with no storage requested it notes the
  forwarded configuration instead.

### Configuration conflict detection (`src/agents/codex-config.ts`)

A minimal read-only TOML scanner extracts only top-level provider-selection keys
(`model_provider`, `openai_base_url`, inline `model_providers`), provider/MCP section names,
and `-c`/`--config` keys from forwarded arguments. Values such as base URLs or headers are never
printed. Inspection covers `$CODEX_HOME/config.toml` (or `~/.codex/config.toml`), project
`.codex/config.toml` files from cwd up to the repository root, `OPENAI_BASE_URL`, and forwarded
arguments:

| Finding                                                                                                                        | Behavior                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `model_provider` set to a custom id other than `openai`/`skimroom`                                                             | Conflict; requires `--override-provider`.                                                 |
| `openai_base_url` set, or inline `model_providers` key                                                                         | Conflict; requires `--override-provider`; explains the existing endpoint is not bypassed. |
| Forwarded `-c` for `model_provider`/`model_providers*`/`openai_base_url`                                                       | Conflict; requires `--override-provider`; explains later `-c` overrides session values.   |
| Forwarded `-c` for `mcp_servers.skimroom*` while storage registers MCP                                                         | Non-overridable refusal (would shadow the Skimroom MCP server).                           |
| Unreadable user or project `config.toml`                                                                                       | Non-overridable refusal; conflicts cannot be ruled out.                                   |
| `model_provider = "openai"`, existing unrelated provider tables, existing `skimroom` tables, project config, `OPENAI_BASE_URL` | Compatible; reported as notes only.                                                       |

### Shared agent adapter abstraction (`src/agents/adapter.ts`, `wrap.ts`)

`runWrapSession(adapter, options, io, runtime)` owns the lifecycle shared by all wrapped agents:
option validation, adapter preflight, durable storage resolution and initialization, in-process
loopback proxy startup, session MCP server resolution, adapter session configuration, safe child
spawn with inherited STDIO, signal forwarding, waiting for exit, proxy shutdown, temporary-file
cleanup, and exit-status propagation (`code` or `128 + signal`). Platform helpers (PATH
discovery preferring native executables over Windows `.cmd`/`.bat` shims, safe `cmd.exe`
argument quoting that rejects NUL/newlines/`%`, bounded CLI probes, version-line sanitization)
live in the same module.

`AgentAdapter` isolates only what genuinely differs: `id`, display/provider names, provider
adapter, whether Anthropic tool-result optimization applies, `preflight` (discovery, version,
auth, conflicts), `session` (session configuration and child arguments), and the unsafe-shim
refusal message. `src/agents/claude-adapter.ts` wraps the existing Claude Code modules;
`src/agents/codex-adapter.ts` wraps the Codex modules. `src/agents/claude.ts`, `auth.ts`,
`codex.ts`, and `codex-config.ts` remain focused on their agent's probes and rules. Claude Code
CLI behavior, flags, output, and tests are unchanged by the refactor.

Argument construction for Codex (`buildCodexSessionArgs`): session `-c` overrides first, then
the forwarded arguments after `--` unchanged and in order. Codex spawns with the same
PATH-discovery/quoting rules as Claude Code: a native `codex.exe`/`codex` is preferred; on
Windows a `.cmd`/`.bat` shim is launched via `cmd.exe /d /s /c` and refused if any session or
forwarded argument cannot be safely quoted; `.ps1` shims are ignored.

Environment isolation: the parent process environment is never mutated. The child inherits a
copy of the parent environment plus adapter `envOverrides` (Codex adds none). `CODEX_HOME`,
`~/.codex/config.toml`, project `.codex/config.toml`, existing MCP configuration files, auth
files, and shell profiles are never written.

### Version compatibility and supported interfaces

- Minimum supported Codex CLI version: **0.20.0** (`MINIMUM_CODEX_VERSION`), enforced by
  `codex --version` during wrap and reported by `doctor`. The session overrides rely on
  `-c`/`--config` TOML overrides, `wire_api = "responses"`, `supports_websockets`, and custom
  model-provider fields; older releases are refused rather than launched with configuration
  they may ignore. An unparseable version is reported as a note/warning.
- Validated reference version: Codex CLI **0.172.0**. The isolated real-CLI integration test
  (`test/codex-real-cli.test.ts`) is opt-in: when `SKIMROOM_CODEX_REAL_CLI` points at an
  installed official Codex executable, it launches that CLI behind the wrapper against a local
  mock Responses upstream with an isolated temporary `CODEX_HOME`, a temporary working
  directory bounded by a `.git` marker, and a dummy API key. It verifies that a real
  `codex exec` call routes through the proxy to `POST /v1/responses` with the expected
  `Authorization` header and unchanged request fields, that Codex consumes the streamed SSE
  response end to end, that the proxy stops and no Codex configuration or credentials are
  written, and that a real `codex mcp list --json` parses the session-scoped
  `mcp_servers.skimroom` override. When the variable is unset or the path is missing the tests
  are skipped; mock-wrapper tests remain distinct from this actual-CLI verification, and no
  external API credits are consumed.
- Supported operating systems for the wrapper: Windows, Linux, and macOS (same Node.js 22/24
  support as the rest of Skimroom). Cross-platform CI runs the full validation plus
  real-platform wrapper tests on GitHub-hosted Ubuntu, Windows, and macOS runners for Node 22
  and 24.
- Unsupported combinations: WebSocket Responses transport (`supports_websockets = false` is
  always set), `CODEX_ACCESS_TOKEN` without a stored login or API-key variable, Anthropic
  tool-result optimization flags on `wrap codex`, and a Codex CLI older than 0.20.0.
- The wrapper covers only the Codex CLI child process it starts. It does not intercept Codex
  Desktop, IDE integrations, or independently started Codex sessions, and it does not change
  provider authentication or billing.

### `skimroom doctor`

Doctor gains a read-only Codex section alongside the Claude Code checks: executable discovery,
`--version` compatibility against the minimum, `CODEX_HOME` availability (never created),
authentication planning via `codex login status` and environment variable names (never values),
stored credential mode notes, provider configuration conflicts, custom base URL conflicts
(reported without values), MCP integration compatibility with configured durable storage, and
an OpenAI provider adapter availability check. Statuses remain `PASS`, `WARNING`, `FAIL`, and
`NOT CONFIGURED`; doctor creates nothing, edits nothing, and contacts no upstream.

### Cross-platform CI and test reliability

The CI workflow runs a six-combination matrix (Ubuntu, Windows, macOS x Node 22, 24) with
`npm ci`, typecheck, ESLint, Prettier check, the full Vitest suite, build, and a package smoke
test (`npm run smoke`) that validates the built CLI, dist files, dynamic imports, `--help`
surfaces, and the packed tarball contents. Real-platform wrapper integration tests spawn the
wrapper CLI as a subprocess and verify native executable discovery, Windows `.cmd`/`.bat` shim
spawning and unsafe-argument refusal, POSIX `X_OK` enforcement, real `SIGINT`/`SIGTERM` handling,
inherited standard streams, temporary-directory cleanup, paths with spaces, and proxy shutdown.

The intermittent timeout in `test/durable-storage.test.ts` ("serializes many concurrent puts
and reads on one instance") was traced to its fsync-bound workload (~75 serialized synced
rewrites) and slow Windows CI fsync latency rather than a lock wait or logical race; only that
test received a larger (30 s) budget with an explanatory comment.

## Consequences

- Users get a single-command, session-scoped Codex integration (`skimroom wrap codex`) that
  preserves their existing Codex configuration and authentication state, with no persistent
  edits and no detached daemon. OpenAI Responses traffic is forwarded unchanged and observed
  without content logging; reversible MCP retrieval is available when durable storage is
  explicitly configured.
- OpenAI traffic receives **no** request or stream optimization in this release; there is no
  OpenAI equivalent of ADR 0007 yet.
- ChatGPT-subscription authentication through the local HTTP proxy remains preserved but not
  request-level verified; users are told so plainly and can choose API-key authentication
  themselves if needed. Supporting it as a proven path requires request-level testing against a
  mock or real Responses endpoint with a subscription credential.
- The built-in OpenAI provider + `openai_base_url` path is intentionally unsupported until a
  WebSocket proxy exists and is tested.
- The shared adapter abstraction makes a future third agent a matter of discovery, auth,
  conflict detection, and session configuration rather than another copy of the lifecycle.
- Cross-platform CI now proves behavior on real Linux and macOS runners instead of inferring it
  from Windows-only parameterized tests.
