# Code and search output experiments

What can be shortened in the output coding agents get from searching and reading code, and what
is lost by it. Only experiment 1 became a strategy (`src/strategies/search-grouping.ts`);
everything else here is a prototype. Nothing in this folder is part of the npm package.

Run one with `npx tsx experiments/code-search/1-search-grouping.ts`. Inputs are this repository's
own files and commits, read at run time, so the numbers move a little when the repository
changes. Python and Go have one small synthetic file each.

Token numbers are estimates (`gpt-tokenizer`, `o200k_base`); other models' tokenizers differ.
No model was called: "still answerable" means a small program found the right answer in the
result. Whether a model reads a format equally well has not been tested.

## Results

Reduction is the median, with the range in brackets.

| Experiment                                     | Reduction                      | Changed or omitted       | Restorable from the text | Still answerable            | Verdict                          |
| ---------------------------------------------- | ------------------------------ | ------------------------ | ------------------------ | --------------------------- | -------------------------------- |
| 1a. Hits grouped by file                       | n=12: 23.9% (5.0% to 51.7%)    | nothing omitted          | yes, 12/12               | path, line, text 12/12      | **ship**                         |
| 1b. The same with 2 context lines              | n=12: 39.8% (36.4% to 59.0%)   | nothing omitted          | yes, 12/12               | path, line, text 12/12      | **ship**                         |
| 1c. Sorted path list by directory              | n=25: 37.0% (20.8% to 64.9%)   | nothing omitted          | yes, 25/25               | paths 25/25                 | **ship**                         |
| 1d. Path list in random order                  | n=25: 15.8% (3.7% to 53.5%)    | nothing omitted          | yes, 25/25               | paths 25/25                 | **ship**                         |
| 2a. Listing: no padding before line numbers    | n=65: 18.2% (15.4% to 21.8%)   | spaces before the number | yes, 65/65               | edits 1625/1625             | **ship**, needs its own strategy |
| 2b. Listing: no line numbers                   | n=65: 30.0% (25.0% to 38.3%)   | line numbers             | no                       | no line questions           | reject                           |
| 2c. Listing: no trailing whitespace            | n=65: 0.0%                     | trailing whitespace      | no                       | edits 1625/1625             | reject                           |
| 2d. Listing: tabs for spaces                   | n=65: -2.9% (-4.7% to 0.0%)    | indentation              | no                       | edits 406/1625              | reject                           |
| 2e. Listing: half the indentation              | n=65: 0.0% (0.0% to 0.1%)      | indentation              | no                       | edits 491/1625              | reject                           |
| 3a. Diff: no `---`/`+++` that repeat the path  | n=57: 1.9% (0.0% to 9.0%)      | derivable lines          | yes, 57/57               | all changes                 | reject: too little               |
| 3b. Diff: no `index` lines                     | n=57: 2.3% (0.2% to 10.9%)     | blob hashes              | no                       | all changes                 | reject: too little               |
| 3c. Diff: 1 context line instead of 3          | n=57: 16.8% (0.1% to 41.1%)    | 60% of the context       | no, needs storage        | all changes, 40% of context | experiment                       |
| 3d. Diff: no context                           | n=57: 24.1% (0.1% to 51.7%)    | all context              | no, needs storage        | all changes, no context     | reject                           |
| 3e. Diff: lock file hunks counted, not shown   | n=6: 52.9% (3.8% to 90.2%)     | lock file changes        | no, needs storage        | no version questions        | experiment                       |
| 3f. Pure rename instead of delete + add        | n=8: 99.0% (98.3% to 99.5%)    | the file's text          | no, needs storage        | old and new path            | experiment                       |
| 4a. TypeScript outline, bodies of 5+ lines     | n=61: 46.2% (0.0% to 81.7%)    | function bodies          | no, needs storage        | edits 53%, error paths 3%   | experiment, never default        |
| 4b. TypeScript outline, bodies of 20+ lines    | n=61: 34.2% (0.0% to 75.8%)    | long function bodies     | no, needs storage        | edits 66%, error paths 21%  | experiment, never default        |
| 4c. Python outline, bodies of 5+ lines         | n=1: 56.2%                     | function bodies          | no, needs storage        | edits 6/25, error paths 0/7 | experiment, never default        |
| 4d. Go outline, bodies of 5+ lines             | n=1: 53.7%                     | function bodies          | no, needs storage        | edits 9/25, error paths 1/3 | experiment, never default        |
| 5a. File read again after an edit              | n=130: 91.3% (-35.8% to 99.3%) | unchanged lines          | only with the first read | 10.8% of lines shown again  | experiment, promising            |
| 5b. Ranges sharing 50 / 100 / 150 of 200 lines | n=15: 22.4% / 47.3% / 73.4%    | the shared lines         | only with the first read | new lines shown in full     | experiment, promising            |

"Edits" is the share of random three-line snippets, copied from the result, that occur verbatim in
the file. An agent's exact-match edit tool needs that.

|                      | Languages                                   | Median latency, largest sample        | Risk to understanding code                  |
| -------------------- | ------------------------------------------- | ------------------------------------- | ------------------------------------------- |
| 1. Search grouping   | any                                         | 0.4 ms for 18 KB, including the check | low: `rg --heading` prints hits this way    |
| 2. Numbered listings | any                                         | 0.3 ms for the longest file           | 2a low; 2d and 2e break edits               |
| 3. Diffs             | any                                         | 0.8 ms for the largest diff           | 3c and 3d medium: less text around a change |
| 4. Outlines          | TypeScript parser; Python and Go heuristics | 8.4 ms for 54 KB                      | high: the logic is what is missing          |
| 5. Near-duplicates   | any                                         | 0.2 ms to apply a diff                | medium: the reader must combine two results |

## Notes

**1. Search grouping.** A blank line between files saves nothing, and indenting hits costs 3 to 6
points, so the format is plain `rg --heading`. A path with a single hit keeps its `path:line:text`
form, which costs nothing. The 25 path lists are 5 directories in 5 path styles, so they are not 25
independent samples. No source or Markdown file of this repository was changed by the strategy
(0 of 151). `grep -r` without `-n` is not supported.

**2. Padding.** `     1<tab>code` costs one more token per line than `1<tab>code`, and the padding
can be computed from the number. The saving exists only when the client sends padded numbers. The
repository is formatted with Prettier, so 2c says nothing about files with trailing whitespace.

**3. Diffs.** The lock file sample is six commits that also change other files. The renames are
synthetic, because this repository has none.

**4. Outlines.** If the agent then fetches the original, everything saved is spent again: 4a loses
as soon as more than about 46% of the outlined files are fetched. TypeScript symbol names are only
54% visible because functions and constants inside a body disappear with it.

**5. Near-duplicates.** The current file was rebuilt exactly from both results in 130 of 130 cases.
Small files with large edits get longer (down to -35.8%), so the result must be measured. The first
read must still be in the conversation in full: a client that has dropped or summarized it leaves a
reference to nothing. Line numbers of unchanged lines after an edit shift and have to be worked out.

## Tooling

`npm run lint` and `npm run format:check` cover this folder; linting uses the `tsconfig.json` here.
`npm run typecheck` does not. Check it with `npx tsc -p experiments/code-search --noEmit`.
