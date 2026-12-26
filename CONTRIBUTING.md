# Contributing

Skimroom is a TypeScript/Node.js project. The runtime decision and its trade-offs are recorded
in [docs/adr/0001-typescript-first-runtime.md](docs/adr/0001-typescript-first-runtime.md).

## Setup

- Node.js 22 LTS or 24 LTS.
- npm (the repository uses a committed `package-lock.json`; do not switch package managers).

```bash
npm ci
npm run check
```

`npm run check` runs type checking, lint, the formatting check, tests, and the build in one
pass. CI runs the same steps, plus the package smoke and consumer tests, on Node 22
and 24 across Ubuntu, Windows, and macOS.

## Project layout

```text
src/
  index.ts              public exports (loads no tokenizer code)
  cli.ts                skimroom executable
  skimroom.ts           createSkimroom convenience API
  types.ts              public contracts
  engine/
    engine.ts           strategy selection, execution, retention, token measurement
    statistics.ts       byte/character helpers
  storage/              content stores and retrieval
  strategies/
    strategy.ts         OptimizationStrategy interface
    json-compaction.ts  whitespace-only JSON strategy
    log-compaction.ts   reversible log strategy
  tokenizers/
    openai.ts           optional OpenAI-compatible estimator (separate export)
  agents/               Claude Code, Codex, and Gemini CLI wrappers
  dashboard/            local read-only dashboard, API, and static assets
  doctor.ts             read-only diagnostics
  mcp/                  read-only MCP server (separate export)
  providers/            Anthropic, OpenAI, and Gemini adapters and transformers
  proxy/                loopback proxy and transformation pipeline
test/                   Vitest suites, mirroring src/
benchmark/              byte, token, tokenizer, and storage benchmarks with fixtures + harness
docs/adr/               architecture decision records
docs/benchmarks.md      benchmark methodology and measured results
```

Directories are added when they contain real modules. Do not add placeholder files for planned
features.

## Conventions

- **Strict TypeScript.** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and
  `verbatimModuleSyntax` are on. Use `import type` for type-only imports and `.js` extensions in
  relative imports (NodeNext resolution).
- **ESM only.** The package is `"type": "module"`.
- **No runtime dependencies without a measured reason.** Prefer Node.js built-ins. The optional
  `gpt-tokenizer` peer dependency is loaded only through `skimroom/tokenizers/openai`; the root
  import must stay free of tokenizer code.
- **The engine stays interface-agnostic.** It must not import CLI, HTTP, provider, or storage
  code. Interfaces call the engine; they never reimplement it. Provider token counting is never
  performed by the core; remote provider integrations, if ever added, must be opt-in and
  separate.
- **Strategies are pure.** A strategy receives a string and returns a new string or an
  `unchanged` outcome with a reason. It does not measure bytes, estimate tokens, log, or throw
  for ordinary ineligibility.
- **Measurements belong to the engine.** Statistics are computed from the actual output, not
  reported by strategies. Estimator failures are contained as warnings; token savings are
  signed and never clamped.
- **Be precise in claims.** Do not describe a transform as reversible or lossless unless it is,
  and do not convert byte savings into token or cost savings. Token counts are plain-text counts
  for a named tokenizer/encoding unless stated otherwise, never full API-request token counts
  and never comparable across tokenizers. No provider pricing or monetary claims.

## Adding a strategy

1. Implement `OptimizationStrategy` with accurate metadata: `name`, `version`, `description`,
   `supportedContentTypes`, `lossless`, `reversible`, `qualities`.
2. Return `unchanged` with a specific `SkipReasonCode` when content is invalid or the transform
   would not help.
3. Add the strategy to `builtinStrategies` in `src/index.ts` in a deliberate order.
4. Add fixtures and edge-case tests under `test/`. Cover invalid input, no-benefit input,
   Unicode, and large input.
5. If the strategy introduces a new content type, extend `CONTENT_TYPES` and the
   `ContentType` union in `src/types.ts` in the same change.

## Tests

Tests live in `test/` and use Vitest. `npm test` runs them once; `npm run test:watch` runs them
in watch mode. Add tests only for behavior that exists.

## Commits

Use Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`, `ci:`). Keep each commit
coherent and validated: it should leave `npm run check` green.
