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
pass. CI runs the same steps on Node 22 and Node 24.

## Project layout

```text
src/
  index.ts              public exports
  cli.ts                skimroom executable
  types.ts              public contracts
  engine/
    engine.ts           strategy selection, execution, measurement
    statistics.ts       byte/character helpers
  strategies/
    strategy.ts         OptimizationStrategy interface
    json-compaction.ts  first strategy
test/                   Vitest suites, mirroring src/
docs/adr/               architecture decision records
```

Directories are added when they contain real modules. Do not add placeholder files for planned
features.

## Conventions

- **Strict TypeScript.** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and
  `verbatimModuleSyntax` are on. Use `import type` for type-only imports and `.js` extensions in
  relative imports (NodeNext resolution).
- **ESM only.** The package is `"type": "module"`.
- **No runtime dependencies without a measured reason.** Prefer Node.js built-ins.
- **The engine stays interface-agnostic.** It must not import CLI, HTTP, provider, or storage
  code. Interfaces call the engine; they never reimplement it.
- **Strategies are pure.** A strategy receives a string and returns a new string or an
  `unchanged` outcome with a reason. It does not measure bytes, estimate tokens, log, or throw
  for ordinary ineligibility.
- **Measurements belong to the engine.** Statistics are computed from the actual output, not
  reported by strategies.
- **Be precise in claims.** Do not describe a transform as reversible or lossless unless it is,
  and do not convert byte savings into token or cost savings.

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
