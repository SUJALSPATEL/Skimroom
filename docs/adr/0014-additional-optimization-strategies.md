# ADR 0014: Additional opt-in strategies and competition between them

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Version 0.1.0-alpha.2 has two live strategies: whitespace removal in JSON and the collapsing of
repeated log lines. Most tool output in coding sessions is neither. A comparison with Headroom 0.46.0
showed large differences on lists of JSON records, test runs and search results.

## Decision

### Strategies

Five strategies are added. None is on by default; each is selected by name with
`--tool-result-strategies`.

| Name               | Fidelity   | What it does                                                                  |
| ------------------ | ---------- | ----------------------------------------------------------------------------- |
| `search-grouping`  | Lossless   | States the path of search hits, or the folder of listed files, once per group |
| `line-numbers`     | Lossless   | Keeps every tenth line number of a file listing                               |
| `json-table`       | Reversible | Writes lists of similar JSON objects as tables that state the keys once       |
| `terminal-output`  | Reversible | Omits passing tests and progress lines; keeps failures, warnings and totals   |
| `repeat-reference` | Reversible | Replaces text that an earlier output of the same request already shows        |

- _Lossless_ means that the exact original can be rebuilt from the delivered text; the strategy
  rebuilds and compares it before it returns.
- _Reversible_ means that the exact original is retained first and can be read with
  `retrieve_original`. If it cannot be retained, the strategy is not applied.
- There is no strategy that drops information without a way back.

### Selection

`src/strategies/registry.ts` lists all strategies that work on one text. Every enabled one that accepts
the content type is tried without storing anything, and the smallest **delivered** text wins, notice
included. A reversible result must be at least 5% smaller than the best lossless one. If retention
fails, the best lossless result is used. Provider adapters only find texts; they have no copy of any
algorithm.

`repeat-reference` needs the whole request, so it runs beside the registry. It refers only to text that
was delivered unmodified earlier in the same request.

### Rules that keep results safe

- **`terminal-output` needs proof.** Passing tests are omitted only if their number matches the totals
  that the runner printed. Text that tests print is not a result. When in doubt, a line stays.
- **`json-table` reads its own table back** with a separate decoder and compares every value as it was
  written, so `1.10` and 20-digit numbers stay exact. Only the order of keys in an object may change.
- **Retrieved originals are never shortened again,** including the second text block of
  `retrieve_original` and scripts in Codex Code Mode that call it.
- **Earlier messages stay the same** when a conversation grows, because decisions depend only on
  earlier content. Provider prompt caches rely on this.

### Eligible shapes (amends ADR 0007, 0010 and 0012)

Lists of text blocks are now eligible, not only plain strings. Each text block is judged on its own.

- **Anthropic:** `text` blocks. Images, documents and blocks with citations or unknown fields are kept.
- **OpenAI:** `function_call_output` arrays that consist only of `input_text` blocks.
- **Gemini:** `response.output`, text in `response.content[]`, and `parts[]` that are exactly `{ text }`.

Failed results are still never changed. Colour codes no longer make an output count as binary; other
escape sequences still do. Both changes also apply to the two default strategies once optimization is
switched on.

## Consequences

- Observe-only stays the default, and the default strategy list is unchanged.
- Trying several strategies costs time: about 0.4 s for a repeated 2 MB request with 150 results,
  against about 0.07 s with the defaults.
- An original is written again at most every five minutes, not on every request that contains it.
- Text that was already sent stays the same while its original can be read, even if new writes fail. It
  changes once if an original is lost and cannot be saved again, if one that could not be saved at first
  is saved later, or if strategies are switched on in the middle of a session. Each change invalidates
  the provider's cache from that point on.
- No live model has been tested with these formats. The evaluation shows that information is present or
  can be retrieved, not that a model answers equally well.

## Alternatives considered

- **Summaries by a local model:** rejected for now, because of its size and because a summary can lose
  facts silently.
- **Removing function bodies from source code, or sampling rows:** both save more, but the model would
  have to notice that something is missing.
- **Less context in diffs, lock-file hunks and code outlines:** measured in `experiments/code-search`,
  not adopted.
