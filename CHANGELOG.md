# Changelog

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

### Known limitations

- **Claude Code** needs an API key, bearer token, or `apiKeyHelper`. A Claude subscription login is
  refused.
- **Codex** needs an OpenAI API key. A ChatGPT sign-in is passed through unchanged, but the live API
  rejected it when tested (401, missing scope `api.responses.write`). The full Code Mode cycle was tested with Codex CLI 0.172.0 on Windows against a mock
  API only.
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
