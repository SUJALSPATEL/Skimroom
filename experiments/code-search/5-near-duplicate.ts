/**
 * Experiment 5: a file that is read again after a small edit, and overlapping line ranges
 * of one file. The second result is replaced by a reference to the first plus what is new.
 */
import {
  describe,
  git,
  latency,
  median,
  number,
  ratio,
  readTree,
  reduction,
  row,
} from "./lib.js";

const REFERENCE = `Same file as in the earlier result skimroom://v1/${"0".repeat(64)}`;

/** Applies a one-file unified diff without fuzz; undefined when it does not fit. */
function patch(original: string, hunks: string): string | undefined {
  const source = original.split("\n");
  const out: string[] = [];
  let at = 0;
  for (const line of hunks.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (header) {
      const start = Number(header[1]) - (header[2] === "0" ? 0 : 1);
      out.push(...source.slice(at, start));
      at = start;
    } else if (line.startsWith("+")) {
      out.push(line.slice(1));
    } else if (/^[ -]/.test(line)) {
      if (source[at] !== line.slice(1)) return undefined;
      if (line.startsWith(" ")) out.push(line.slice(1));
      at += 1;
    }
  }
  return [...out, ...source.slice(at)].join("\n");
}

const pairs = (
  git("log", "--no-merges", "--format=%h", "-80", "--", "src")?.trim().split("\n") ?? []
).flatMap((commit) =>
  (git("show", "--format=", "--name-only", "--diff-filter=M", commit, "--", "src") ?? "")
    .split("\n")
    .filter((path) => path.endsWith(".ts"))
    .flatMap((path) => {
      const before = git("show", `${commit}^:${path}`);
      const after = git("show", `${commit}:${path}`);
      const diff = git("diff", `${commit}^`, commit, "--", path);
      const hunks = diff?.slice(diff.indexOf("\n@@ ") + 1).trimEnd();
      return before && after && hunks ? [{ before, after, hunks }] : [];
    }),
);

console.log("File read again after an edit (real commits)");
let restored = 0;
let visible = 0;
let total = 0;
const sizes: number[] = [];
const results = pairs.map(({ before, after, hunks }) => {
  const result = `${REFERENCE}, changed as follows:\n${hunks}`;
  if (patch(before, hunks) === after) restored += 1;
  visible += hunks.split("\n").filter((line) => /^[ +]/.test(line)).length;
  total += after.split("\n").length;
  sizes.push(hunks.split("\n").filter((line) => /^[+-]/.test(line)).length);
  return {
    changed: sizes.at(-1) ?? 0,
    saved: reduction(number(after), result),
  };
});
row("all edits", describe(results.map(({ saved }) => saved)));
row(
  "edits of at most 20 changed lines",
  describe(results.filter(({ changed }) => changed <= 20).map(({ saved }) => saved)),
);
row(
  "edits of more than 20 changed lines",
  describe(results.filter(({ changed }) => changed > 20).map(({ saved }) => saved)),
);
row("median changed lines", String(median(sizes)));
row("current file rebuilt from both results", ratio(restored, pairs.length));
row("lines of the current file shown again", ratio(visible, total));

console.log("Overlapping line ranges (200 lines, then 200 more)");
const files = readTree("src", [".ts"]).filter(
  ({ text }) => text.split("\n").length >= 400,
);
for (const overlap of [50, 100, 150]) {
  const saved = files.map(({ text }) => {
    const lines = number(text).split("\n");
    const second = lines.slice(200 - overlap, 400 - overlap);
    const range = `lines ${String(201 - overlap)}-200 are in the earlier result`;
    const result = [`${REFERENCE}: ${range}`, ...second.slice(overlap)].join("\n");
    return reduction(second.join("\n"), result);
  });
  row(`${String(overlap)} of 200 lines overlap`, describe(saved));
}

const biggest = pairs.reduce(
  (a, b) => (a.after.length > b.after.length ? a : b),
  pairs[0] ?? { before: "", after: "", hunks: "" },
);
row(
  "latency (applying the diff to verify it)",
  `${latency(() => patch(biggest.before, biggest.hunks)).toFixed(2)} ms`,
);
