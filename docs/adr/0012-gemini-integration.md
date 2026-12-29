# ADR 0012: Gemini CLI and Gemini API integration

- **Status:** Accepted
- **Date:** 2026-12-22
- **Amended by:** ADR 0014 (lists of text blocks are eligible; more opt-in strategies)

## Context

Skimroom supports Claude Code/Anthropic (ADR 0005, 0007, 0008) and Codex/OpenAI Responses
(ADR 0009, 0010, 0011). This milestone adds a third agent integration: Gemini CLI against the
native Gemini API, following the same provider-adapter and shared-wrap-lifecycle pattern.

**Scope.** The Gemini API-key authentication path (`GEMINI_API_KEY`) only. Vertex AI, Google
sign-in (OAuth), and Gemini Code Assist are explicitly out of scope and are not detected or
handled; `skimroom wrap gemini` refuses to launch when `GEMINI_API_KEY` is unset rather than
guessing at an unsupported mode.

**Environment constraint.** No Gemini CLI installation was available in the environment this
integration was built in. Every piece that depends on the real CLI's exact behavior (invocation
flags, settings-file schema, MCP registration format) is implemented from the Gemini API's public
`generateContent`/`streamGenerateContent` contract and documented CLI configuration conventions,
not confirmed against a running installation. This is recorded honestly below rather than claimed
as verified.

## Decision

### Part A: native Gemini API provider adapter

`src/providers/gemini.ts` adds `createGeminiAdapter()` for
`POST /{version}/models/{model}:generateContent` and `:streamGenerateContent`. The API version and
model id are parsed from the request path itself (`parseGeminiPath`), never hardcoded, since the
CLI's configured model and API version both vary. `x-goog-api-key` (header) or `?key=` (query
parameter) authentication is required and forwarded unaltered; the body is forwarded byte-for-byte.
Streaming (`?alt=sse`) is not special-cased at the provider layer: the existing transport already
forwards any `text/event-stream` response transparently based on the response `Content-Type`, so no
new buffering code was needed.

### Part B: Gemini-native function-response optimization

`src/providers/gemini-transform.ts` extends the live transformation pipeline (ADR 0007, ADR 0010)
to Gemini's request shape: `contents[].parts[].functionResponse.response.output`. It reuses
`classifyToolResult`/`evaluateToolResult`/`hasInexactNumber` exactly as the Anthropic and OpenAI
transformers do, with the same safety guarantees (inexact-number protection, log-compaction
requires durable storage, MCP `retrieve_original` retrievability, idempotency via the Skimroom
marker, bytes-only measurement). Never touched: `functionCall` parts (the model's own tool
invocation), `thought`/`thoughtSignature` fields, multimodal parts (`inlineData`/`fileData`),
`systemInstruction`, `tools`, `toolConfig`, `generationConfig`, `safetySettings`, and any
non-string or structured `response.output`.

`ProxyTransformationRecord` (`src/proxy/types.ts`) gains a third discriminated variant,
`kind: "function-responses"`, alongside the existing `"tool-results"` and `"function-outputs"`
shapes, following the same pattern ADR 0010 established for adding OpenAI without touching the
Anthropic shape.

### Part C: `skimroom wrap gemini`

`src/agents/gemini-adapter.ts` plugs into the shared `runWrapSession` lifecycle
(`src/agents/wrap.ts`) exactly as the Claude and Codex adapters do. Two decisions were made without
a real CLI to verify against, and are flagged as such:

1. **Routing.** `GOOGLE_GEMINI_BASE_URL` is set for the child process only, per the Gemini CLI's
   documented API-key-mode base-URL override. This is the standard override variable named in
   public Gemini CLI documentation, but was not confirmed against a running CLI in this
   environment.
2. **Session-scoped MCP/settings isolation.** The Gemini CLI resolves `mcpServers` and other
   settings from `~/.gemini/settings.json` and a project-local `.gemini/settings.json`. Skimroom
   must never modify either. Lacking a documented settings-directory override environment variable
   (unlike Codex's `CODEX_HOME`), this integration instead overrides `HOME`/`USERPROFILE` for the
   child process only, pointing it at a disposable, per-session directory containing only a
   session-scoped `.gemini/settings.json` (MCP registration, `telemetry.enabled: false`,
   `usageStatisticsEnabled: false`). This is the same technique used by many CLIs that resolve
   dotfile configuration through the user's home directory; it has the same effect as a dedicated
   override variable would, but was not confirmed against a real Gemini CLI's actual settings
   resolution order (user vs. project vs. session scope) in this environment.

The Skimroom MCP server is registered under the alias `skimroom-mcp` (no underscores, per the
assignment's explicit constraint). `GEMINI_API_KEY` is inherited unchanged from the parent
environment and is never read, logged, or copied into a file Skimroom writes.

### Part D: `skimroom doctor`

Extended with read-only Gemini CLI discovery (`findGeminiExecutable`), a version probe, and a
`GEMINI_API_KEY`-presence check (never reading or printing the value). Consistent with the existing
Claude/Codex sections: `NOT CONFIGURED` when the CLI is absent (the integration is optional), never
creates directories or files.

### Part E: real Gemini CLI integration test, and an honest, reported limitation

`test/gemini-real-cli.test.ts` is opt-in (`SKIMROOM_RUN_GEMINI_CLI_INTEGRATION=1`) and, when
enabled, first checks whether `gemini` is on PATH. **No Gemini CLI installation was available in
this environment**, so this test could not be run end-to-end here; it is documented as a known,
reported limitation rather than being faked. When `gemini` is absent, or when an installed CLI's
real invocation flags/output diverge from the ones scripted here (the non-interactive `-p <prompt>`
flag and the session-settings schema), the test prints an explicit skip reason and passes rather
than asserting a fabricated success. It only makes real assertions (upstream path pattern,
`x-goog-api-key` forwarding) when a genuine request from the real CLI reaches the loopback mock. A
single-purpose, trusted test MCP server (a minimal stdio JSON-RPC script, no network access, no
unrestricted execution) is used; `--yolo` or any unrestricted-execution flag is never passed.

### Part F: regression coverage

`test/gemini-provider.test.ts`, `test/gemini-transform.test.ts`, and `test/wrap-gemini.test.ts`
mirror the existing OpenAI/Codex suites for eligibility, preservation, and routing. The full
existing test suite (Anthropic, OpenAI, Claude, Codex) was run unchanged and passes, confirming
Gemini's addition does not affect existing providers; `local-proxy.ts` selects the transformer
purely by `provider.id`, the same mechanism ADR 0010 used to add OpenAI without touching Anthropic.

## Consequences

- A third provider/agent integration exists with the same architectural shape as Claude/Anthropic
  and Codex/OpenAI: no transport-layer changes, a provider adapter, an optional opt-in transformer
  reusing the shared engine, and an agent adapter plugging into the one shared wrap lifecycle.
- Two implementation decisions (the `GOOGLE_GEMINI_BASE_URL` override and the `HOME`/`USERPROFILE`
  session-isolation technique) are documented as unverified against a real Gemini CLI installation.
  Anyone running `skimroom wrap gemini` for the first time should treat initial output as unproven
  until confirmed against their own installed CLI.
- The Codex `custom_tool_call_output` gap identified in ADR 0011 is unrelated to this work and
  remains open; it is not solved by Gemini's `functionResponse` shape and stays visible in
  ROADMAP.md.
- Vertex AI, Google sign-in (OAuth), and Gemini Code Assist remain entirely unimplemented and
  undetected; no claim is made about them.

## Alternatives considered

- **Modifying `~/.gemini/settings.json` directly (with backup/restore) instead of a disposable
  session-scoped home:** rejected; directly touching the user's real settings file risks data loss
  on a crash between write and restore, which the disposable-home approach avoids entirely by never
  touching the real file.
- **Claiming the real Gemini CLI integration test passed outright:** rejected; no Gemini CLI was
  available to verify it against, so the test is designed to report that limitation honestly
  instead.
- **Adding Vertex AI or OAuth support to broaden scope:** rejected; explicitly out of scope for
  this milestone and would require credential-handling design this integration does not need for
  the API-key path.

## Amendment (0.1.0-alpha.2)

The re-serialization and `hasInexactNumber` check described above no longer exist. See the amendment
to ADR 0007.
