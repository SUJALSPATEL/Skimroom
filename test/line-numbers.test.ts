import { describe, expect, it } from "vitest";
import { createOptimizer } from "../src/engine/engine.js";
import {
  expandLineNumbers,
  lineNumbersStrategy,
} from "../src/strategies/line-numbers.js";
import type { StrategyOutcome } from "../src/strategies/strategy.js";

function run(content: string): StrategyOutcome {
  const outcome = lineNumbersStrategy.apply(content, {
    contentType: "log",
    canRetain: false,
    retain: () => Promise.reject(new Error("a lossless strategy must not retain")),
  });
  if (outcome instanceof Promise) throw new Error("expected a synchronous outcome");
  return outcome;
}

function optimized(content: string): string {
  const outcome = run(content);
  if (outcome.status !== "optimized") throw new Error(outcome.message);
  return outcome.content;
}

interface Form {
  readonly first?: number;
  readonly width?: number;
  readonly separator?: string;
}

function list(code: readonly string[], form: Form = {}): string {
  const { first = 1, width = 0, separator = "\t" } = form;
  return code
    .map((line, index) => String(first + index).padStart(width) + separator + line)
    .join("\n");
}

/** Code with nested blocks and blank lines. */
function source(length: number): string[] {
  const body = ["function load() {", "  if (ready) {", "    run();", "  }", "}", ""];
  return Array.from({ length }, (_, index) => body[index % body.length] ?? "");
}

/** Seeded generator (mulberry32), so a failure can be reproduced. */
function random(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * limit);
  };
}

describe("line-numbers: format", () => {
  it("numbers the first, every tenth and the last line, and keeps every separator", () => {
    const code = source(75);
    const output = optimized(list(code, { first: 8 })).split("\n");
    expect(output[0]).toBe(
      "[skimroom: lines 8-82, every 10th numbered; code starts after the first tab]",
    );
    const body = output.slice(1);
    expect(body.slice(0, 4)).toEqual([
      "8\tfunction load() {",
      "\t  if (ready) {",
      "10\t    run();",
      "\t  }",
    ]);
    const numbers = body.map((line) => /^\d+/.exec(line)?.[0]).filter(Boolean);
    expect(numbers).toEqual(["8", "10", "20", "30", "40", "50", "60", "70", "80", "82"]);
    // One rule finds the code on every line.
    expect(body.map((line) => line.slice(line.indexOf("\t") + 1))).toEqual(code);
  });

  it("supports the arrow separator and padding", () => {
    const input = list(source(120), { width: 6, separator: "→" });
    const output = optimized(input);
    expect(output.split("\n").slice(0, 3)).toEqual([
      "[skimroom: lines 1-120, every 10th numbered; code starts after the first →]",
      "     1→function load() {",
      "→  if (ready) {",
    ]);
    expect(expandLineNumbers(output)).toBe(input);
  });

  it("keeps code that looks like a numbered line or starts with a tab", () => {
    const code = source(80);
    code[4] = "12\tfoo";
    code[5] = "\t12\tfoo";
    code[6] = "→x";
    code[7] =
      "[skimroom: lines 1-9, every 10th numbered; code starts after the first tab]";
    const input = list(code);
    const output = optimized(input);
    expect(output.split("\n").slice(5, 9)).toEqual(
      [4, 5, 6, 7].map((index) => `\t${code[index] ?? ""}`),
    );
    expect(expandLineNumbers(output)).toBe(input);
  });

  it("leaves text around the listing as it was", () => {
    const listing = list(source(90), { first: 101 });
    const before = "<path>src/a.ts</path>\n\n";
    const after = "\n\n<system-reminder>\n  Check this file.\n</system-reminder>\n";
    const output = optimized(before + listing + after);
    expect(output.startsWith(`${before}[skimroom: lines 101-190,`)).toBe(true);
    expect(output.endsWith(`\n190\t${source(90)[89] ?? ""}${after}`)).toBe(true);
    expect(expandLineNumbers(output)).toBe(before + listing + after);
  });
});

describe("line-numbers: input that is left alone", () => {
  const code = source(100);
  it.each([
    ["a short listing", list(source(39))],
    ["a gap", `${list(code)}\n${list(code, { first: 102 })}`],
    ["two listings", `${list(code)}\n${list(code)}`],
    ["a numbered line in the text after it", `${list(code)}\n\n5\tother`],
    ["mixed separators", `${list(code)}\n101→x`],
    ["uneven padding", list(code, { width: 6 }).replace("    57\t", "  57\t")],
    ["leading zeros", list(code).replace("\n7\t", "\n07\t")],
    ["plain source", code.join("\n")],
    ["table rows", list(code.map((_, row) => `name ${String(row)}\t${String(row % 7)}`))],
    ["a table with a header", `id\tname\n${list(code)}`],
    ["a list of names", list(code.map((_, row) => `name ${String(row)}`))],
    ["empty input", ""],
  ])("%s", (_name, input) => {
    expect(run(input)).toMatchObject({ status: "unchanged" });
  });

  it("its own output", () => {
    expect(run(optimized(list(code)))).toMatchObject({ status: "unchanged" });
  });

  it("text before the listing that repeats the legend", () => {
    const legend = optimized(list(code)).split("\n")[0] ?? "";
    expect(run(`${legend}\n${list(code)}`)).toMatchObject({ status: "unchanged" });
  });
});

describe("line-numbers: exact round trip", () => {
  const LINES = [
    "",
    "  ",
    "\t",
    "\t\treturn x;",
    "    pass",
    "12\tfoo",
    "→",
    "10→x",
    "\r",
    "naïve = 'π → 日本語 🚀'",
    "trailing  ",
    "--",
    "\u2028",
    "}",
  ];
  const AROUND = ["", "note\n", "<file>\n\n", "\n"];

  it("restores every generated listing and shows all code verbatim", () => {
    let changed = 0;
    for (let seed = 1; seed <= 3000; seed += 1) {
      const next = random(seed);
      const pick = (from: readonly string[]): string => from[next(from.length)] ?? "";
      const separator = seed % 2 === 0 ? "\t" : "→";
      const ending = seed % 5 === 0 ? "\r" : "";
      const code = Array.from({ length: 30 + next(150) }, () => pick(LINES) + ending);
      const first = next(4) === 0 ? 99_950 + next(100) : next(1200);
      const listing = list(code, { first, width: next(2) * 6, separator });
      const input = `${pick(AROUND)}${listing}${next(2) === 0 ? "" : `\n${pick(AROUND)}`}`;

      const outcome = run(input);
      if (outcome.status === "unchanged") continue;
      changed += 1;
      expect(expandLineNumbers(outcome.content), `seed ${String(seed)}`).toBe(input);
      const lines = outcome.content.split("\n");
      const at = lines.findIndex((line) => line.startsWith("[skimroom: lines"));
      const shown = lines.slice(at + 1, at + 1 + code.length);
      expect(shown.map((line) => line.slice(line.indexOf(separator) + 1))).toEqual(code);
    }
    expect(changed).toBeGreaterThan(2000);
  });

  it("handles a large listing in linear time", () => {
    const input = list(source(200_000));
    const started = performance.now();
    expect(expandLineNumbers(optimized(input)) === input).toBe(true);
    run(`${" ".repeat(1_000_000)}x\n${"1".repeat(1_000_000)}`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

it("line-numbers runs without a store and is reported as lossless", async () => {
  expect(lineNumbersStrategy.metadata).toMatchObject({
    name: "line-numbers",
    lossless: true,
    requiresStorage: false,
    supportedContentTypes: ["log"],
  });
  const content = list(source(100));
  const optimize = createOptimizer([lineNumbersStrategy]);
  const result = await optimize({ content, contentType: "log" });
  expect(expandLineNumbers(result.optimizedContent)).toBe(content);
  expect(result.changed).toBe(true);
  expect(result.originalRetained).toBe(false);
});
