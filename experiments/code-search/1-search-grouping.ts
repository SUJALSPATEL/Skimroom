/**
 * Experiment 1: which regrouping layout of search hits and path lists saves most?
 * Every layout is decoded again, a layout that does not restore the input is not counted.
 */
import { describe, latency, readTree, reduction, row } from "./lib.js";
import { searchGroupingStrategy } from "../../src/strategies/search-grouping.js";
import { pathListSamples, searchSamples, type Sample } from "./search-fixtures.js";

const HIT = /^((?:[A-Za-z]:)?[^:]+?)([:-])(\d+)\2(.*)$/;

interface HitLayout {
  readonly name: string;
  /** Printed before each heading except the first. */
  readonly gap: string;
  readonly indent: string;
  /** Leave a path with a single line in the original `path:line:text` form. */
  readonly keepSingles: boolean;
}

function groupHits(text: string, layout: HitLayout): string {
  const lines = text.split("\n");
  const parsed = lines.map((line) => HIT.exec(line));
  const out: string[] = [];
  let heading: string | undefined;
  lines.forEach((line, index) => {
    const hit = parsed[index];
    if (!hit) {
      out.push(line);
      if (line !== "--") heading = undefined;
      return;
    }
    const [, path = "", mark = "", number = "", content = ""] = hit;
    if (path !== heading) {
      const next = parsed[index + 1] ?? parsed[index + 2];
      if (layout.keepSingles && next?.[1] !== path) {
        out.push(line);
        heading = undefined;
        return;
      }
      out.push(`${out.length > 0 ? layout.gap : ""}${path}`);
      heading = path;
    }
    out.push(`${layout.indent}${number}${mark}${content}`);
  });
  return out.join("\n");
}

function ungroupHits(text: string, layout: HitLayout): string {
  const lines = text.split("\n");
  const entry = new RegExp(`^${layout.indent}(\\d+)([:-])(.*)$`);
  const out: string[] = [];
  let heading: string | undefined;
  lines.forEach((line, index) => {
    const found = entry.exec(line);
    if (found && heading !== undefined) {
      const [, number = "", mark = "", content = ""] = found;
      out.push(`${heading}${mark}${number}${mark}${content}`);
    } else if (line !== "--" && entry.test(lines[index + 1] ?? "")) {
      heading = line;
    } else if (line !== "" || layout.gap === "" || index === lines.length - 1) {
      out.push(line);
      if (line !== "--") heading = undefined;
    }
  });
  return out.join("\n");
}

function groupPaths(text: string, indent: string): string {
  const lines = text.split("\n");
  const split = lines.map((line) => {
    const at = Math.max(line.lastIndexOf("/"), line.lastIndexOf("\\")) + 1;
    return { dir: line.slice(0, at), name: line.slice(at) };
  });
  const out: string[] = [];
  let heading = "";
  split.forEach(({ dir, name }, index) => {
    if (dir !== heading || dir === "") {
      if (dir === "" || split[index + 1]?.dir !== dir) {
        out.push(dir + name);
        heading = "";
        return;
      }
      out.push(dir);
      heading = dir;
    }
    out.push(indent + name);
  });
  return out.join("\n");
}

function ungroupPaths(text: string, indent: string): string {
  let heading = "";
  return text
    .split("\n")
    .flatMap((line) => {
      if (/[\\/]$/.test(line)) {
        heading = line;
        return [];
      }
      return line.startsWith(indent) ? [heading + line.slice(indent.length)] : [line];
    })
    .join("\n");
}

function report(
  samples: readonly Sample[],
  name: string,
  encode: (text: string) => string,
  decode: (text: string) => string,
): void {
  const restored = samples.filter(({ text }) => decode(encode(text)) === text);
  const saved = restored.map(({ text }) => reduction(text, encode(text)));
  row(
    name,
    `${describe(saved)}, restored ${String(restored.length)}/${String(samples.length)}`,
  );
}

const HIT_LAYOUTS: readonly HitLayout[] = [
  { name: "heading", gap: "", indent: "", keepSingles: false },
  { name: "heading, single hits untouched", gap: "", indent: "", keepSingles: true },
  {
    name: "heading, blank line between files",
    gap: "\n",
    indent: "",
    keepSingles: false,
  },
  { name: "heading, indented hits", gap: "", indent: " ", keepSingles: false },
];

for (const context of [0, 2]) {
  const samples = searchSamples(context);
  console.log(`Search hits, ${String(context)} context lines`);
  for (const layout of HIT_LAYOUTS) {
    report(
      samples,
      layout.name,
      (text) => groupHits(text, layout),
      (text) => ungroupHits(text, layout),
    );
  }
}
for (const order of ["sorted", "shuffled"] as const) {
  const samples = pathListSamples(order);
  console.log(`Path lists, ${order}`);
  for (const indent of [" ", "  ", "\t"]) {
    report(
      samples,
      `directory heading, indent ${JSON.stringify(indent)}`,
      (text) => groupPaths(text, indent),
      (text) => ungroupPaths(text, indent),
    );
  }
}

/** Reads hits the way a person does: the last file name printed above an entry applies. */
function answers(text: string): string[] {
  let heading = "";
  return text.split("\n").flatMap((line) => {
    const full = HIT.exec(line);
    const entry = /^(\d+)([:-])(.*)$/.exec(line);
    if (entry) return [[heading, entry[1], entry[2], entry[3]].join("|")];
    if (full) return [[full[1], full[3], full[2], full[4]].join("|")];
    if (line !== "--") heading = line;
    return [];
  });
}

/** The same for path lists: an indented name belongs to the directory above it. */
function listedPaths(text: string): string[] {
  let directory = "";
  return text.split("\n").flatMap((line) => {
    if (/[\\/]$/.test(line)) directory = line;
    else return [line.startsWith(" ") ? directory + line.slice(1) : line];
    return [];
  });
}

function strategyOutput(text: string): string {
  const outcome = searchGroupingStrategy.apply(text, {
    contentType: "log",
    canRetain: false,
    retain: () => Promise.reject(new Error("not available")),
  });
  if (outcome instanceof Promise) throw new Error("expected a synchronous outcome");
  return outcome.status === "optimized" ? outcome.content : text;
}

console.log("Production strategy (unchanged results count as 0%)");
for (const [name, samples, read] of [
  ["search hits, no context", searchSamples(0), answers],
  ["search hits, 2 context lines", searchSamples(2), answers],
  ["path lists, sorted", pathListSamples("sorted"), listedPaths],
  ["path lists, shuffled", pathListSamples("shuffled"), listedPaths],
] as const) {
  const results = samples.map(({ text }) => ({ text, result: strategyOutput(text) }));
  const correct = results.filter(
    ({ text, result }) => read(text).join("\n") === read(result).join("\n"),
  ).length;
  row(name, describe(results.map(({ text, result }) => reduction(text, result))));
  row("", `path, line and text read back ${String(correct)}/${String(samples.length)}`);
}
const others = [
  ...readTree("src", [".ts"]),
  ...readTree("docs", [".md"]),
  ...readTree("test", [".ts"]),
];
const touched = others.filter(({ text }) => strategyOutput(text) !== text).length;
row("source and Markdown files changed", `${String(touched)}/${String(others.length)}`);

const largest = searchSamples(2).sort((a, b) => b.text.length - a.text.length)[0];
if (largest) {
  const elapsed = latency(() => strategyOutput(largest.text));
  row(
    "latency",
    `${elapsed.toFixed(2)} ms for ${String(largest.text.length)} characters`,
  );
}
