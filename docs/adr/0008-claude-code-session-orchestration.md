# ADR 0008: Claude Code session orchestration (`skimroom wrap claude` and `skimroom doctor`)

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Skimroom already provides a loopback-only Anthropic proxy (ADR 0005), opt-in reversible
live `tool_result` optimization with durable retention (ADR 0007), and a read-only MCP server
over STDIO (ADR 0006). Using them together with Claude Code required a user to start a proxy in
one terminal, configure a custom base URL, start nothing for MCP (Claude Code spawns it), and
know which durable directory both share. That is error-prone: a custom base URL is not the same
as gateway authentication, Claude Code configuration files are user-owned, and a mismatched or
stale proxy URL would silently send traffic elsewhere (or nowhere).

Constraints:

- A single command should run Claude Code behind a session-scoped local proxy with no
  unmanaged detached daemon, no permanent Claude configuration edit, and no manual processes.
- Existing auth is preserved. A custom `ANTHROPIC_BASE_URL` does not replace a Claude
  subscription login; the subscription credential is not a gateway credential. Skimroom must
  never print, copy, generate, or switch credentials, never run `claude login`/`logout`, and
  never modify saved credentials.
- Reversible optimization requires durable storage that the proxy and the MCP server share.
  When it cannot be guaranteed, Skimroom must stop before launching Claude rather than silently
  falling back to a lossy transformation whose references cannot be resolved.
- Default behaviour stays observe-only.
- Console API usage is billed differently from subscription usage; documentation must state the
  distinction rather than imply the wrapper changes billing.

## Decision

### One orchestration command

`skimroom wrap claude [Skimroom options] [-- <claude arguments>]` performs the whole lifecycle
in one process (`src/agents/wrap.ts`):

1. Parse Skimroom options before `--`; everything after `--` is a Claude Code argument.
2. Detect the Claude Code executable (`src/agents/claude.ts`) and probe `--version`.
3. Read `claude auth status --json` and classify gateway compatibility
   (`src/agents/auth.ts`); parse only `loggedIn`, `authMethod`, and `apiProvider` and never
   print the raw response.
4. Detect conflicting provider configuration: cloud-provider environment variables, a different
   `ANTHROPIC_BASE_URL`, managed settings (`allowedProviders`, `forceLoginGatewayUrl`,
   `forceLoginMethod`, managed `env`, unreadable files), and user/project settings `env`. Custom
   endpoint conflicts in environment or user settings can be overridden only with the explicit
   `--override-base-url` flag; cloud-provider and managed-policy conflicts are never overridable.
5. Resolve optimization settings and durable storage. Reversible `log-compaction` requires a
   durable directory (`--storage-dir`, resolved against the current directory, or an absolute
   `SKIMROOM_STORAGE_DIR`); initialise it before the proxy starts.
6. Start `LocalProxy` programmatically on `127.0.0.1` with an ephemeral port by default. It
   stays in the same process; there is no detached daemon.
7. Create a private per-session temp directory (`src/agents/session.ts`) holding
   `settings.json` (`{ "env": { "ANTHROPIC_BASE_URL": "<proxy url>" } }`, merged with a user
   `--settings` if supplied, without copying credential-bearing `env` keys such as `*_API_KEY`,
   `*_TOKEN`, `*_SECRET`, or `*_PASSWORD`; the child inherits the user's environment unchanged)
   and, when storage is configured, `mcp.json` registering the `skimroom` MCP server as
   `<node> <cli entrypoint> mcp serve --storage-dir <absolute dir>`.
8. Launch Claude Code with `--settings <temp>` and, when applicable, `--mcp-config <temp>`
   (plus any user `--mcp-config` values appended to the same flag). `--strict-mcp-config` is
   never passed. The child inherits the terminal's STDIN/STDOUT/STDERR, so interactive use and
   Ctrl+C behave as a direct `claude` invocation. While the child runs the parent installs its
   own SIGINT/SIGTERM (and SIGBREAK on Windows) listeners so it never exits before cleanup:
   Ctrl+C is delivered to Claude Code by the shared console/process group and may only cancel
   its current operation, so the parent waits for the child's real exit status; SIGTERM is
   forwarded to the child. After the child exits the parent stops the proxy cleanly, removes the
   temp directory, and returns the child's exit code (or `128 + signal` for signal termination).
9. Any failure before launch stops the proxy, removes temp files, and exits non-zero without
   starting Claude.

### Session-scoped configuration, never persistent

- Claude Code reads `--settings` at higher precedence than user and project settings for the
  same session, which lets the local proxy URL take effect without editing
  `~/.claude/settings.json` or project `.claude/settings.json` (never touched).
- Managed organization settings take precedence over `--settings`. Where they would prevent
  session routing (or reject gateway credentials), the wrapper refuses to launch and explains
  why. Because managed policy cannot be overridden from the user side, the wrapper stops rather
  than claiming success.
- The temp settings file contains no credentials. It holds only the local proxy URL (and the
  user's own `--settings` content if they supplied one, minus credential-bearing `env` keys,
  which are dropped rather than copied). It is written with `0600` permissions where supported
  and deleted on exit.
- The MCP registration exists only in the temp `--mcp-config`; Claude Code launches the server
  over STDIO. No global or project MCP configuration is modified, and no second manually managed
  MCP server is started.
- The parent's environment is never mutated: the proxy URL is passed to the child through the
  spawned process environment and the session settings, not by setting
  `process.env.ANTHROPIC_BASE_URL` in the parent.

### Authentication classification

Gateway compatibility (`classifyGatewayAuth`):

- `ANTHROPIC_AUTH_TOKEN` (Bearer) and `ANTHROPIC_API_KEY` (`x-api-key`) are compatible because
  the existing Anthropic adapter forwards those headers verbatim. Using one replaces any saved
  subscription login for the session; subscription limits and billing do not apply and Console
  API usage is billed separately. When a saved subscription login exists, the wrapper notes
  that it is being sent in place of that login and, for `ANTHROPIC_API_KEY`, that Claude Code
  may ask for a one-time interactive approval.
- `apiKeyHelper` and an `api_key` status reported by `claude auth status --json` are compatible.
- `CLAUDE_CODE_OAUTH_TOKEN` (the long-lived subscription OAuth token from
  `claude setup-token`) is incompatible on its own: it authenticates with the Claude
  subscription, not a gateway. Because Claude Code's documented precedence puts
  `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` above it, those win when both are set and a
  note says the OAuth token is ignored for the session.
- `oauth_token`/`claude.ai` (subscription login) and `not-logged-in` are incompatible with a
  custom gateway: the wrapper stops before starting the proxy and prints exactly which
  environment variable or setting to configure. It never runs `logout`/`login`, never unsets
  variables, and never writes credentials.
- Request-level verification of the subscription path is out of scope: the decision is based
  on Claude Code's documented precedence and the `auth status` report, not on sending a
  subscription OAuth token to a third-party endpoint.

### `skimroom doctor`

`skimroom doctor` (`src/doctor.ts`) is read-only and prints `PASS`, `WARNING`, `FAIL`, and
`NOT CONFIGURED` per check, grouped by installation, Node environment, Claude Code,
authentication compatibility, proxy readiness, durable storage, and MCP integration. It never
creates directories (a missing storage directory is reported, not created), never edits
settings, never prints credential values (conflicting endpoints are reduced to their origin),
and never contacts an upstream. Doctor exits non-zero when any check `FAIL`s.

### Supported interfaces and limitations

- The first integration is Claude Code CLI only, using the current documented flags
  (`--settings`, `--mcp-config`, `claude auth status --json`). Native installs and npm `.cmd`
  shims on Windows are supported; the wrapper launches `.cmd` shims through `cmd.exe` with a
  quoted argument string and rejects arguments containing unsafe characters instead of
  interpolating them into a shell.
- The Claude Code desktop app and sessions started outside the wrapper are not intercepted.
  Routing and MCP apply only to the wrapped child process.
- Verifying that the proxy is actually in use is left to the user: the wrapper tells them what
  to check in `/status` (`Anthropic base URL`, and the auth line naming Auth token, API key, or
  apiKeyHelper rather than a subscription Login method) and does not claim the proxy is in use
  merely because the session started.

## Consequences

- Users get a single-command, session-scoped integration with no persistent configuration
  changes; the existing proxy, transformation pipeline, and MCP server are reused unchanged.
- A user whose Claude Code is logged in only with a subscription must obtain an API key or
  bearer token (or configure `apiKeyHelper`), or keep using the proxy manually in observe-only
  mode if they choose a different gateway themselves. This is explicit and explained at launch,
  not silently worked around.
- Managed enterprise policies that forbid custom endpoints produce a clear refusal instead of a
  misleading success.
- Unsupported targets (`skimroom wrap codex`) and unimplemented commands (`unwrap`) are
  rejected; no placeholder commands are exposed.
