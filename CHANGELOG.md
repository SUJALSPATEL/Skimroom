# Changelog

## Unreleased

### Added

- **Five opt-in strategies** for `--tool-result-strategies`: `search-grouping`, `line-numbers`,
  `json-table`, `terminal-output` and `repeat-reference`. The defaults are unchanged, and the proxy
  still only observes unless optimization is switched on (ADR 0014).
- **Comparison and quality benchmarks:** `benchmark/competitive` and `benchmark/quality`.

### Changed

- With optimization switched on, tool results that are lists of text blocks are now optimized too, not
  only plain strings.
- The notice in front of a shortened output is one line and costs about a quarter fewer tokens.
- An original is no longer written to disk again for every request that contains it.

### Fixed

- Coloured terminal output was always skipped, because its colour codes counted as binary data.
- An original that `retrieve_original` returned through a Codex Code Mode script is not shortened again.

## 0.1.0-alpha.2

### Fixed

- **Retrieving originals:** `retrieve_original` now returns the original text to the agent's model. In
  alpha.1, Claude Code and Codex showed the model only the metadata (sizes and offsets), so it could
  not read back a log that had been shortened.
- **JSON compaction** now removes only insignificant whitespace. In alpha.1, when optimization was
  switched on, it could drop duplicate keys, change how numbers were written, and reorder keys that
  look like integers.
- **The rest of an optimized request** is now forwarded byte-for-byte. In alpha.1, optimizing one tool
  result rewrote the whole request, which could change other JSON in it in the same ways.
- **Durable storage:** recovering after a process crashed while holding the store's lock no longer
  loses writes that had already been acknowledged. A damaged or missing index no
  longer loses the other originals, and `prune()` no longer deletes originals after such damage.
- **Corrupt copies:** storing content again now repairs a corrupt stored copy instead of reporting it
  as already stored.
- **Files in use on Windows:** a save that cannot replace a file because another process has it open is
  retried for up to about 2 seconds instead of a few tenths of a second. If it still fails, the log is
  forwarded unchanged.
- **Empty originals:** `retrieve_original` says that an original is empty instead of returning an
  empty text block.

### Changed

- `retrieve_original` no longer returns `structuredContent`. It returns two text blocks: the metadata
  as JSON, then exactly the original text. Clients that read `structuredContent` must parse the first
  block instead.
- One very large integer in a request no longer turns off optimization for the whole request.
- Compact JSON with `\uXXXX` escapes is no longer shortened, because that meant rewriting its text.
- `prune()` can report `preservedBlobs`: originals it kept because the index was damaged.
- New `ContentExpiryUnknownError`: an original whose expiry cannot be established is refused instead of
  served. If the index and its backup are both damaged, that applies to every original stored until
  then.
- `put()` reports `deduplicated: false` when it replaced a missing or corrupt copy.
- Writes to the durable store take a few milliseconds longer, because a second copy of the index is
  kept. Both copies have a checksum.
- `skimroom doctor` reports whether a store still has to be upgraded, or was written by a newer version.
- `ttlMs: Infinity` means no expiry in the durable store too, instead of storing an original that could
  not be retrieved. A `ttlMs` that is not a number, including `null`, is rejected.

### Upgrading

- **Close every process that runs 0.1.0-alpha.1** before you use a storage directory with this version.
  The first original that this version stores or returns upgrades the store and locks alpha.1 out. An
  alpha.1 process that is still running then forwards logs unshortened and cannot retrieve originals
  until it is restarted with this version. Stored originals and their expiries are kept.
- A store cannot go back to 0.1.0-alpha.1 afterwards.
- `skimroom doctor` warns while a store is not upgraded.

## 0.1.0-alpha.1

First public release, published under the `alpha` dist-tag. Interfaces, options, and stored data
formats may change between alpha versions.

### Included

- **CLI wrappers** for Claude Code, Codex, and Gemini CLI (`skimroom wrap`). Each runs one agent
  session behind a loopback proxy and leaves the agent's own configuration untouched.
- **Local proxy** for the Anthropic Messages, OpenAI Responses, and Gemini APIs. It is observe-only
  unless you pass `--optimize-tool-results`.
- **Opt-in optimization** of large tool results: `json-compaction`, and `log-compaction`, which
  keeps the exact original for retrieval.
- **SDK** (`skimroom`), **MCP server** (`skimroom/mcp`, `skimroom mcp serve`), and an optional
  OpenAI-compatible token estimator (`skimroom/tokenizers/openai`).
- **Local dashboard** (`skimroom dashboard`) and read-only diagnostics (`skimroom doctor`).

### Known issues

- **Optimization can alter JSON.** With `--optimize-tool-results`, JSON tool results can lose duplicate
  keys, have numbers rewritten (`1.50` becomes `1.5`, and very long decimals lose digits), and have
  integer-like keys reordered. The same can happen to other JSON in a request whenever any tool
  result in it is optimized, including a log. SDK calls to `optimize` with `contentType: "json"` are
  affected too. Leave optimization off on this version; it is off by default in the proxy and the
  wrappers.
- **`retrieve_original` does not show the original to the model** in Claude Code and Codex, which pass
  on only its metadata. The original is still intact in the storage directory.

### Known limitations

- **Claude Code** needs an API key, bearer token, or `apiKeyHelper`. A Claude subscription login is
  refused.
- **Codex** needs an OpenAI API key. A ChatGPT sign-in is passed through unchanged, but the live API
  rejected it when tested (401, missing scope `api.responses.write`). Code Mode was tested with Codex CLI
  0.172.0 on Windows against a mock API only, and the test read the original back through its own MCP
  client, not through the model.
- **Gemini CLI** supports `GEMINI_API_KEY` only, not Google sign-in, Vertex AI, or Gemini Code
  Assist, and has not been tested with a real Gemini CLI.
- In observe-only mode, `wrap claude` and `wrap gemini` reject `--storage-dir`. Set
  `SKIMROOM_STORAGE_DIR` instead.
- **Dashboard activity** appears only for wrapped sessions that have a storage directory.
  `skimroom proxy start` does not record activity yet.
- The dashboard's activity journal has no cross-process lock, so sessions that rotate it at the same
  moment can lose events.
- `skimroom dashboard stop` identifies the background process by PID. If that PID was reused after
  a crash, it could signal an unrelated process.
- Savings are reported in bytes. Nothing is claimed about tokens or cost.
- Durable storage is plain, unencrypted files on the local disk.
