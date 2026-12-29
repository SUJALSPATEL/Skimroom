/**
 * Experiment 6: print the line number only on some lines of a numbered listing.
 *
 * Besides tokens, two mechanical readers check how unmistakable each notation is:
 * - exact code: remove `[number]<separator>` from the start of every line, the one rule
 *   agents already apply to listings, and compare with the file;
 * - counting: how far a line can be from the nearest printed number.
 */
import {
  expandLineNumbers,
  lineNumbersStrategy,
} from "../../src/strategies/line-numbers.js";
import {
  describe,
  fixture,
  latency,
  number,
  ratio,
  readTree,
  reduction,
  row,
} from "./lib.js";

type Notation = "bare separator" | "nothing" | "dot and separator";

const LEGEND =
  "[skimroom: lines 1-000, every 10th numbered; code starts after the first tab]";

function thin(listing: string, every: number, notation: Notation): string {
  const lines = listing.split("\n");
  const mark = { "bare separator": "$1", nothing: "", "dot and separator": ".$1" }[
    notation
  ];
  const body = lines.map((line, index) => {
    const value = Number(/\d+/.exec(line)?.[0]);
    const keep = index === 0 || index === lines.length - 1 || value % every === 0;
    return keep ? line : line.replace(/^ *\d+([\t→])/, mark);
  });
  return [LEGEND, ...body].join("\n");
}

const files = [
  ...readTree("src", [".ts"]),
  ...readTree("test", [".ts"]),
  ...readTree("docs", [".md"]),
  fixture("inventory.py"),
  fixture("queue.go"),
].filter(({ text }) => text.split("\n").length >= 40);

const FORMS = [
  { name: "1<tab>code", render: (text: string) => number(text).replace(/^ +/gm, "") },
  { name: "     1<tab>code", render: number },
  {
    name: "1→code",
    render: (text: string) => number(text).replace(/^ *(\d+)\t/gm, "$1→"),
  },
];

for (const { name, render } of FORMS) {
  console.log(`Input written as ${name}`);
  for (const notation of ["bare separator", "nothing", "dot and separator"] as const) {
    for (const every of [5, 10, 20]) {
      const saved: number[] = [];
      let exact = 0;
      let total = 0;
      for (const { text } of files) {
        const listing = render(text);
        const result = thin(listing, every, notation);
        saved.push(reduction(listing, result));
        const code = text.split("\n");
        const read = result
          .split("\n")
          .slice(1)
          .map((line) => line.replace(/^ *\d*\.?[\t→]/, ""));
        total += code.length;
        exact += code.filter((line, index) => line === read[index]).length;
      }
      row(`${notation}, every ${String(every)}`, describe(saved));
      row(
        "",
        `exact code ${ratio(exact, total)}, at most ${String(every / 2)} lines to count`,
      );
    }
  }
}

function strategyOutput(text: string): string {
  const outcome = lineNumbersStrategy.apply(text, {
    contentType: "log",
    canRetain: false,
    retain: () => Promise.reject(new Error("not available")),
  });
  if (outcome instanceof Promise) throw new Error("expected a synchronous outcome");
  return outcome.status === "optimized" ? outcome.content : text;
}

console.log("Production strategy, by lines read (unchanged results count as 0%)");
for (const { name, render } of FORMS) {
  for (const length of [40, 100, 250, 2000]) {
    const listings = files
      .map(({ text }) => render(text).split("\n"))
      .filter((lines) => length === 2000 || lines.length >= length)
      .map((lines) => lines.slice(0, length).join("\n"));
    const results = listings.map((text) => ({ text, result: strategyOutput(text) }));
    const restored = results.filter(
      ({ text, result }) => expandLineNumbers(result) === text,
    ).length;
    // The proxy's default thresholds count bytes: at least 128, and at least 5%.
    const delivered = results.filter(({ text, result }) => {
      const before = Buffer.byteLength(text);
      const saved = before - Buffer.byteLength(result);
      return saved >= 128 && saved / before >= 0.05;
    }).length;
    row(
      `${name}, up to ${String(length)} lines`,
      describe(results.map(({ text, result }) => reduction(text, result))),
    );
    row(
      "",
      `restored ${String(restored)}/${String(listings.length)}, pass the default byte thresholds ${ratio(delivered, listings.length)}`,
    );
  }
}
const longest = number(
  files.reduce((a, b) => (a.text.length > b.text.length ? a : b)).text,
);
row(
  "latency",
  `${latency(() => strategyOutput(longest)).toFixed(2)} ms for ${String(longest.length)} characters`,
);
