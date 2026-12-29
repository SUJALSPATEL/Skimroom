# Changes since 0.1.0-alpha.2

Not released yet. Move these notes to `CHANGELOG.md`, and to its copy in `website/content`, when the next
version is published.

## Added

- **Five opt-in strategies** for `--tool-result-strategies`: `search-grouping`, `line-numbers`,
  `json-table`, `terminal-output` and `repeat-reference`. The defaults are unchanged, and the proxy
  still only observes unless optimization is switched on (ADR 0014).
- **Comparison and quality benchmarks:** `benchmark/competitive` and `benchmark/quality`.

## Changed

- With optimization switched on, tool results that are lists of text blocks are now optimized too, not
  only plain strings.
- The notice in front of a shortened output is one line and costs about a quarter fewer tokens.
- An original is no longer written to disk again for every request that contains it.

## Fixed

- Coloured terminal output was always skipped, because its colour codes counted as binary data.
- An original that `retrieve_original` returned through a Codex Code Mode script is not shortened again.
- When storage stopped accepting writes in the middle of a session, outputs that had already been sent in
  short form were sent in full again although their originals could still be read. That changed earlier
  messages and invalidated the provider's prompt cache.
