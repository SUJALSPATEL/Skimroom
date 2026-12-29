/** Shared helpers for the code and search experiments. Nothing here ships. */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encode } from "gpt-tokenizer/encoding/o200k_base";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Estimated tokens (o200k_base). */
export function tokens(text: string): number {
  return encode(text, { allowedSpecial: "all" }).length;
}

export function reduction(before: string, after: string): number {
  const original = tokens(before);
  return original === 0 ? 0 : (original - tokens(after)) / original;
}

export interface SourceFile {
  /** Repository-relative path with forward slashes. */
  readonly path: string;
  readonly text: string;
}

/** Every file below `dir` with one of the extensions, in sorted path order. */
export function readTree(dir: string, extensions: readonly string[]): SourceFile[] {
  return readdirSync(path.join(REPO, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extensions.includes(path.extname(entry.name)))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => ({
      path: path.relative(REPO, file).replaceAll("\\", "/"),
      text: readFileSync(file, "utf8"),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function fixture(name: string): SourceFile {
  const file = `experiments/code-search/fixtures/${name}`;
  return { path: file, text: readFileSync(path.join(REPO, file), "utf8") };
}

/** Git output, or undefined when the history is not available (shallow clone). */
export function git(...args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", REPO, ...args], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
export function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** A listing as `cat -n` and file-reading tools print it. */
export function number(text: string, first = 1): string {
  return text
    .split("\n")
    .map((line, index) => `${String(first + index).padStart(6)}\t${line}`)
    .join("\n");
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  const upper = sorted[Math.floor(middle)] ?? 0;
  return Number.isInteger(middle) ? ((sorted[middle - 1] ?? 0) + upper) / 2 : upper;
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

/** `n=5 median 20.0% (10.0% to 30.0%)` */
export function describe(values: readonly number[]): string {
  if (values.length === 0) return "n=0";
  const range = `${percent(Math.min(...values))} to ${percent(Math.max(...values))}`;
  return `n=${String(values.length)} median ${percent(median(values))} (${range})`;
}

export function ratio(part: number, whole: number): string {
  return `${String(part)}/${String(whole)} (${percent(whole === 0 ? 0 : part / whole)})`;
}

/** Milliseconds per call, median of several runs. */
export function latency(run: () => unknown, runs = 7): number {
  const times: number[] = [];
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    run();
    times.push(performance.now() - start);
  }
  return median(times);
}

export function row(label: string, value: string): void {
  console.log(`  ${label.padEnd(46)} ${value}`);
}
