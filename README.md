# Skimroom

Skimroom is a local-first optimization runtime for the context that AI agents and applications
send to LLM providers. Its job is to reduce avoidable LLM-visible input without changing what
the content means, and to report measurements instead of claims.

Skimroom is at an early stage. The current release implements the core optimization engine and
one strategy. The proxy, SDK, MCP server, dashboard, and agent wrappers described in
[ARCHITECTURE.md](ARCHITECTURE.md) are planned and are **not** available yet.

## What works today

- A typed optimization engine with an extensible strategy interface.
- `json-compaction`: removes insignificant whitespace from JSON. Values are preserved exactly
  as the JSON parser and serializer represent them. The transform is lossless in JSON
  semantics but is **not** byte-for-byte reversible, and the metadata says so.
- Accurate UTF-8 byte statistics for every call.
- An optional token-estimation interface. No tokenizer ships by default, because byte
  reductions are not token reductions and a tokenizer should be chosen with evidence.
- A minimal `skimroom` executable that prints version and help.

## Requirements

- Node.js 22 LTS or 24 LTS.

## Install

```bash
npm install skimroom
```

The package is not yet published to the public registry.

## Library usage

```ts
import { optimize } from "skimroom";

const result = await optimize({
  content: '{\n  "id": 1,\n  "tags": ["a", "b"]\n}',
  contentType: "json",
});

console.log(result.optimizedContent); // {"id":1,"tags":["a","b"]}
console.log(result.changed); // true
console.log(result.statistics.bytesSaved); // number of UTF-8 bytes saved
console.log(result.appliedStrategies); // [{ name: "json-compaction", version: "1.0.0", notes: [...] }]
```

What the engine guarantees:

- Content type is always declared by the caller. Skimroom never guesses.
- Invalid input is never rewritten. Malformed JSON is returned unchanged with an
  `invalid-content` skip reason.
- If compaction does not save space, the original content is returned.
- A strategy failure cannot break your pipeline: it becomes a warning on the result.
- Byte counts are measured from the actual strings, so they cannot drift from the payload.

What it does not claim:

- Byte reduction is not token reduction. Supply a `tokenEstimator` if you want token counts,
  and treat them as estimates.
- JSON compaction is not reversible; original whitespace is not recoverable.

## CLI

```bash
skimroom --version
skimroom --help
```

No other commands are implemented yet.

## Development

```bash
npm ci
npm run typecheck   # tsc --noEmit over src and test
npm run lint        # ESLint (type-aware)
npm run format:check
npm test            # Vitest
npm run build       # emit dist/
npm run check       # all of the above
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for project layout and conventions, and
[ARCHITECTURE.md](ARCHITECTURE.md) for the architecture and its decision records.

## License

MIT
