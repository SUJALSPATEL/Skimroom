# Skimroom

Skimroom is a local-first optimization runtime for the context that AI agents and applications
send to LLM providers. Its job is to reduce avoidable LLM-visible input without changing what
the content means, and to report measurements instead of claims.

Skimroom is at an early stage. The current release implements the core optimization engine, two
strategies, and reversible retention of original content. The proxy, MCP server, dashboard,
framework middleware, and agent wrappers described in [ARCHITECTURE.md](ARCHITECTURE.md) are
planned and are **not** available yet.

## What works today

- A typed, asynchronous optimization engine with an extensible strategy interface.
- `json-compaction`: removes insignificant whitespace from JSON. Values are preserved exactly
  as the JSON parser and serializer represent them. The transform is lossless in JSON
  semantics but is **not** byte-for-byte reversible, and the metadata says so.
- `log-compaction`: collapses runs of structurally identical log lines (it masks volatile
  ids/timings, keeps the first and last line of each run, and never touches diagnostic lines).
  It is reversible: the original is retained and retrievable.
- Content-addressed retention of original content behind opaque `skimroom://v1/<sha256>`
  references, with in-memory storage (LRU + TTL), integrity checks, and typed retrieval errors.
- `createSkimroom`: a convenience API that optimizes and retrieves originals from one instance.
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

### JSON compaction (lossless in JSON semantics)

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

### Reversible log compaction (original retained)

Reversible strategies need a content store. `createSkimroom` wires one up for you:

```ts
import { createSkimroom, InMemoryContentStore } from "skimroom";

const skim = createSkimroom({ storage: new InMemoryContentStore() });
const result = await skim.optimize({ content: bigLog, contentType: "log" });

console.log(result.statistics.bytesSaved); // bytes saved in the emitted text
console.log(result.originalRetained); // true — the full original is retrievable
if (result.originalReference) {
  const { content } = await skim.retrieveOriginal(result.originalReference);
  // `content` is byte-for-byte the original log
}
```

If no store is configured, reversible strategies are **skipped** (with a `storage-unavailable`
skip reason) rather than allowed to discard information. `options.retainOriginal: true` keeps
the exact input even when no strategy requires it.

### Retrieval errors

`retrieveOriginal` throws `OriginalRetrievalError` with a stable `code`:
`invalid-reference`, `not-found`, `expired`, `integrity`, or `storage-failure`. Expiry and
eviction are real; handle them rather than assuming the original is always present.

What the engine guarantees:

- Content type is always declared by the caller. Skimroom never guesses.
- Invalid input is never rewritten. Malformed JSON is returned unchanged with an
  `invalid-content` skip reason.
- If compaction does not save space, the original content is returned. Log compaction refuses
  to change content when collapsing would not be smaller.
- A strategy failure cannot break your pipeline: it becomes a warning on the result.
- A lossy strategy never runs unless it can retain what it drops; a failed retention does not
  discard content.
- Byte counts are measured from the actual strings, so they cannot drift from the payload.

What it does not claim:

- Byte reduction is not token reduction. Supply a `tokenEstimator` if you want token counts,
  and treat them as estimates.
- JSON compaction is not reversible; original whitespace is not recoverable. Strategies that
  are reversible say so in their metadata, and their originals are retained.
- The built-in store is in-memory and process-local. Original content does not survive process
  exit or TTL/LRU eviction. Durable stores are planned.

## CLI

```bash
skimroom --version
skimroom --help
```

No other commands are implemented yet.

## Development

```bash
npm ci
npm run typecheck   # tsc --noEmit over src, test, and benchmark
npm run lint        # ESLint (type-aware)
npm run format:check
npm test            # Vitest
npm run benchmark   # byte-reduction benchmark (no token claims)
npm run build       # emit dist/
npm run check       # all of the above except benchmark
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for project layout and conventions, and
[ARCHITECTURE.md](ARCHITECTURE.md) for the architecture and its decision records.

## License

MIT
