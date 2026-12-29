# Quality evaluation

Checks whether optimized tool output still carries, or can still recover, what the
original said. It runs the real pipeline with a temporary durable store. No model or
provider is called.

```sh
npx tsx benchmark/quality/evaluate.ts --dataset <folder> --out result.json
SKIMROOM_HELDOUT_DIR=<folder> npx tsx benchmark/quality/evaluate.ts --dataset heldout
```

| Option                 | Meaning                                                                                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--strategies a,b,all` | Default: every strategy the pipeline supports, each alone, then `all` together                                                                                                                                               |
| `--exposed`            | Removes the size and savings thresholds, so that more outputs are judged                                                                                                                                                     |
| `--decoders <module>`  | Module that exports `decodeJsonTable(text)` and/or `decodeSearchGroups(text)`, each returning a string or `undefined`. Default: those exports of `src/strategies/json-table.ts` and `search-grouping.ts`, if the files exist |
| `--out <file>`         | Writes counts and item ids as JSON, without any content                                                                                                                                                                      |

A dataset folder holds raw files (the parent folder is the family), JSONL, or JSON items
`{ id, family, content, facts? }` and `{ id, family, provider, body }`. The exit status is
1 when any check fails.

## What is checked

Questions with exact answers are made from each original: failing tests, diagnostics and
how often they occur, exit status, summary counts, sampled entries, line order, records by
id with every field and number spelling, record count and order, missing or null or empty
fields, file and line of findings, and the changes in each diff hunk. A question that the
original does not answer itself is reported as an invalid question, not as a result.

| Result          | Meaning                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| Direct          | The optimized text gives the exact answer                                                                    |
| After retrieval | The text does not answer, but says that something was left out, and its reference returns the exact original |
| Wrong or silent | The text gives a different answer, or nothing shows that something is missing. Must be 0                     |

An output without a notice counts as lossless and must answer everything directly.
Further checks: diagnostics are in the text itself, not only behind the reference;
`retrieve_original`, called through an MCP client, returns the original byte for byte, also
in small pages; two runs give the same bytes; optimizing the output again changes nothing;
in provider requests nothing outside tool results changes, and earlier results keep their
bytes as a session grows.

## The held-out set

`heldout-manifest-v*.json` have the hashes and the counts per family of synthetic sets that
are kept outside this repository, so that strategies cannot be tuned on them. The evaluation
stops if the files match no manifest. Version 2 corrects unrealistic test summaries of
version 1; its manifest gives the reason. Use version 2 for results.

## What this does not show

- **Not whether a model answers better or worse.** Information that is present can still be
  overlooked, and a new notation can be harder to read. "After retrieval" means that the
  original can be fetched, not that a model will decide to fetch it.
- The data is synthetic. Real outputs have layouts that it lacks.
- Large outputs are sampled. In a lossless output any changed line is found. In a
  reversible output that states one omission, a second, unstated omission of an ordinary
  line counts as "after retrieval".
- If an output keeps a diagnostic but drops some of its identical repetitions, the number of
  repetitions counts as "after retrieval", not as a missing diagnostic.
- A JSON table is judged through its own decoder, which shows that nothing is lost, not that
  the notation is easy to read.
- Colours, trailing blanks (except in source code and diffs), and overwritten progress lines
  are not treated as information. The order of files in regrouped search output is not checked.
- What counts as a diagnostic is decided by patterns. Unusual formats can be missed, unless
  the dataset names those lines itself (`facts.mustKeep`).
- Token numbers are `o200k_base` estimates over the changed outputs only.

## Design for a later evaluation with a live model (not implemented)

Nothing here calls a provider. A live evaluation would have to be a separate script that
refuses to start without an explicit flag, a named model, and a spending limit.

1. Use the questions of this evaluator, as text, for a fixed sample per family. Fix the
   sample, the model version, the prompts, and the analysis before the first call.
2. Ask each question in three arms: original; optimized without tools; optimized with
   `retrieve_original`. Same prompt, temperature 0 where supported, several repetitions,
   random order.
3. Grade by exact match against the known answer. Do not use a model as the judge.
4. Compare the arms in pairs per question. Report the difference with a confidence interval
   per family, against a margin chosen in advance, such as 2 points.
5. Also report how often the model retrieved when it had to, and the total tokens including
   retrievals: a saving that causes extra calls is not a saving.
6. Send synthetic items only. Keep the held-out set for the final run.
