# Skimroom Benchmarks

This document records the benchmark methodology and the measured results available in the
repository. Every number here comes from a run of a committed benchmark script on the listed
machine. Timings are specific to that machine, operating system, filesystem, and Node.js build;
they are not portable performance guarantees.

Skimroom reports **bytes** and **tokens** separately. Byte reduction is not token reduction, and
none of the benchmarks below report monetary savings or use provider pricing.

## Benchmark inventory

| Script                                   | Command                                                           | What it measures                                                       |
| ---------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `benchmark/reversible.bench.ts`          | `npm run benchmark`                                               | Byte reduction and in-memory/durable storage latency and dedup         |
| `benchmark/optimization.bench.ts`        | `npx tsx benchmark/optimization.bench.ts [--model \| --encoding]` | Per-fixture bytes, tokens, latency, retrieval cost, correctness        |
| `benchmark/tokenizer.bench.ts`           | `npx tsx benchmark/tokenizer.bench.ts [--passes 10]`              | Cold init, warm throughput, large inputs, per-encoding speed, overhead |
| `benchmark/storage-scalability.bench.ts` | `npx tsx benchmark/storage-scalability.bench.ts`                  | Durable store latency and footprint at 100 / 1,000 / 10,000 entries    |
| `benchmark/competitive/run.ts`           | See `benchmark/competitive/results/SCOREBOARD.md`                 | Comparison with Headroom on a frozen synthetic corpus                  |
| `benchmark/quality/evaluate.ts`          | See `benchmark/quality/README.md`                                 | Whether exact questions can still be answered from the output          |
| `benchmark/tool-result.bench.ts`         | `npx tsx benchmark/tool-result.bench.ts`                          | Live tool-result threshold outcomes on representative tool payloads    |

`npm run check` runs typecheck, lint, format check, tests, and build — not benchmarks. Each
benchmark is a plain TypeScript script executed with the development-only `tsx` runner.

## Comparison with Headroom 0.46.0

Full tables, versions and settings:
[`benchmark/competitive/results/SCOREBOARD.md`](../benchmark/competitive/results/SCOREBOARD.md).
Whole-request reduction in **estimated** tokens (`gpt-tokenizer`, o200k_base) on synthetic data. No
provider was called. "Skimroom" is all strategies together; that is **not the default**.

| Workload                       | 0.1.0-alpha.2 | Skimroom lossless | Skimroom | Headroom default |
| ------------------------------ | ------------: | ----------------: | -------: | ---------------: |
| JSON, pretty                   |         30.2% |             30.2% |    50.3% |            46.1% |
| JSON, minified and NDJSON      |          0.0% |              0.0% |    30.8% |            23.3% |
| Terminal output, corpus v1     |          3.2% |              0.0% |    22.5% |            34.0% |
| Terminal output, corpus v2     |          3.2% |              0.0% |    37.5% |            34.6% |
| Coding                         |          0.0% |              7.5% |     7.5% |             1.0% |
| Search results                 |          2.1% |             24.4% |    28.2% |            20.1% |
| JSON and logs, with repeats    |         12.0% |             12.0% |    42.9% |            40.1% |
| JSON and logs, without repeats |          9.4% |              9.4% |    26.5% |            26.0% |
| Coding sessions                |          0.0% |             13.4% |    20.9% |             6.2% |
| Operations sessions            |         13.9% |             14.3% |    42.8% |            43.6% |

Read these numbers with care:

- **Headroom saves far more on server logs** (74% and 92%, Skimroom 0%), eslint reports, compiler errors
  and plain source code. It drops lines or function bodies there; Skimroom does not.
- **Corpus version 2 was made after a strategy had been measured.** Five test runs of version 1 count
  skipped tests as passed, which real runners do not do.
- **Coding results are flattered.** Listings in the corpus pad their line numbers. On the unpadded form
  that current clients send, the saving on listings is 7.6% instead of 20.9%.
- **Headroom left all Gemini requests unchanged.** On Anthropic and OpenAI requests alone it is ahead on
  mixed JSON and logs. It also protects some tool names of Claude Code, which was not tested.
- The strategies were developed on this corpus. The held-out set below was not used for that.

## Information kept after optimization

`benchmark/quality` asks exact questions (values, counts, failures, line numbers) about the delivered
text. On 622 held-out outputs with 33,097 questions there was no wrong answer and no silent loss. Some
answers need `retrieve_original`, and every retained original was returned byte for byte. This does not
show that a model answers equally well; no live model was tested.

## Optimization benchmark

### Dataset

`benchmark/fixtures.ts` defines 23 deterministic, synthetically generated fixtures — 11 JSON and
12 log — built to cover multiple repetition patterns and realistic field distributions rather
than only artificially repetitive content. Generation uses seeded pseudo-random numbers, so
content, byte counts, and token counts are identical across runs and machines.

| Fixture                     | Content                                                                                                    | Expect                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `json/pretty-nested`        | Pretty-printed request payload with nested objects and a small repeated rate-limit window                  | changed                               |
| `json/large-array`          | Pretty-printed array of 240 user records                                                                   | changed                               |
| `json/repeated-records`     | Pretty-printed records sharing a shape with varied fields and values                                       | changed                               |
| `json/repeated-keys`        | Array of 150 small objects with identical keys                                                             | changed                               |
| `json/nested-deep`          | Deeply nested object with a leaf array of 30 entries                                                       | changed                               |
| `json/unicode`              | Pretty-printed multilingual strings and emoji keys                                                         | changed                               |
| `json/unicode-escaped`      | Compact JSON written with `\uXXXX` escapes for non-ASCII characters                                        | unchanged (`no-optimization-benefit`) |
| `json/escapes`              | Pretty-printed JSON full of escaped quotes, backslashes, tabs, newlines                                    | changed                               |
| `json/compact`              | Already-compact JSON                                                                                       | unchanged (`no-optimization-benefit`) |
| `json/no-benefit`           | Small compact JSON object                                                                                  | unchanged (`no-optimization-benefit`) |
| `json/tiny-array`           | Three-element array                                                                                        | changed                               |
| `log/low-repetition`        | 450 varied HTTP access lines with mixed statuses and interleaved 500 stack traces                          | unchanged                             |
| `log/highly-repetitive`     | 3,000-line polling burst followed by warnings and a short tail                                             | changed (retained)                    |
| `log/structured-json`       | 400 newline-delimited JSON access records with mixed statuses, severities, and stack traces                | unchanged                             |
| `log/stack-traces`          | 300 access lines with interleaved multi-line JavaScript stack traces                                       | unchanged                             |
| `log/crlf`                  | 150-line polling burst with CRLF line endings                                                              | changed (retained)                    |
| `log/multiline-stack-trace` | 200 repetitive billing lines followed by a Python traceback                                                | unchanged                             |
| `log/diagnostic-fields`     | Repetitive activity runs separated by warnings, errors, failure statuses, and failure HTTP lines           | changed (retained)                    |
| `log/numeric-differences`   | Counters that vary per line                                                                                | unchanged                             |
| `log/volatile-fields`       | Repeated lines differing in timestamp, `request_id`, latency, address; then differing `user_id`/`order_id` | changed (retained)                    |
| `log/large-tool-output`     | Test-runner output for 60 files (840 test results, interleaved failures with assertions)                   | changed (retained)                    |
| `log/short`                 | Three-line startup log where a marker would cost more than it saves                                        | unchanged (`no-optimization-benefit`) |
| `log/json-mixed-statuses`   | JSON-formatted HTTP access log spanning 200–503                                                            | unchanged                             |

The "unchanged" fixtures are deliberately included: a benchmark that only shows wins hides false
savings and dropped information.

### Methodology

`benchmark/harness.ts` runs each fixture through the engine and enforces correctness as a hard
gate. A correctness failure throws `BenchmarkCorrectnessError` and aborts the run with a non-zero
exit; performance numbers are never reported from a failed run. Per fixture the harness checks:

- **JSON semantics:** for changed JSON fixtures, `JSON.parse(optimized)` deep-equals
  `JSON.parse(original)`.
- **Log retrieval:** for changed log fixtures, the original was retained (`originalRetained`),
  a reference exists, and the retrieved content is byte-for-byte identical to the original.
- **Preserved lines:** where a fixture declares `preservedPatterns`, every original line matched
  by a pattern must appear verbatim in the optimized output with the same occurrence count
  (warnings, errors, failure statuses, assertion failures, boundary ids). A different line that
  merely matches the pattern does not satisfy the check.
- **Unchanged contract:** fixtures expected to be unchanged must have `changed === false`, zero
  byte and token savings, no retention, and the expected skip reason where one is declared.
- **No false token savings:** the token estimate's original/optimized counts must equal the
  estimator's counts on the actual strings, the scope must be `plain-text`, bytes are consistent
  with UTF-8 lengths, and the signed token delta equals `originalTokens - optimizedTokens`.
- **Determinism:** optimization runs more than once and must produce identical
  `optimizedContent` (as well as the same `changed` flag and measurements) on the same fixture.

Timing and token accounting:

- Each fixture is run once untimed as a warm-up, then `--repetitions` timed passes (default 5);
  reported optimization and retrieval latency is the median of those passes. Every timed pass
  uses a fresh `InMemoryContentStore`.
- Token counts come from one estimator for the whole run, with its model, encoding, tokenizer,
  version, and scope printed in the output header. Counts from different tokenizers are never
  compared as if they were interchangeable.
- Token reduction percentage is shown where meaningful; the signed token delta
  (`tokensSaved`) is always shown and may be negative.

### Results

Run of the optimization benchmark on **Node v24.16.0 (win32/x64)** with estimator
`openai:gpt-4o`, tokenizer `gpt-tokenizer@4.1.2`, model `gpt-4o`, encoding `o200k_base`, scope
`plain-text`; 5 timed passes per case (median); 23 fixtures; tokenizer speed reported for that
warm run 10,880.8 KiB/s (18,799 tokens per pass in 34.8 ms over 10 passes of 38,799 bytes).
All 23 correctness checks passed.

| Case                        |  Orig B |   Opt B | Saved B |   B % | Orig tok | Opt tok |   Tok Δ | Tok % | Opt ms | Retr ms | Retained | Check |
| --------------------------- | ------: | ------: | ------: | ----: | -------: | ------: | ------: | ----: | -----: | ------: | :------: | :---: |
| `json/pretty-nested`        |   2,826 |   1,917 |     909 | 32.2% |    1,057 |     712 |     345 | 32.6% |   0.97 |       – |    no    | pass  |
| `json/large-array`          |  48,263 |  34,331 |  13,932 | 28.9% |   16,816 |  11,769 |   5,047 | 30.0% |   7.77 |       – |    no    | pass  |
| `json/repeated-records`     |  18,015 |  11,662 |   6,353 | 35.3% |    5,140 |   3,066 |   2,074 | 40.4% |   2.56 |       – |    no    | pass  |
| `json/repeated-keys`        |  14,504 |  10,003 |   4,501 | 31.0% |    4,952 |   2,552 |   2,400 | 48.5% |   1.91 |       – |    no    | pass  |
| `json/nested-deep`          |   3,003 |     920 |   2,083 | 69.4% |      649 |     323 |     326 | 50.2% |   0.32 |       – |    no    | pass  |
| `json/unicode`              |     531 |     430 |     101 | 19.0% |      144 |      97 |      47 | 32.6% |   0.30 |       – |    no    | pass  |
| `json/unicode-escaped`      |     201 |     201 |       0 |  0.0% |       99 |      99 |       0 |  0.0% |   0.15 |       – |    no    | pass  |
| `json/escapes`              |     184 |     167 |      17 |  9.2% |       61 |      50 |      11 | 18.0% |   0.07 |       – |    no    | pass  |
| `json/compact`              |     544 |     544 |       0 |  0.0% |      222 |     222 |       0 |  0.0% |   0.16 |       – |    no    | pass  |
| `json/no-benefit`           |      91 |      91 |       0 |  0.0% |       29 |      29 |       0 |  0.0% |   0.06 |       – |    no    | pass  |
| `json/tiny-array`           |      17 |       7 |      10 | 58.8% |       14 |       7 |       7 | 50.0% |   0.04 |       – |    no    | pass  |
| `log/low-repetition`        |  76,129 |  76,129 |       0 |  0.0% |   27,049 |  27,049 |       0 |  0.0% |  13.66 |       – |    no    | pass  |
| `log/highly-repetitive`     | 326,735 |   1,868 | 324,867 | 99.4% |  139,185 |     791 | 138,394 | 99.4% |  45.38 |   0.505 |   yes    | pass  |
| `log/structured-json`       | 131,359 | 131,359 |       0 |  0.0% |   46,693 |  46,693 |       0 |  0.0% |  24.23 |       – |    no    | pass  |
| `log/stack-traces`          |  40,083 |  40,083 |       0 |  0.0% |   14,809 |  14,809 |       0 |  0.0% |   8.48 |       – |    no    | pass  |
| `log/crlf`                  |  16,798 |   1,573 |  15,225 | 90.6% |    6,842 |     617 |   6,225 | 91.0% |   3.22 |   0.076 |   yes    | pass  |
| `log/multiline-stack-trace` |  19,387 |  19,387 |       0 |  0.0% |    7,305 |   7,305 |       0 |  0.0% |   3.68 |       – |    no    | pass  |
| `log/diagnostic-fields`     |  28,500 |   3,441 |  25,059 | 87.9% |   12,185 |   1,382 |  10,803 | 88.7% |   5.11 |   0.041 |   yes    | pass  |
| `log/numeric-differences`   |   7,744 |   7,744 |       0 |  0.0% |    2,849 |   2,849 |       0 |  0.0% |   0.88 |       – |    no    | pass  |
| `log/volatile-fields`       |  67,269 |   2,250 |  65,019 | 96.7% |   32,770 |     891 |  31,879 | 97.3% |  11.88 |   0.094 |   yes    | pass  |
| `log/large-tool-output`     | 139,616 | 103,073 |  36,543 | 26.2% |   51,651 |  37,294 |  14,357 | 27.8% |  27.29 |   0.175 |   yes    | pass  |
| `log/short`                 |     121 |     121 |       0 |  0.0% |       53 |      53 |       0 |  0.0% |   0.06 |       – |    no    | pass  |
| `log/json-mixed-statuses`   |   1,663 |   1,663 |       0 |  0.0% |      656 |     656 |       0 |  0.0% |   0.39 |       – |    no    | pass  |

Aggregate for the 23 fixtures (one run each; timings and totals vary slightly between runs):

- **All 23 fixtures:** 943,583 → 448,964 bytes (52.4%); 371,230 → 159,315 tokens (57.1%). Every
  fixture is synthetic, so none of these figures predicts savings in a real session.
- **Changed fixtures: 13. Unchanged fixtures: 10** (with zero retained originals, as required).
- **Changed-fixture totals:** 666,261 → 171,642 bytes (74.2% byte reduction);
  271,466 → 59,551 tokens (78.1% token reduction) under `o200k_base`.
- **Retrieval:** only the five changed log fixtures retain originals; retrieving the exact
  original adds 0.04–0.51 ms in the timed passes. Changed JSON fixtures retain nothing.
- **Latency:** optimization takes 0.04–45 ms per fixture on this machine, dominated by log
  tokenization and line scanning on the 326 KB / 131 KB logs. `log/low-repetition`,
  `log/structured-json`, `log/stack-traces`, `log/multiline-stack-trace`, `log/numeric-differences`
  and `log/json-mixed-statuses` are correctly returned unchanged (no retention, no false
  savings); the same is true for `json/unicode-escaped`, `json/compact`, `json/no-benefit`, and
  `log/short`.

### Token reduction versus byte reduction

The table shows both ratios side by side; they move together in direction but not in magnitude:

- For JSON whitespace compaction, token reduction is consistently a little higher than byte
  reduction (for example 32.2% bytes vs 32.6% tokens on `json/pretty-nested`; 31.0% vs 48.5% on
  `json/repeated-keys`).
- For log compaction the ratios are close (99.4% vs 99.4% on `log/highly-repetitive`, 90.6% vs
  91.0% on `log/crlf`, 87.9% vs 88.7% on `log/diagnostic-fields`, 26.2% vs 27.8% on
  `log/large-tool-output`) because a collapsed run removes whole line templates.
- Byte reduction alone would not predict these numbers: the ratio depends on content and on the
  encoding. The benchmark therefore always prints both, and only for one named tokenizer.

## Live tool-result threshold benchmark

`benchmark/tool-result.bench.ts` runs representative Anthropic `tool_result` string payloads
through the same classification and evaluation path the live transformer uses
(`classifyToolResult` → `evaluateToolResult`) with the default configuration and a durable store
in a temporary directory. It reports delivered byte savings only; no token savings are claimed
because no verified local Anthropic tokenizer exists. The run fails with a non-zero exit code if
any fixture's outcome differs from its declared expectation.

### Dataset

`benchmark/tool-result-fixtures.ts` defines 30 fixtures: the 23 general fixtures from
`benchmark/fixtures.ts` re-labelled as tool output, plus seven tool-specific payloads — a
pretty-printed service listing just above and just below the 1,024-byte floor, a 14-line
repetition run whose raw savings barely exceed the notice overhead, a 4-line run below the floor,
a unified diff, a CSV export, and single-line prose. Generic fixtures inherit the 1,024-byte
floor: payloads below it are skipped before any strategy runs.

### Results

Run on **Node v24.16.0 (win32/x64)**, defaults `minInputBytes=1024`, `minSavingsBytes=128`,
`minSavingsRatio=0.05`. Every row matched its declared expectation (30/30). "Delivered" bytes
include the Skimroom notice.

| Input                               |  Orig B | Deliv B | Saved B | Ratio | Outcome                     |
| ----------------------------------- | ------: | ------: | ------: | ----: | --------------------------- |
| `tool/json-services-just-above-min` |   1,048 |     650 |     398 | 38.0% | optimized (json-compaction) |
| `tool/json-services-below-min`      |     416 |     416 |       0 |  0.0% | skipped (below-min-input)   |
| `tool/log-repeat-14-lines`          |   1,049 |     532 |     517 | 49.3% | optimized (log-compaction)  |
| `tool/log-repeat-4-lines`           |     299 |     299 |       0 |  0.0% | skipped (below-min-input)   |
| `tool/git-diff`                     |   3,181 |   3,181 |       0 |  0.0% | skipped (no benefit)        |
| `tool/csv-rows`                     |   3,152 |   3,152 |       0 |  0.0% | skipped (no benefit)        |
| `tool/prose-explanation`            |     400 |     400 |       0 |  0.0% | skipped (below-min-input)   |
| `json/pretty-nested`                |   2,826 |   1,917 |     909 | 32.2% | optimized (json-compaction) |
| `json/large-array`                  |  48,263 |  34,331 |  13,932 | 28.9% | optimized (json-compaction) |
| `json/repeated-records`             |  18,015 |  11,662 |   6,353 | 35.3% | optimized (json-compaction) |
| `json/repeated-keys`                |  14,504 |  10,003 |   4,501 | 31.0% | optimized (json-compaction) |
| `json/nested-deep`                  |   3,003 |     920 |   2,083 | 69.4% | optimized (json-compaction) |
| `json/unicode`                      |     531 |     531 |       0 |  0.0% | skipped (below-min-input)   |
| `json/unicode-escaped`              |     201 |     201 |       0 |  0.0% | skipped (below-min-input)   |
| `json/escapes`                      |     184 |     184 |       0 |  0.0% | skipped (below-min-input)   |
| `json/compact`                      |     544 |     544 |       0 |  0.0% | skipped (below-min-input)   |
| `json/no-benefit`                   |      91 |      91 |       0 |  0.0% | skipped (below-min-input)   |
| `json/tiny-array`                   |      17 |      17 |       0 |  0.0% | skipped (below-min-input)   |
| `log/low-repetition`                |  76,129 |  76,129 |       0 |  0.0% | skipped (no benefit)        |
| `log/highly-repetitive`             | 326,735 |   2,089 | 324,646 | 99.4% | optimized (log-compaction)  |
| `log/structured-json`               | 131,359 | 131,359 |       0 |  0.0% | skipped (no benefit)        |
| `log/stack-traces`                  |  40,083 |  40,083 |       0 |  0.0% | skipped (no benefit)        |
| `log/crlf`                          |  16,798 |   1,794 |  15,004 | 89.3% | optimized (log-compaction)  |
| `log/multiline-stack-trace`         |  19,387 |  19,387 |       0 |  0.0% | skipped (no benefit)        |
| `log/diagnostic-fields`             |  28,500 |   3,662 |  24,838 | 87.2% | optimized (log-compaction)  |
| `log/numeric-differences`           |   7,744 |   7,744 |       0 |  0.0% | skipped (no benefit)        |
| `log/volatile-fields`               |  67,269 |   2,471 |  64,798 | 96.3% | optimized (log-compaction)  |
| `log/large-tool-output`             | 139,616 | 103,294 |  36,322 | 26.0% | optimized (log-compaction)  |
| `log/short`                         |     121 |     121 |       0 |  0.0% | skipped (below-min-input)   |
| `log/json-mixed-statuses`           |   1,663 |   1,663 |       0 |  0.0% | skipped (no benefit)        |

Summary for this run: 30 fixtures, 12 optimized, 18 skipped; smallest optimized savings 398 B
(`tool/json-services-just-above-min`); smallest optimized ratio 26.0% (`log/large-tool-output`);
smallest optimized input 1,048 B; largest skipped input 131,359 B (`log/structured-json`, no
redundancy to remove).

### Findings behind the default thresholds

- **`minInputBytes = 1024`**: below roughly a kilobyte, even successful transformations save only
  tens to a couple hundred bytes, and the notice overhead is a meaningful share of the result.
  The 1,048-byte listing and 1,049-byte log both clear the floor and save 398–517 bytes; payloads
  just under it (416–544 B) would save little or nothing.
- **`minSavingsBytes = 128` and `minSavingsRatio = 0.05`**: every fixture that clears the input
  floor and has removable redundancy saves at least 398 bytes and at least 26% in this dataset,
  while payloads without redundancy save exactly zero. The 128-byte floor prevents tiny absolute
  wins on unusual inputs near the size boundary, and the 5% ratio remains far below the observed
  minimum for genuine wins. The thresholds are evaluated on the _delivered_ content including the
  notice, so the notice can only make a result fail, never pass.
- The dataset is synthetic and small; it justifies conservative defaults, not a claim about every
  workload. Thresholds are configurable and should be tuned against a team's own tool output.

## Tokenizer performance benchmark

Run on **Node v24.16.0 (win32/x64)**, `gpt-tokenizer@4.1.2`, 10 timed passes per measurement
(median), source run via `tsx`. The 1 MiB and 4 MiB large-input rows use
`min(passes, 3)` timed passes (3 at the default of 10) to bound runtime. Cold initialization runs
each encoding in a fresh child process.

### Isolation of the root import

Importing the root `skimroom` entry point took 94.3 ms and loaded **0** tokenizer modules:
applications that do not import `skimroom/tokenizers/openai` pay no tokenizer cost.

### Cold initialization (fresh process per encoding)

| Encoding        | Module import ms | First encoder ms | Cached create ms | Heap Δ MB | RSS Δ MB |
| --------------- | ---------------: | ---------------: | ---------------: | --------: | -------: |
| `o200k_base`    |             11.5 |            420.2 |            0.114 |     33.34 |    43.83 |
| `o200k_harmony` |             12.3 |            426.0 |            0.145 |     34.27 |    43.78 |
| `cl100k_base`   |             10.3 |            304.8 |            0.097 |     17.11 |    25.08 |
| `p50k_base`     |             15.9 |            205.3 |            0.064 |      9.67 |    14.46 |
| `p50k_edit`     |             14.9 |            226.0 |            0.063 |      9.66 |    14.59 |
| `r50k_base`     |             12.8 |            213.2 |            0.105 |      9.69 |    14.91 |
| `gpt2`          |             15.2 |            230.2 |            0.084 |      9.72 |    14.77 |

The first encoder load per process is the dominant cost (200–430 ms and 10–34 MB of heap,
depending on encoding). It happens once per encoding per process; the benchmark's child
processes are launched under `tsx`, and production ESM imports pay the same first-encoder cost.

### Estimator reuse (warm process)

- 1,000 `createOpenAITokenEstimator` calls in 1.18 ms (1.18 µs/call; the loaded encoder is
  reused, not reloaded).
- 1,000 `estimate("hello world")` calls in 2.20 ms (2.20 µs/call).

The intended pattern is to create one estimator and reuse it; the engine never creates an
estimator itself.

### Warm tokenization throughput (`gpt-4o`, `o200k_base`)

| Sample               |   Bytes | Tokens | Median ms | MiB/s |  Tokens/s | tok/byte |
| -------------------- | ------: | -----: | --------: | ----: | --------: | -------: |
| english-prose        | 100,504 | 17,884 |      4.03 |  23.8 | 4,434,141 |    0.178 |
| json-records         | 201,760 | 58,865 |     12.42 |  15.5 | 4,737,645 |    0.292 |
| structured-logs      | 152,038 | 56,849 |     10.49 |  13.8 | 5,420,592 |    0.374 |
| typescript-code      | 101,024 | 25,584 |      4.76 |  20.2 | 5,371,743 |    0.253 |
| multilingual-unicode | 100,045 | 23,485 |     11.64 |   8.2 | 2,016,754 |    0.235 |

### Large inputs (mixed prose, logs, JSON, code; `o200k_base`)

| Size     |     Bytes |    Tokens | Median ms | MiB/s | µs/KiB | tok/KiB |
| -------- | --------: | --------: | --------: | ----: | -----: | ------: |
| 10 KiB   |    12,648 |     4,014 |       0.4 |  29.9 |   32.7 |   325.0 |
| 100 KiB  |   107,508 |    34,119 |       6.7 |  15.3 |   63.9 |   325.0 |
| 1024 KiB | 1,049,784 |   333,162 |     126.6 |   7.9 |  123.5 |   325.0 |
| 4096 KiB | 4,199,136 | 1,332,648 |     481.0 |   8.3 |  117.3 |   325.0 |

Tokenization throughput drops as inputs grow (per-input caches become less effective) and
settles around ~8 MiB/s for multi-megabyte text. A 4 MiB input costs roughly half a second on
the benchmark machine. The 1 MiB and 4 MiB rows use `min(passes, 3)` timed passes (3 at the
default of 10), and the benchmark header reports that effective pass count.

### Per-encoding speed on one 105 KB mixed sample

Each row is a different encoding; token counts are encoding-specific and **not comparable
across rows**.

| Encoding        | Tokens | Median ms | MiB/s |  Tokens/s |
| --------------- | -----: | --------: | ----: | --------: |
| `o200k_base`    | 34,119 |      7.28 |  14.1 | 4,684,520 |
| `o200k_harmony` | 34,119 |      7.01 |  14.6 | 4,867,502 |
| `cl100k_base`   | 33,779 |      5.38 |  19.1 | 6,276,991 |
| `p50k_base`     | 37,433 |      5.86 |  17.5 | 6,392,684 |
| `p50k_edit`     | 37,433 |      6.07 |  16.9 | 6,171,462 |
| `r50k_base`     | 37,705 |      5.98 |  17.1 | 6,304,973 |
| `gpt2`          | 37,705 |      5.73 |  17.9 | 6,579,762 |

### Optimizer token-estimation overhead

Warm estimator, `InMemoryContentStore`, one untimed warm-up pass; medians in milliseconds.
"Overhead" is the median difference between running the optimizer with and without the estimator;
"2x estimate" is the direct cost of counting the original and optimized text once each.

| Fixture                 | Orig tok | Opt tok | Optimize only ms | With estimator ms | Overhead ms | 2× estimate ms |
| ----------------------- | -------: | ------: | ---------------: | ----------------: | ----------: | -------------: |
| `json/pretty-nested`    |    1,057 |     712 |             0.14 |              0.59 |        0.44 |           0.19 |
| `json/large-array`      |   16,816 |  11,769 |             1.40 |              6.25 |        4.86 |           5.98 |
| `log/low-repetition`    |   27,049 |  27,049 |             4.66 |             16.17 |       11.51 |          10.89 |
| `log/structured-json`   |   46,693 |  46,693 |             6.10 |             25.24 |       19.14 |          20.68 |
| `log/stack-traces`      |   14,809 |  14,809 |             2.68 |              8.76 |        6.08 |           6.07 |
| `log/highly-repetitive` |  139,185 |     791 |            29.27 |             51.18 |       21.91 |          20.65 |
| `log/large-tool-output` |   51,651 |  37,294 |             9.63 |             25.74 |       16.10 |          17.83 |

Token estimation is linear in the combined size of the original and optimized text and roughly
dominates the overhead when the estimator is enabled: 0.2–21 ms on these fixtures. Process memory
after the benchmark: heapUsed 178.2 MB, RSS 278.1 MB (includes all seven encodings, the warm
samples, and the fixtures).

## Durable storage scalability benchmark

Run on the same machine (Node 24, Windows 11), default store durability (temporary file write +
`fsync` + atomic rename + cross-process lock per mutation), deterministic incompressible-looking
payloads of **2,400 UTF-8 bytes** per entry. Every entry is written once for unique-write latency;
up to 100 duplicate puts and reads are sampled evenly per level. All store integrity checks
passed.

### Latency (per operation, milliseconds)

| Entries | Unique put ms/op | Dup put ms/op | Get ms/op | Has ms/op | Open ms | Reopen get ms |
| ------: | ---------------: | ------------: | --------: | --------: | ------: | ------------: |
|     100 |           16.526 |        13.116 |    19.012 |     3.159 |   4.893 |        20.552 |
|   1,000 |           21.089 |        20.764 |    32.239 |     8.098 |   9.413 |        36.642 |
|  10,000 |           55.959 |        88.973 |   135.007 |    48.244 |  40.054 |       140.896 |

"Unique put" includes writing a new blob plus the full index rewrite; "dup put" refreshes
recency and rewrites the index without touching the blob. "Get" includes parsing the index,
reading the blob, verifying its SHA-256, and rewriting recency. "Has" reads the index and stats
the blob. "Open" is `initialize()` on a fresh store (layout check plus one full index parse);
"reopen get" is the first `get` on it.

### Footprint

| Entries | Index KB | Index B/entry | Blob files | Blobs KB | Storage KB | Heap Δ MB | RSS Δ MB |
| ------: | -------: | ------------: | ---------: | -------: | ---------: | --------: | -------: |
|     100 |     20.9 |         214.3 |        100 |    234.4 |      255.3 |      1.69 |     4.79 |
|   1,000 |    209.0 |         214.0 |      1,000 |  2,343.8 |    2,552.8 |    −2.79* |    47.79 |
|  10,000 |  2,089.9 |         214.0 |     10,000 | 23,437.5 |   25,527.4 |    113.84 |   180.80 |

\* Heap deltas are measured from just before the store is created through all reads, excluding
the payload fixture array; they are approximate and GC noise can make a level negative.

### Findings and recommendation

- The index grows linearly at a stable **~214 bytes per entry** (2.09 MB at 10,000 entries), and
  blob storage is exactly `entries × payload size`. Storage footprint is not a problem at these
  scales.
- The dominant cost is the full `index.json` rewrite (with `fsync` and rename) on every mutation
  and on every recency-refreshing read. At 10,000 entries a duplicate put takes ~89 ms and a get
  ~135 ms (about 4–5× the 1,000-entry cost); opening a fresh store and parsing the index takes
  ~40 ms. At the default `maxEntries` cap of 1,000 entries the same operations cost ~21, 21, 32,
  and 9 ms respectively — modest for durable writes that already pay for blob `fsync` and
  rename.
- **Decision: keep the single `index.json` design.** The measurements show the rewrite is
  noticeable only at entry counts well above the default limit (10,000), where it is still
  tens of milliseconds per operation, not a scaling wall. A segmented or log-structured index is
  an internal change behind the unchanged `ContentStore` interface and is **not** implemented;
  it would be justified only if a concrete use case needs durable stores with tens of thousands
  of live entries and low write or recency-read latency. This matches the conclusion recorded
  in [ADR 0003](adr/0003-durable-content-storage.md).

## Reproducibility notes

- Results depend on hardware, OS, filesystem, and Node version. Re-run the scripts above on your
  own machine rather than relying on these numbers.
- The optimization benchmark always prints the tokenizer identity, model, encoding, version,
  and counting scope in its header; copy those with any numbers you quote. Never compare token
  counts produced by different tokenizers or encodings as if they were interchangeable.
- One run of the optimization benchmark on this machine took about 1.1 s; the storage
  scalability benchmark at the default levels takes a few minutes because of the `fsync` per
  mutation.
- No benchmark reports provider pricing or monetary savings, and no benchmark makes a claim
  about answer quality or real provider API-request token counts. Token counts are plain-text
  counts for the stated tokenizer and encoding.
