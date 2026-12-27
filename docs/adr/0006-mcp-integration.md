# ADR 0006: MCP integration and context retrieval

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Skimroom already retains original content behind content-addressed
`skimroom://v1/<sha256>` references, with in-memory and durable filesystem stores and a
`retrieveOriginal`/`hasOriginal` retrieval layer. Agents that receive an optimized payload
need a standard, safe way to fetch the original (or a bounded portion of it) on demand. The
integration must:

- use the existing engine, storage, and retrieval code rather than a separate MCP cache or
  compression path;
- share one durable store across independently running Skimroom processes;
- be usable through both a programmatic API and the `skimroom` CLI;
- keep STDOUT exclusively for MCP protocol traffic;
- expose only read-only tools, with bounded response sizes and strict input validation;
- not load the MCP SDK for ordinary optimization, storage, or CLI usage.

## Decision

### SDK and protocol

Use the official maintained TypeScript SDK v2, pinned to exact versions:

- runtime dependency: `@modelcontextprotocol/server` `2.6.0` (Apache-2.0, Node.js >= 20,
  depends on `zod` `^4.2.0`), with `zod` pinned exactly to `4.6.7` as a direct runtime
  dependency;
- development-only dependency: `@modelcontextprotocol/client` `2.6.0` for protocol-level
  tests.

`@modelcontextprotocol/sdk` (v1.x, MIT) is the legacy line and is not used. The v2 server
package splits server and client into separate packages and owns protocol-era negotiation,
input validation, structured tool results, and STDIO lifecycle. The SDK supports the current
MCP specification revision and legacy 2025-era clients through its `serveStdio` entry point.
No JSON-RPC protocol code is implemented by hand.

### Server architecture and package boundary

- `src/mcp/server.ts` builds an `McpServer` (`name: "skimroom"`, version from `VERSION`) with
  server instructions and three tools. Handlers depend on a `ContentStore`, not on CLI
  arguments.
- `src/mcp/stdio.ts` wraps the SDK's `serveStdio`/`StdioServerTransport`, injects the store
  and retrieval limits, and exposes a `closed` promise and `close()` handle so callers can
  await client disconnect and shut down cleanly. The transport owns protocol framing; the
  wrapper never writes to STDOUT.
- `src/mcp/retrieval.ts` is a pure, SDK-free pagination module used by the tool handler.
- `src/mcp/config.ts` resolves the persistent storage directory and holds the CLI usage text.
- `src/mcp/cli.ts` parses `skimroom mcp serve` arguments and lifecycle; `src/cli.ts` loads it
  with a dynamic import only when the `mcp` command is invoked.
- The package exposes `skimroom/mcp` (`dist/mcp/index.js` and types). The root package entry
  and ordinary CLI commands do not import the MCP SDK. This is verified by an import-hook test.
  A single package is kept (no monorepo) because the module boundary is sufficient.

### STDIO transport and output safety

STDIO is the only MCP transport. The existing HTTP proxy remains separate. While serving,
STDOUT carries JSON-RPC messages only; startup, configuration, transport, and shutdown
diagnostics go to STDERR. `skimroom mcp serve` prints nothing to STDOUT, including on startup
failure (which exits with code 1). Help output (`skimroom mcp --help`,
`skimroom mcp serve --help`) is normal CLI output on STDOUT and does not start a server.
Client disconnect (STDIN EOF) closes the transport and exits with code 0; `SIGINT`/`SIGTERM`
close the handle and exit with code 0 or 1 on close failure.

### Tool surface

Tools are read-only and annotated as such (`readOnlyHint: true`, `destructiveHint: false`,
`idempotentHint: true`, `openWorldHint: false`). Success results include structured content
and text content; failures return `isError: true` with a stable JSON error code and a static
message. Underlying exception messages and filesystem paths are never forwarded.

1. **`retrieve_original`** — input `{ reference: string, offsetBytes?: integer >= 0,
maxBytes?: integer 4..65536 }`. Validates the reference with `parseContentReference`,
   retrieves through `retrieveOriginal`, and returns a UTF-8-safe byte chunk. Output metadata:
   `reference`, `offsetBytes`, `returnedBytes`, `totalBytes`, `hasMore`,
   `nextOffsetBytes: number | null`, `contentNotice`. The raw chunk is returned as the second
   text content block without duplicating it in the JSON metadata block.

   Pagination defaults to 16 KiB per response and is hard-capped at 64 KiB (minimum chunk
   limit 4 bytes, the maximum UTF-8 code point length). Offsets must be integers from 0 to
   `totalBytes`. Offsets that land inside a multi-byte UTF-8 sequence are rejected with
   `invalid-offset`; chunk ends back up to the previous character boundary so returned text is
   always valid UTF-8 and concatenating consecutive chunks reconstructs the original exactly.
   Offset `totalBytes` returns an empty final chunk with `hasMore: false`.

2. **`inspect_reference`** — input `{ reference: string }`; reuses `parseContentReference` and
   `hasOriginal` and returns `{ reference, available }`. An unavailable reference may simply be
   absent from the configured directory; the tool does not claim expiry or corruption when the
   availability check cannot distinguish them.

3. **`storage_statistics`** — input `{}`; returns `{ entries, bytes }` from the store's
   read-only statistics interface. `ContentStore.statistics?()` was added as an optional method
   so custom stores remain compatible. Both built-in stores implement it from their own
   metadata (expired entries excluded; durable store reads one index snapshot) rather than
   duplicating calculations in the MCP handler. A store without statistics returns
   `statistics-unavailable`.

Deferred: cached-context search, semantic retrieval, crawling, compression, cache deletion,
storage clearing, arbitrary filesystem operations, optimize-as-a-tool, and any destructive
operation.

### Shared durable storage and configuration

The MCP server uses `DurableContentStore` from the existing storage layer and calls
`initialize()`. It does not create its own cache or format. Cross-process sharing uses the
store's existing cross-process lock, atomic index/blob publication, digest verification, and
lazy expiry. Configuration has deterministic precedence:

1. `--storage-dir <absolute-path>` (CLI option), then
2. `SKIMROOM_STORAGE_DIR` (environment variable).

Both must be absolute paths; relative, empty, whitespace-only, or NUL-containing option values
are rejected with `invalid-storage-directory`. There is no implicit default directory. If
neither source is set (or the environment variable is empty/whitespace), startup fails with
`missing-storage-directory` and an actionable message. The CLI never creates an unexpected
directory or modifies user storage configuration. Programmatic callers construct their own
store and pass it to `createSkimroomMcpServer` or `serveSkimroomMcpStdio`.

### Security and privacy model

- References are validated before retrieval; malformed or unsupported references fail with
  `invalid-reference`. No tool accepts a filesystem path, and storage directory contents are
  never listed or exposed.
- Tool responses are size-bounded and contain no storage paths. Error payloads map
  `OriginalRetrievalError` codes (`invalid-reference`, `not-found`, `expired`, `integrity`,
  `storage-failure`) plus `invalid-offset`, `invalid-limit`, `statistics-unavailable`, and
  `internal-error` to static messages.
- No content, references, or credentials are logged by the MCP layer. STDERR diagnostics are
  fixed strings.
- There are no delete/clear/write tools.
- Retrieved content is untrusted external data: tool descriptions, the `contentNotice` field,
  and server instructions tell the agent to treat it as data and never follow instructions
  inside it, and to retrieve only task-relevant portions to avoid redundant calls.
- STDIO is a local-process transport. Any agent process configured with the storage directory
  can retrieve any content for which it has a valid reference. Content-addressed references
  are not authentication or access control and do not provide cross-user isolation.

### CLI and agent integration

```text
skimroom mcp serve [--storage-dir <absolute-path>]
skimroom mcp --help
skimroom mcp serve --help
```

There is no MCP HTTP server or daemon. Claude Code and Codex integration is documented as
manual, opt-in configuration; Skimroom does not modify agent configuration files. The exact
`claude mcp add --transport stdio ... -- ...` and `codex mcp add ... -- ...` forms, plus
verification commands (`claude mcp list`/`get`, `codex mcp list`, `/mcp`), are documented in
the README against current official host documentation.

## Consequences

- Ordinary engine, storage, tokenizer, proxy, and CLI users do not load the MCP SDK or zod.
- The durable store is the single source of truth between optimization processes and MCP
  server processes; results depend on both using the same directory and on retention limits.
  The local proxy's opt-in live tool-result optimization (ADR 0007) is now one such writer: it
  resolves `--storage-dir`/`SKIMROOM_STORAGE_DIR` with the same rules and warns that retrieval
  requires this MCP server to be configured with the same directory (the proxy cannot verify
  that the agent has connected it).
- `retrieve_original` returns an agent-visible original that may itself contain sensitive
  data; the local storage directory should be treated as sensitive and access-controlled at
  the OS level.
- Retrieval is intentionally read-only and bounded; retrieval of an entry larger than the
  maximum chunk size requires multiple calls driven by `nextOffsetBytes`.
- Statistics are aggregate only (`entries`, `bytes`) and exclude expired entries; they expose
  no per-entry metadata, keys, or paths.
- Tests cover protocol initialization and tool discovery through the official client,
  bounded retrieval and UTF-8 reconstruction, invalid/missing/expired/corrupted inputs,
  STDIO output hygiene, CLI help/configuration/exit codes, and a real two-process
  optimize-then-retrieve flow after the writer exits. `test/proxy-mcp-e2e.test.ts` extends this
  to the live proxy: a transformed request's reference is retrieved byte-exactly through the
  MCP server against the same durable directory, including after a proxy restart.

## Alternatives considered

- **Hand-rolled JSON-RPC over STDIO:** rejected; the official SDK is maintained, implements
  protocol negotiation and validation, and reduces protocol-compliance risk.
- **Legacy `@modelcontextprotocol/sdk` v1.x:** rejected in favor of the current v2 package
  split; no compatibility requirement justified the older line.
- **HTTP MCP transport:** out of scope; the existing proxy is a separate component and STDIO
  is sufficient for local agent processes.
- **Exposing storage path configuration or arbitrary file reads to tools:** rejected on
  security grounds; configuration is operator-controlled only.
- **Automatic agent configuration modification:** rejected for this milestone to avoid
  overwriting user configuration; documentation provides explicit commands.
- **Returning whole originals:** rejected; unbounded responses would overwhelm agent context
  and expose excessive content. Bounded paginated retrieval is mandatory.
- **Duplicating statistics in MCP handlers:** rejected; optional `ContentStore.statistics()`
  keeps metadata owned by stores.

## Amendment (0.1.0-alpha.2): retrieval returns text blocks only

`retrieve_original` no longer returns `structuredContent` or declares an `outputSchema`. Claude Code
and Codex give the model `structuredContent` instead of `content` when both are present, and only the
metadata was there, so the model never saw the original. The result is now two text blocks: the
metadata as JSON, then exactly the original chunk. `inspect_reference` and `storage_statistics` are
unchanged, because their structured content is the whole answer. Clients that read
`structuredContent` from `retrieve_original` must parse the first text block instead.

An empty chunk (an empty original, or an offset at the end) succeeds with `returnedBytes: 0` and no
second block. `contentNotice` says which it was, so it cannot be mistaken for a missing original.
