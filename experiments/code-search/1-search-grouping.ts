/**
 * Experiment 1: which regrouping layout of search hits and path lists saves most?
 * Every layout is decoded again, a layout that does not restore the input is not counted.
 */
import { describe, latency, reduction, row } from "./lib.js";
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

const largest = searchSamples(2).sort((a, b) => b.text.length - a.text.length)[0];
const plain = HIT_LAYOUTS[0];
if (largest && plain) {
  const elapsed = latency(() => groupHits(largest.text, plain));
  row(
    "latency",
    `${elapsed.toFixed(2)} ms for ${String(largest.text.length)} characters`,
  );
}
