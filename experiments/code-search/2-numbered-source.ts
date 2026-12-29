/**
 * Experiment 2: numbered listings (`     1\tcode`) as coding agents send files.
 * Checks each change with a decoder and with an edit test: text copied from the listing
 * must occur verbatim in the file, otherwise an exact-match edit tool rejects it.
 */
import {
  describe,
  fixture,
  latency,
  number,
  ratio,
  readTree,
  reduction,
  row,
  seeded,
  type SourceFile,
} from "./lib.js";

const NUMBERED = /^ *(\d+)\t/;

const eachLine = (text: string, change: (line: string) => string): string =>
  text.split("\n").map(change).join("\n");

const stripPadding = (listing: string): string =>
  eachLine(listing, (line) => line.replace(/^ +(?=\d+\t)/, ""));
const restorePadding = (listing: string): string =>
  eachLine(listing, (line) => line.replace(/^\d+(?=\t)/, (digits) => digits.padStart(6)));

interface Variant {
  readonly name: string;
  readonly encode: (listing: string) => string;
  readonly decode?: (listing: string) => string;
}

const code = (listing: string, change: (line: string) => string): string =>
  eachLine(listing, (line) => {
    const prefix = NUMBERED.exec(line)?.[0] ?? "";
    return prefix + change(line.slice(prefix.length));
  });

const VARIANTS: readonly Variant[] = [
  { name: "remove number padding", encode: stripPadding, decode: restorePadding },
  {
    name: "remove line numbers",
    encode: (listing) => eachLine(listing, (line) => line.replace(NUMBERED, "")),
  },
  {
    name: "remove trailing whitespace",
    encode: (listing) => code(listing, (line) => line.trimEnd()),
  },
  {
    name: "indent with tabs instead of spaces",
    encode: (listing) =>
      code(listing, (line) =>
        line.replace(/^(?: {2})+/, (indent) => "\t".repeat(indent.length / 2)),
      ),
  },
  {
    name: "indent with half the spaces",
    encode: (listing) =>
      code(listing, (line) =>
        line.replace(/^ +/, (indent) => " ".repeat(Math.ceil(indent.length / 2))),
      ),
  },
];

/** Share of three-line snippets copied from the listing that occur in the file. */
function editable(file: SourceFile, listing: string): [number, number] {
  const lines = listing.split("\n").map((line) => line.replace(NUMBERED, ""));
  const random = seeded(3);
  let found = 0;
  const tries = 25;
  for (let index = 0; index < tries; index += 1) {
    const at = Math.floor(random() * Math.max(1, lines.length - 3));
    if (file.text.includes(lines.slice(at, at + 3).join("\n"))) found += 1;
  }
  return [found, tries];
}

const files = [...readTree("src", [".ts"]), fixture("inventory.py"), fixture("queue.go")];
console.log("Numbered source listings");
for (const { name, encode, decode } of VARIANTS) {
  const saved: number[] = [];
  let restored = 0;
  let found = 0;
  let tries = 0;
  for (const file of files) {
    const listing = number(file.text);
    const result = encode(listing);
    saved.push(reduction(listing, result));
    if (decode?.(result) === listing) restored += 1;
    const [ok, all] = editable(file, result);
    found += ok;
    tries += all;
  }
  row(name, describe(saved));
  row(
    "",
    `restored ${String(restored)}/${String(files.length)}, edits ${ratio(found, tries)}`,
  );
}
const arrows = files.map(({ text }) => {
  const listing = number(text).replace(/^( *\d+)\t/gm, "$1→");
  return reduction(listing, listing.replace(/^ +(?=\d+→)/gm, ""));
});
row("remove number padding before `1→code`", describe(arrows));
const longest = number(
  files.reduce((a, b) => (a.text.length > b.text.length ? a : b)).text,
);
row("latency (padding)", `${latency(() => stripPadding(longest)).toFixed(2)} ms`);
