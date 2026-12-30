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
  the provider's cache from that point on. "When storage fails" below has the details.
- No live model has been tested with these formats. The evaluation shows that information is present or
  can be retrieved, not that a model answers equally well.

### When storage fails

An output is only shortened with a reference if its original can be retrieved at that moment.
Otherwise it is sent in full. Neither case changes what the text says, only its form.

| Situation                                                | What the next requests contain                                 |
| -------------------------------------------------------- | -------------------------------------------------------------- |
| Writes fail, the original can still be read              | The same text as before. The write is tried again after 60 s   |
| Writes fail for a new output                             | Full text, then the short form once writes work: one change    |
| Writes fail and the original is lost, damaged or expired | Full text (one change), then the short form again (second one) |
| Writes work and the original is lost                     | The same text. The original is saved again from the request    |

- **Each output can change once per recovery.** Storage that fails again and again can therefore cause
  a change in many requests. Every change costs one cache write for the messages after it.
- **A damaged original** goes unnoticed until someone reads it or it is written again, which happens 5
  to 10 minutes after its last full write if the agent still sends it. A retrieval in that time fails
  with `integrity`, never with wrong content. It also removes the damaged copy, so the agent's next
  request saves the original again (if at least a second has passed) and the retrieval then works. If
  the agent no longer sends the output, the original stays lost.
- **A full store** that another process writes to can evict an original whose own rewrites fail. Its
  reference then fails until the next request, which contains the full text.
- **A lock that stays busy** costs up to 5 s for each original that is due, one after the other. Large
  sessions can wait for minutes. This was already so before originals were read back. A damaged original
  can wait twice, up to about 10 s, because removing the damaged copy needs the lock too.

## Alternatives considered

- **Never shortening an output that was once sent in full:** avoids the change after a recovery, but
  cost more in simulated sessions with short outages.

- **Summaries by a local model:** rejected for now, because of its size and because a summary can lose
  facts silently.
- **Removing function bodies from source code, or sampling rows:** both save more, but the model would
  have to notice that something is missing.
- **Less context in diffs, lock-file hunks and code outlines:** measured in `experiments/code-search`,
  not adopted.
