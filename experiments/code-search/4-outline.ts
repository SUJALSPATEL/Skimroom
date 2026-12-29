/**
 * Experiment 4 (aggressive): source files with long function bodies replaced by a marker
 * that names the omitted line range. TypeScript uses the compiler's parser; Python and Go
 * use indentation and closing-brace heuristics. Never a production candidate as it stands.
 */
import ts from "typescript";
import {
  describe,
  fixture,
  latency,
  ratio,
  readTree,
  reduction,
  row,
  seeded,
  type SourceFile,
} from "./lib.js";

/** Zero-based, inclusive range of omitted lines. */
interface Range {
  readonly from: number;
  readonly to: number;
}

function typescriptBodies(text: string, minLines: number): Range[] {
  const source = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const line = (position: number): number =>
    source.getLineAndCharacterOfPosition(position).line;
  const ranges: Range[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) && "body" in node && node.body !== undefined) {
      const body = node.body as ts.Node;
      if (ts.isBlock(body)) {
        const from = line(body.getStart(source)) + 1;
        const to = line(body.getEnd()) - 1;
        if (to - from + 1 >= minLines) {
          ranges.push({ from, to });
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ranges;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

function pythonBodies(text: string, minLines: number): Range[] {
  const lines = text.split("\n");
  const ranges: Range[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? "";
    if (!/^\s*(?:async\s+)?def\s/.test(line)) continue;
    let from = at;
    while (from < lines.length && !/:\s*(?:#.*)?$/.test(lines[from] ?? "")) from += 1;
    from += 1;
    let to = from - 1;
    for (let next = from; next < lines.length; next += 1) {
      const body = lines[next] ?? "";
      if (body.trim() === "") continue;
      if (indentOf(body) <= indentOf(line)) break;
      to = next;
    }
    if (to - from + 1 >= minLines) {
      ranges.push({ from, to });
      at = to;
    }
  }
  return ranges;
}

function goBodies(text: string, minLines: number): Range[] {
  const lines = text.split("\n");
  return lines.flatMap((line, at) => {
    if (!/^func\s.*\{$/.test(line)) return [];
    const end = lines.indexOf("}", at);
    return end - at - 1 >= minLines ? [{ from: at + 1, to: end - 1 }] : [];
  });
}

const MARKER = /^\s*\[lines (\d+)-(\d+) omitted\]$/;

function outline(text: string, ranges: readonly Range[]): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let at = 0;
  for (const { from, to } of ranges) {
    out.push(...lines.slice(at, from));
    const indent = " ".repeat(indentOf(lines[from] ?? ""));
    out.push(`${indent}[lines ${String(from + 1)}-${String(to + 1)} omitted]`);
    at = to + 1;
  }
  return [...out, ...lines.slice(at)].join("\n");
}

/** Fills the markers from the original: shows that the ranges are exact. */
function fill(result: string, original: string): string {
  const lines = original.split("\n");
  return result
    .split("\n")
    .flatMap((line) => {
      const match = MARKER.exec(line);
      return match ? lines.slice(Number(match[1]) - 1, Number(match[2])) : [line];
    })
    .join("\n");
}

const SYMBOL =
  /\b(?:function\*?|class|interface|type|def|func(?: \([^)]*\))?|const)\s+([A-Za-z_]\w*)/g;

function names(text: string, pattern: RegExp): string[] {
  return [...new Set([...text.matchAll(pattern)].map((match) => match[1] ?? match[0]))];
}

function evaluate(
  name: string,
  files: readonly SourceFile[],
  find: (text: string, minLines: number) => Range[],
  minLines: number,
): void {
  const saved: number[] = [];
  const kept = { symbols: 0, failures: 0, edits: 0 };
  const total = { symbols: 0, failures: 0, edits: 0 };
  let exact = 0;
  const random = seeded(11);
  for (const { text } of files) {
    const result = outline(text, find(text, minLines));
    saved.push(reduction(text, result));
    if (fill(result, text) === text) exact += 1;
    const symbols = names(text, SYMBOL);
    total.symbols += symbols.length;
    const seen = new Set(names(result, SYMBOL));
    kept.symbols += symbols.filter((symbol) => seen.has(symbol)).length;
    const raise = /\b(?:throw new|raise|return fmt\.Errorf|errors\.New)\b/g;
    total.failures += text.match(raise)?.length ?? 0;
    kept.failures += result.match(raise)?.length ?? 0;
    const lines = text.split("\n");
    for (let index = 0; index < 25; index += 1) {
      const at = Math.floor(random() * Math.max(1, lines.length - 3));
      total.edits += 1;
      if (result.includes(lines.slice(at, at + 3).join("\n"))) kept.edits += 1;
    }
  }
  row(`${name}, bodies of ${String(minLines)}+ lines`, describe(saved));
  row("", `line ranges exact ${String(exact)}/${String(files.length)}`);
  row("", `symbol names visible ${ratio(kept.symbols, total.symbols)}`);
  row("", `error paths visible ${ratio(kept.failures, total.failures)}`);
  row("", `edits possible without retrieval ${ratio(kept.edits, total.edits)}`);
}

const typescript = readTree("src", [".ts"]).filter(({ text }) => text.length > 1000);
console.log("Outlines");
for (const minLines of [5, 20]) {
  evaluate("TypeScript", typescript, typescriptBodies, minLines);
}
evaluate("Python", [fixture("inventory.py")], pythonBodies, 5);
evaluate("Go", [fixture("queue.go")], goBodies, 5);
const longest = typescript.reduce((a, b) => (a.text.length > b.text.length ? a : b));
row(
  "latency (TypeScript parser)",
  `${latency(() => typescriptBodies(longest.text, 5)).toFixed(1)} ms for ${String(longest.text.length)} characters`,
);
