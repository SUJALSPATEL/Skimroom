import {
  omittedTests,
  parseCounts,
  PassingTests,
  rejectUnclear,
  requireEqual,
} from "./counts.js";
import { isDiagnostic } from "./diagnostics.js";
import { Mismatch, textAt, type Claim, type Line } from "./document.js";

/** The lines between the previous test summary and the one being looked at. */
export interface Window {
  readonly start: number;
  /** Line of the summary that the runner's name was recognised by. */
  readonly summary: number;
}

/** Vitest prints durations from here on in another colour, as "slow". */
const VITEST_SLOW_MS = 300;
/** Jest's own default for a slow test, also used for runners that have none. */
const SLOW_MS = 5000;

const indentOf = (text: string): number => text.length - text.trimStart().length;

const VITEST_FILE =
  /^ [✓√❯×↓] (?:\S.* )?\S+\s+\((\d+) tests?((?: \| \d+ [a-z ]+)*)\)(?:\s+\d+ms)?(?: \d+ MB heap used)?$/;
const VITEST_FLAT = /^ ([✓√×↓□]) (\S.*?) > (.+)$/;
const VITEST_NESTED = /^( {3,})([✓√×↓□❯]) (\S.*)$/;
const DURATION = /\s(\d+)ms$/;
const VITEST_GLUED = /\S +[✓√] \S.*(?: > |\d+ms$)/;
const VITEST_NOTE = /\((?:retry|repeat) x\d+\)|MB heap used$/;

const vitestStatus = (symbol: string): string =>
  symbol === "×"
    ? "failed"
    : symbol === "↓"
      ? "skipped"
      : symbol === "□"
        ? "todo"
        : "passed";

/** ` Test Files  1 failed | 2 passed (3)`, always followed by the line of the tests. */
export function isVitestSummary(lines: readonly Line[], at: number): boolean {
  return (
    /^ {1,2}Test Files {2}\d.* \(\d+\)$/.test(textAt(lines, at)) &&
    /^ {6,7}Tests {2}\d.* \(\d+\)$/.test(textAt(lines, at + 1))
  );
}

function vitestTotals(text: string): {
  counts: ReadonlyMap<string, number>;
  all: number;
} {
  const match = /^\s+(?:Test Files|Tests) {2}(.*) \((\d+)\)$/.exec(text);
  const counts = parseCounts(match?.[1] ?? "", "|");
  if (counts === undefined) {
    throw new Mismatch("Unreadable Vitest summary");
  }
  return { counts, all: Number(match?.[2]) };
}

export function parseVitest(lines: readonly Line[], window: Window): Claim | undefined {
  const headers: number[] = [];
  for (let at = window.start; at < window.summary; at += 1) {
    if (/^ {1,2}(?:RUN|DEV) {2}v\d+\.\d+\.\S+ /.test(textAt(lines, at))) {
      headers.push(at);
    }
  }
  const start = headers[0];
  if (start === undefined || headers.length > 1) {
    throw new Mismatch("A Vitest summary without exactly one start line");
  }

  const files = vitestTotals(textAt(lines, window.summary));
  const tests = vitestTotals(textAt(lines, window.summary + 1));
  let end = window.summary + 1;
  while (
    /^ {2,}(?:Type Errors|Errors|Start at|Duration) {2}/.test(textAt(lines, end + 1))
  ) {
    end += 1;
  }

  const passing = new PassingTests();
  const flat: number[] = [];
  const fileLines: number[] = [];
  for (let at = start + 1; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    if (VITEST_FILE.test(text)) {
      fileLines.push(at);
    } else if (VITEST_FLAT.test(text)) {
      flat.push(at);
    } else if (!VITEST_NESTED.test(text)) {
      rejectUnclear(text, VITEST_GLUED);
    }
  }
  if (flat.length > 0 && fileLines.length > 0) {
    throw new Mismatch("Two Vitest layouts in one run");
  }
  if (flat.length === 0 && fileLines.length === 0) {
    return undefined; // The dot reporter, for example: nothing to prove, nothing to do.
  }

  if (flat.length > 0) {
    const found = new Map<string, number>();
    for (const at of flat) {
      const [, symbol = "", file = "", name = ""] =
        VITEST_FLAT.exec(textAt(lines, at)) ?? [];
      const status = vitestStatus(symbol);
      found.set(status, (found.get(status) ?? 0) + 1);
      if (status === "passed") {
        const slow = Number(DURATION.exec(name)?.[1] ?? 0) >= VITEST_SLOW_MS;
        passing.add(
          file,
          [at],
          [textAt(lines, at)],
          (count) => ` ${symbol} ${file} ${omittedTests(count)}`,
          slow || VITEST_NOTE.test(name),
        );
      }
    }
    for (const status of ["passed", "failed", "skipped", "todo"]) {
      requireEqual(
        `Vitest ${status}`,
        found.get(status) ?? 0,
        tests.counts.get(status) ?? 0,
      );
    }
    requireEqual("Vitest tests", flat.length, tests.all);
  } else {
    requireEqual("Vitest files", fileLines.length, files.all);
    let all = 0;
    fileLines.forEach((at, position) => {
      all += Number(VITEST_FILE.exec(textAt(lines, at))?.[1]);
      vitestFile(lines, at, fileLines[position + 1] ?? window.summary, passing);
    });
    requireEqual("Vitest tests", all, tests.all);
  }
  return { format: "vitest", groups: passing.groups(), colour: { start, end } };
}

/**
 * The tests listed below one file. Vitest lists all of them (tree reporter, or a
 * file with a failure) or only the slow ones; only a complete list proves anything.
 */
function vitestFile(
  lines: readonly Line[],
  file: number,
  end: number,
  passing: PassingTests,
): void {
  const [, total = "", states = ""] = VITEST_FILE.exec(textAt(lines, file)) ?? [];
  const stated =
    states === "" ? new Map<string, number>() : parseCounts(states.slice(3), "|");

  interface Entry {
    readonly at: number;
    readonly indent: number;
    readonly symbol: string;
    readonly name: string;
  }
  const entries: Entry[] = [];
  for (let at = file + 1; at < end; at += 1) {
    // The list is over at the first blank line or captured output. What follows was
    // printed by the tests and may look just like results.
    if (/^\s*$|^std(?:out|err) \| /.test(textAt(lines, at))) {
      break;
    }
    const match = VITEST_NESTED.exec(textAt(lines, at));
    if (match !== null) {
      const [, spaces = "", symbol = "", name = ""] = match;
      entries.push({ at, indent: spaces.length, symbol, name });
    }
  }
  const isSuite = ({ name }: Entry, index: number): boolean =>
    / \(\d+\)$/.test(name) &&
    (entries[index + 1]?.indent ?? 0) > (entries[index]?.indent ?? 0);

  const found = new Map<string, number>();
  const tests = entries.filter((entry, index) => !isSuite(entry, index));
  for (const { symbol } of tests) {
    const status = symbol === "❯" ? "unknown" : vitestStatus(symbol);
    found.set(status, (found.get(status) ?? 0) + 1);
  }
  const complete =
    stated !== undefined &&
    tests.length === Number(total) &&
    ["failed", "skipped", "todo"].every(
      (status) => (found.get(status) ?? 0) === (stated.get(status) ?? 0),
    ) &&
    !found.has("unknown");
  if (!complete) {
    return;
  }

  const key = String(file);
  const omitted = new Set<number>();
  for (const { at, name, symbol } of tests) {
    if (vitestStatus(symbol) === "passed") {
      const slow = Number(DURATION.exec(name)?.[1] ?? 0) >= VITEST_SLOW_MS;
      const indent = " ".repeat(indentOf(textAt(lines, at)));
      const marker = (count: number): string => `${indent}${omittedTests(count)}`;
      const keep = slow || VITEST_NOTE.test(name);
      if (passing.add(key, [at], [textAt(lines, at)], marker, keep)) {
        omitted.add(at);
      }
    }
  }
  // A suite line states how many tests are below it. When exactly that many
  // follow and none of them stays, the line has nothing left to introduce.
  entries.forEach((entry, index) => {
    if (!isSuite(entry, index)) {
      return;
    }
    let next = index + 1;
    let below = 0;
    let gone = true;
    while ((entries[next]?.indent ?? 0) > entry.indent) {
      const child = entries[next];
      if (child !== undefined && !isSuite(child, next)) {
        below += 1;
        gone &&= omitted.has(child.at);
      }
      next += 1;
    }
    const stated = Number(/\((\d+)\)$/.exec(entry.name)?.[1]);
    if (gone && below === stated && !isDiagnostic(textAt(lines, entry.at))) {
      passing.addFrame(key, entry.at);
    }
  });
}

const JEST_FILE = /^(PASS|FAIL) {1,2}(?:\S.* )?\S+\.[cm]?[jt]sx?(?: \([\d.]+ m?s\))?$/;
/** Jest and Mocha indent results by two spaces or more. */
const INDENTED_GLUED = /\S {2,}[✓✔√] \S/;
const JEST_CONSOLE = /^ {2}console\.[a-z]+$/;
const JEST_TEST = /^ {2,}([✓√✕×○✎]) (.+)$/;

export function isJestSummary(lines: readonly Line[], at: number): boolean {
  return (
    /^Test Suites: \d.*, \d+ total$/.test(textAt(lines, at)) &&
    /^Tests: {7}\d.*, \d+ total$/.test(textAt(lines, at + 1))
  );
}

function jestTotals(text: string): ReadonlyMap<string, number> {
  const counts = parseCounts(text.replace(/^[A-Za-z ]+:/, "").replace(/ of /, ", "), ",");
  if (counts === undefined) {
    throw new Mismatch("Unreadable Jest summary");
  }
  return counts;
}

export function parseJest(lines: readonly Line[], window: Window): Claim | undefined {
  const suites = jestTotals(textAt(lines, window.summary));
  const tests = jestTotals(textAt(lines, window.summary + 1));
  const passing = new PassingTests();
  const files = { PASS: 0, FAIL: 0 };
  const found = new Map<string, number>();
  let start = -1;
  let file = -1;
  let inConsole = false;

  for (let at = window.start; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    const result = JEST_FILE.exec(text)?.[1];
    if (result !== undefined) {
      inConsole = false;
      files[result as "PASS" | "FAIL"] += 1;
      file = at;
      start = start === -1 ? at : start;
      continue;
    }
    // Printed by the tests, up to the frame that says where; it may look like results.
    if (inConsole || JEST_CONSOLE.test(text)) {
      inConsole = !/^ {6}at /.test(text);
      continue;
    }
    const test = JEST_TEST.exec(text);
    if (test === null) {
      rejectUnclear(text, INDENTED_GLUED);
      continue;
    }
    if (file === -1) {
      throw new Mismatch("A Jest test without its file");
    }
    const [, symbol = "", name = ""] = test;
    const status = { "✕": "failed", "×": "failed", "○": "skipped", "✎": "todo" }[symbol];
    found.set(status ?? "passed", (found.get(status ?? "passed") ?? 0) + 1);
    if (status === undefined) {
      const [, amount = "0", unit = ""] = /\(([\d.]+) (m?s)\)$/.exec(name) ?? [];
      const slow = Number(amount) * (unit === "s" ? 1000 : 1) >= SLOW_MS;
      const marker = (count: number): string => `    ${omittedTests(count)}`;
      passing.add(String(file), [at], [text], marker, slow);
    }
  }

  if (start === -1) {
    return undefined;
  }
  // For coding agents Jest leaves passed files out and prints failures only.
  if (files.PASS > 0 || found.size > 0) {
    requireEqual("Jest passed files", files.PASS, suites.get("passed") ?? 0);
  }
  // Jest repeats failed files at the end when there are many files.
  if (files.FAIL < (suites.get("failed") ?? 0)) {
    throw new Mismatch("Jest failed files are missing");
  }
  if (found.size > 0) {
    for (const status of ["passed", "failed", "skipped", "todo"]) {
      requireEqual(`Jest ${status}`, found.get(status) ?? 0, tests.get(status) ?? 0);
    }
  }
  let end = window.summary + 1;
  while (/^(?:Snapshots|Time): {3,}|^Ran all test suites/.test(textAt(lines, end + 1))) {
    end += 1;
  }
  return { format: "jest", groups: passing.groups(), colour: { start, end } };
}

export function isMochaSummary(lines: readonly Line[], at: number): boolean {
  return /^ {2}\d+ passing \(\d+(?:ms|s|m|h)\)$/.test(textAt(lines, at));
}

export function parseMocha(lines: readonly Line[], window: Window): Claim | undefined {
  const stated = { passing: 0, pending: 0, failing: 0 };
  let end = window.summary;
  for (let at = window.summary; at < window.summary + 3; at += 1) {
    const match = /^ {2}(\d+) (passing|pending|failing)\b/.exec(textAt(lines, at));
    if (match === null) {
      break;
    }
    stated[match[2] as keyof typeof stated] = Number(match[1]);
    end = at;
  }

  const passing = new PassingTests();
  const found = { passing: 0, pending: 0, failing: 0 };
  let start = -1;
  let suite = -1;
  for (let at = window.start; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    if (/^ {2}\S/.test(text) && !/^ {2}(?:[✓✔√-]|\d+\)) /.test(text)) {
      suite = at;
      start = start === -1 ? at : start;
      continue;
    }
    if (/^ {2,}[✓✔√] \S/.test(text)) {
      found.passing += 1;
      start = start === -1 ? at : start;
      const marker = (count: number): string =>
        `${" ".repeat(indentOf(text))}${omittedTests(count)}`;
      // Mocha prints a duration only for tests it considers slow.
      const slow = /\(\d+ms\)$/.test(text);
      passing.add(String(suite), [at], [text], marker, slow);
    } else if (/^ {2,}- \S/.test(text)) {
      found.pending += 1;
    } else if (/^ {2,}(\d+)\) \S/.exec(text)?.[1] === String(found.failing + 1)) {
      found.failing += 1;
    } else {
      rejectUnclear(text, INDENTED_GLUED);
    }
  }
  if (found.passing === 0) {
    return undefined; // Another reporter, which prints no line per test.
  }
  for (const status of ["passing", "pending", "failing"] as const) {
    requireEqual(`Mocha ${status}`, found[status], stated[status]);
  }
  return { format: "mocha", groups: passing.groups(), colour: { start, end } };
}

/** The numbers after a run of node's test runner: `ℹ pass 19` or `# pass 19`. */
function nodeTotals(lines: readonly Line[], summary: number, prefix: string) {
  const totals = new Map<string, number>();
  let end = summary;
  for (let at = summary; ; at += 1) {
    const match = /^(\S) ([a-z_]+)\s+(\d+(?:\.\d+)?)$/.exec(textAt(lines, at));
    if (match === null || match[1] !== prefix || totals.has(match[2] ?? "")) {
      break;
    }
    totals.set(match[2] ?? "", Number(match[3]));
    end = at;
  }
  return { totals, end };
}

/** `# tests 21` or `ℹ tests 21`, with the number of passed tests right below. */
export function isNodeSummary(
  lines: readonly Line[],
  at: number,
  prefix: "#" | "ℹ",
): boolean {
  const text = textAt(lines, at);
  return (
    text.startsWith(`${prefix} tests `) &&
    /^. tests\s+\d+$/.test(text) &&
    nodeTotals(lines, at, prefix).totals.has("pass")
  );
}

/** Tests against suites: only newer versions of node count suites on their own. */
function requireNodeTotals(
  totals: ReadonlyMap<string, number>,
  found: { passed: number; failed: number; other: number; parents: number },
): void {
  const suites = totals.get("suites") ?? 0;
  const { passed, failed, other, parents } = found;
  const stated = totals.get("tests") ?? 0;
  requireEqual("Tests", passed + failed + other + parents - suites, stated);
  if (parents === suites) {
    requireEqual("Passed tests", passed, totals.get("pass") ?? 0);
    requireEqual("Failed tests", failed, totals.get("fail") ?? 0);
  } else if (parents < suites || passed > (totals.get("pass") ?? 0)) {
    throw new Mismatch("Suites and tests do not add up");
  }
}

const NODE_SPEC = /^( *)([▶✔✖﹣⚠]) (\S.*?) \((\d+(?:\.\d+)?)ms\)( # .*)?$/;
const NODE_GLUED = /\S *✔ .*\(\d+(?:\.\d+)?ms\)/;
const NODE_OPEN = /^( *)▶ (\S.*)$/;

export function parseNodeSpec(lines: readonly Line[], window: Window): Claim {
  const { totals, end } = nodeTotals(lines, window.summary, "ℹ");
  const passing = new PassingTests();
  const found = { passed: 0, failed: 0, other: 0, parents: 0 };
  interface Open {
    readonly at: number;
    readonly indent: number;
    readonly name: string;
    /** Passing tests and nested suites that may go when this suite passes. */
    tests: number[];
  }
  const open: Open[] = [];
  let start = -1;
  const omit = (key: string, tests: readonly number[]): void => {
    for (const test of tests) {
      const text = textAt(lines, test);
      const marker = (count: number): string =>
        `${" ".repeat(indentOf(text))}${omittedTests(count)}`;
      passing.add(key, [test], [text], marker);
    }
  };

  const topLevel: number[] = [];
  for (let at = window.start; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    const line = NODE_SPEC.exec(text);
    if (line === null) {
      const opened = NODE_OPEN.exec(text);
      if (opened !== null) {
        const [, spaces = "", name = ""] = opened;
        if (spaces.length !== open.length * 2) {
          throw new Mismatch("A suite at an unexpected depth");
        }
        open.push({ at, indent: spaces.length, name, tests: [] });
        start = start === -1 ? at : start;
      } else {
        rejectUnclear(text, NODE_GLUED);
      }
      continue;
    }
    const [, spaces = "", symbol = "", name = "", duration = "", directive] = line;
    start = start === -1 ? at : start;
    const suite = open.at(-1);
    if (suite !== undefined && suite.indent === spaces.length) {
      if (suite.name !== name) {
        throw new Mismatch("A suite that ends under another name");
      }
      open.pop();
      found.parents += 1;
      omit(String(suite.at), suite.tests);
      continue;
    }
    if (spaces.length !== open.length * 2 || symbol === "▶") {
      throw new Mismatch("A test at an unexpected depth");
    }
    if (symbol !== "✔" || directive !== undefined) {
      found[symbol === "✖" ? "failed" : "other"] += 1;
      continue;
    }
    found.passed += 1;
    if (Number(duration) < SLOW_MS) {
      (suite?.tests ?? topLevel).push(at);
    }
  }
  if (open.length > 0) {
    throw new Mismatch("A suite without an end");
  }
  requireNodeTotals(totals, found);
  omit("top", topLevel);
  return {
    format: "node-test",
    groups: passing.groups(),
    colour: { start: Math.max(start, window.start), end },
  };
}

const TAP_RESULT = /^( *)(ok|not ok) (\d+)(?:(?: -)? (.*))?$/;
const TAP_GLUED = /ok \d+ (?:- )?\S/;
const TAP_PLAN = /^( *)1\.\.(\d+)$/;
const TAP_SUBTEST = /^( *)# Subtest: (.*)$/;

/**
 * Test Anything Protocol, flat or nested. Results are numbered from 1 at each
 * level and a plan states how many there are, so every result is accounted for.
 */
export function parseTap(lines: readonly Line[], window: Window): Claim {
  const { totals, end: lastTotal } = nodeTotals(lines, window.summary, "#");
  const passing = new PassingTests();
  const found = { passed: 0, failed: 0, other: 0, parents: 0 };
  /** Results seen so far, per depth. */
  const results: number[] = [0];
  const plans: (number | undefined)[] = [undefined];
  /** Subtests that were announced and have no result yet. */
  const subtests: { at: number; name: string }[] = [];
  let start = -1;
  let end = lastTotal;

  const readPlan = (at: number): boolean => {
    const plan = TAP_PLAN.exec(textAt(lines, at));
    if (plan === null) {
      return false;
    }
    const depth = (plan[1] ?? "").length / 4;
    if (plans[depth] !== undefined || !(depth in results)) {
      throw new Mismatch("An unexpected TAP plan");
    }
    plans[depth] = Number(plan[2]);
    return true;
  };

  for (let at = window.start; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    if (/^TAP version 1[34]$/.test(text)) {
      if (start !== -1) {
        throw new Mismatch("Two TAP headers in one run");
      }
      start = at;
      continue;
    }
    if (readPlan(at)) {
      start = start === -1 ? at : start;
      continue;
    }
    const subtest = TAP_SUBTEST.exec(text);
    if (subtest !== null) {
      const depth = (subtest[1] ?? "").length / 4;
      if (depth !== subtests.length || depth > results.length) {
        throw new Mismatch("A TAP subtest at an unexpected depth");
      }
      if (depth === results.length) {
        results.push(0);
        plans.push(undefined);
      }
      subtests.push({ at, name: subtest[2] ?? "" });
      continue;
    }
    const result = TAP_RESULT.exec(text);
    if (result === null) {
      rejectUnclear(text, TAP_GLUED);
      continue;
    }
    start = start === -1 ? at : start;
    const [, spaces = "", state = "", number = "", name = ""] = result;
    const depth = spaces.length / 4;
    let parent = false;
    if (results.length === depth + 2) {
      requireEqual("TAP subtests", results.pop() ?? 0, plans.pop() ?? -1);
      parent = true;
    }
    if (results.length !== depth + 1) {
      throw new Mismatch("A TAP result at an unexpected depth");
    }
    requireEqual("TAP result number", Number(number), (results[depth] ?? 0) + 1);
    results[depth] = Number(number);

    let opener: { at: number; name: string } | undefined;
    if (subtests.length === depth + 1) {
      opener = subtests.pop();
    }
    if (subtests.length > depth) {
      throw new Mismatch("A TAP subtest without a result");
    }
    const directive = /(?:^| )# (?:SKIP|TODO)\b/i.test(name);
    if (parent) {
      found.parents += 1;
      continue;
    }
    if (state !== "ok" || directive) {
      found[state === "ok" || directive ? "other" : "failed"] += 1;
      continue;
    }
    found.passed += 1;
    const own = passingTapLines(lines, at, spaces, opener, name);
    if (own !== undefined) {
      const key = String(subtests.at(-1)?.at ?? "top");
      const marker = (count: number): string => `${spaces}${omittedTests(count)}`;
      passing.add(
        key,
        own,
        own.map((line) => textAt(lines, line)),
        marker,
      );
    }
  }

  // The plan may also come last: Mocha prints it below the totals.
  if (plans[0] === undefined && readPlan(lastTotal + 1)) {
    end = lastTotal + 1;
  }
  if (results.length !== 1 || subtests.length > 0) {
    throw new Mismatch("A TAP subtest without an end");
  }
  requireEqual("TAP results", results[0] ?? 0, plans[0] ?? -1);
  if (found.parents === 0 && !totals.has("skipped")) {
    // Runners other than node's leave skipped tests out of the number of tests.
    requireEqual("Passed tests", found.passed, totals.get("pass") ?? 0);
    requireEqual("Failed tests", found.failed, totals.get("fail") ?? 0);
  } else {
    requireNodeTotals(totals, found);
  }
  return {
    format: "tap",
    groups: passing.groups(),
    colour: { start: Math.max(start, window.start), end },
  };
}

/** The lines of one passing test, or nothing when they hold more than its duration. */
function passingTapLines(
  lines: readonly Line[],
  at: number,
  indent: string,
  opener: { at: number; name: string } | undefined,
  name: string,
): number[] | undefined {
  const own = [at];
  if (opener !== undefined) {
    if (opener.name !== name) {
      throw new Mismatch("A TAP subtest that ends under another name");
    }
    if (opener.at !== at - 1) {
      return undefined; // Something was printed in between: keep the test with it.
    }
    own.unshift(opener.at);
  }
  if (textAt(lines, at + 1) !== `${indent}  ---`) {
    return own;
  }
  own.push(at + 1);
  for (let line = at + 2; ; line += 1) {
    const text = textAt(lines, line);
    own.push(line);
    if (text === `${indent}  ...`) {
      return own;
    }
    const duration = /^ *duration_ms: (\d+(?:\.\d+)?)$/.exec(text)?.[1];
    const known = duration !== undefined || /^ *type: '(?:test|suite)'$/.test(text);
    if (!known || Number(duration ?? 0) >= SLOW_MS) {
      return undefined;
    }
  }
}
