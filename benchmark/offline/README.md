# Offline evaluation

Compares three configurations without a provider, a key or any cost:

- **A:** no Skimroom
- **B:** the lossless strategies
- **C:** every strategy, with storage and `skimroom mcp serve`

```sh
npx tsx benchmark/offline/run.ts --out <folder outside the repository>
```

It uses the real proxy, storage and MCP server, and a fake provider on this computer. Each part runs in
its own process with `local-only.mjs`, which ends the process at the first attempt to reach another
computer. No key or token from the environment is passed on.

| File           | What it checks                                                                             |
| -------------- | ------------------------------------------------------------------------------------------ |
| `formats.ts`   | 40 questions about 20 outputs, a store that cannot save, content that must stay untouched  |
| `retrieval.ts` | An original from the first request to its retrieval, and every way that can fail           |
| `cache.ts`     | Whether text that was already sent stays the same when storage fails or the proxy restarts |
| `usage.ts`     | Reading and pricing the usage that the Anthropic API reports; tested with made-up records  |

## What it does not show

- **No model takes part.** A fixed reader answers the questions. The result says that the information is
  there or can be retrieved, not that a model understands the format or asks for the original.
- Tokens are estimates (o200k_base), and session costs are simulated.
- The held-out sets are not used.
