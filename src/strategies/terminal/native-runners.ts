import {
  omittedTests,
  parseCounts,
  PassingTests,
  rejectUnclear,
  requireEqual,
} from "./counts.js";
import { isDiagnostic } from "./diagnostics.js";
import { Mismatch, textAt, type Claim, type Line, type Rewrite } from "./document.js";
import type { Window } from "./js-runners.js";

/** `==== 1 failed, 16 passed, 1 warning in 0.89s ====` */
const PYTEST_SUMMARY = /^=+ (\d.*?) in \d+\.\d+s(?: \(\d+:\d\d:\d\d\))? =+$/;
const PYTEST_START = /^=+ test session starts(?: \(.*\))? =+$/;
const PYTEST_SECTION = /^=+ .+ =+$/;
const PYTEST_COLLECTED =
  /^(?:collecting \.\.\. )?collected (\d+) items?((?: \/ \d+ [a-z]+)*)$/;
const PYTEST_WORKERS = /^\d+ workers? \[(\d+) items?\]$/;
const PYTEST_STATUS = "PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR";
/**
 * A name has spaces only inside the brackets of its parameters. With `-s`, what a
 * test prints lands between its name and the result, and must not pass as the name.
 */
const PYTEST_NAME = "[^\\s[]+(?:\\[(?:\\S*|[^\\]]*)\\])?";
const PYTEST_PATH = "\\S(?:(?!::).)*";
const PYTEST_VERBOSE = new RegExp(
  `^(${PYTEST_PATH})::(${PYTEST_NAME}) (${PYTEST_STATUS})(?: \\(.*\\))?(?: +\\[ *\\d+%\\])?$`,
);
const PYTEST_XDIST = new RegExp(
  `^\\[gw\\d+\\] \\[ *\\d+%\\] (${PYTEST_STATUS}) (${PYTEST_PATH})::(${PYTEST_NAME}) *$`,
);
const PYTEST_DOTS = /^(\S.*\.py )?([.FEsxX]+)( +\[ *(\d+)%\])$/;

const PYTEST_WORDS: Readonly<Record<string, string>> = {
  PASSED: "passed",
  FAILED: "failed",
  SKIPPED: "skipped",
  XFAIL: "xfailed",
  XPASS: "xpassed",
  ERROR: "errors",
  ".": "passed",
  F: "failed",
  s: "skipped",
  x: "xfailed",
  X: "xpassed",
  E: "errors",
};

export function isPytestSummary(lines: readonly Line[], at: number): boolean {
  const text = textAt(lines, at);
  return text.startsWith("=") && PYTEST_SUMMARY.test(text);
}

export function parsePytest(lines: readonly Line[], window: Window): Claim | undefined {
  const stated = new Map(
    parseCounts(PYTEST_SUMMARY.exec(textAt(lines, window.summary))?.[1] ?? "", ","),
  );
  stated.set("errors", stated.get("errors") ?? stated.get("error") ?? 0);

  let start = -1;
  let collectedAt = -1;
  let selected = 0;
  /** Files that were skipped or broken while collecting have no result line. */
  const atCollection = new Map<string, number>();
  for (let at = window.start; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    if (PYTEST_START.test(text)) {
      if (start !== -1) {
        throw new Mismatch("Two pytest sessions with one summary");
      }
      start = at;
    }
    const collected = PYTEST_COLLECTED.exec(text) ?? PYTEST_WORKERS.exec(text);
    if (collected !== null && start !== -1 && collectedAt === -1) {
      collectedAt = at;
      selected = Number(collected[1]);
      for (const [, count, word] of (collected[2] ?? "").matchAll(/(\d+) ([a-z]+)/g)) {
        atCollection.set(word ?? "", Number(count));
      }
      selected = atCollection.get("selected") ?? selected;
    }
  }
  if (start === -1 || collectedAt === -1) {
    throw new Mismatch("A pytest summary without the start of its session");
  }

  const passing = new PassingTests();
  const rewrites: Rewrite[] = [];
  const found = new Map<string, number>();
  const count = (word: string): void => {
    found.set(word, (found.get(word) ?? 0) + 1);
  };
  let verbose = 0;
  let dots = 0;
  let percent = 0;
  let at = collectedAt + 1;
  for (; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    if (PYTEST_SECTION.test(text)) {
      break;
    }
    const progress = PYTEST_DOTS.exec(text);
    if (progress !== null) {
      const [, , letters = "", suffix = "", reached = ""] = progress;
      dots += 1;
      if (Number(reached) < percent) {
        throw new Mismatch("pytest progress that goes backwards");
      }
      percent = Number(reached);
      for (const letter of letters) {
        count(PYTEST_WORDS[letter] ?? "");
      }
      if (!isDiagnostic(text)) {
        rewrites.push({ line: at, text: text.slice(0, text.length - suffix.length) });
      }
      continue;
    }
    const plain = PYTEST_VERBOSE.exec(text);
    const worker = plain === null ? PYTEST_XDIST.exec(text) : null;
    const file = plain?.[1] ?? worker?.[2];
    const status = plain?.[3] ?? worker?.[1];
    if (file === undefined || status === undefined) {
      rejectUnclear(text, /\bPASSED\b/);
      continue;
    }
    verbose += 1;
    count(PYTEST_WORDS[status] ?? "");
    if (status === "PASSED") {
      passing.add(file, [at], [text], (tests) => `${file}: ${omittedTests(tests)}`);
    }
  }
  if (verbose === 0 && dots === 0) {
    return undefined;
  }
  if (verbose > 0 && dots > 0) {
    throw new Mismatch("Two pytest layouts in one session");
  }

  let results = 0;
  for (const word of ["passed", "failed", "skipped", "xfailed", "xpassed", "errors"]) {
    const lost =
      atCollection.get(word) ?? (word === "errors" && atCollection.get("error"));
    requireEqual(
      `pytest ${word}`,
      (found.get(word) ?? 0) + (lost || 0),
      stated.get(word) ?? 0,
    );
    results += found.get(word) ?? 0;
  }
  // An error while tearing down comes on top of the result of the same test.
  const stopped = (): boolean => {
    for (let line = at; line < window.summary; line += 1) {
      if (/^!+ .+ !+$/.test(textAt(lines, line))) {
        return true;
      }
    }
    return false;
  };
  const surplus = results - selected;
  if (surplus > (found.get("errors") ?? 0) || (surplus < 0 && !stopped())) {
    requireEqual("pytest tests", results, selected);
  }
  return {
    format: "pytest",
    groups: passing.groups(),
    rewrites,
    colour: { start, end: window.summary },
    ...(rewrites.length > 0 && { remarks: ["pytest progress percentages"] }),
  };
}

const CARGO_SUMMARY =
  /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; \d+ filtered out(?:; finished in \d+\.\d+s)?$/;
const CARGO_START = /^running (\d+) tests?$/;
const CARGO_TEST =
  /^test (\S(?:(?! \.\.\. ).)*) \.\.\. (ok|FAILED|ignored|bench:)(?:, .*| +[\d,]+ ns\/iter.*| <\d+\.\d+s>)?$/;

/** With `--nocapture`, output lands between the name of a test and its result. */
const CARGO_GLUED = /^test \S.* \.\.\. (?!$)|\btest \S+ \.\.\. ok$/;

export function isCargoSummary(lines: readonly Line[], at: number): boolean {
  const text = textAt(lines, at);
  return text.startsWith("test result: ") && CARGO_SUMMARY.test(text);
}

export function parseCargoTest(
  lines: readonly Line[],
  window: Window,
): Claim | undefined {
  const [, passed, failed, ignored, measured] =
    CARGO_SUMMARY.exec(textAt(lines, window.summary)) ?? [];
  let start = -1;
  for (let at = window.start; at < window.summary; at += 1) {
    if (CARGO_START.test(textAt(lines, at))) {
      if (start !== -1) {
        throw new Mismatch("Two test binaries with one result");
      }
      start = at;
    }
  }
  if (start === -1) {
    throw new Mismatch("A cargo test result without its start");
  }

  const passing = new PassingTests();
  const found = new Map<string, number>();
  const names = new Set<string>();
  for (let at = start + 1; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    const [, name = "", state = ""] = CARGO_TEST.exec(text) ?? [];
    if (state === "") {
      rejectUnclear(text, CARGO_GLUED);
      continue;
    }
    if (names.has(name)) {
      throw new Mismatch("Two results for one cargo test");
    }
    names.add(name);
    found.set(state, (found.get(state) ?? 0) + 1);
    if (state === "ok") {
      passing.add("", [at], [text], omittedTests);
    }
  }
  requireEqual("cargo passed", found.get("ok") ?? 0, Number(passed));
  requireEqual("cargo failed", found.get("FAILED") ?? 0, Number(failed));
  requireEqual("cargo ignored", found.get("ignored") ?? 0, Number(ignored));
  requireEqual("cargo measured", found.get("bench:") ?? 0, Number(measured));
  requireEqual(
    "cargo tests",
    names.size,
    Number(CARGO_START.exec(textAt(lines, start))?.[1]),
  );
  return {
    format: "cargo-test",
    groups: passing.groups(),
    colour: { start, end: window.summary },
  };
}

/** `ok  <tab>example.com/pkg<tab>0.012s`; a failed package starts with `FAIL`. */
const GO_SUMMARY = /^(?:ok {2}|FAIL)\t\S+\t(?:\d+\.\d+s|\(cached\))(?:\t.*)?$/;
const GO_START = /^=== (RUN|PAUSE|CONT|NAME) +(\S+)$/;
const GO_RESULT = /^( *)--- (PASS|FAIL|SKIP): (\S+) \((\d+\.\d+)s\)$/;
/** A test that took this long is worth seeing even though it passed. */
const GO_SLOW_SECONDS = 5;

export function isGoSummary(lines: readonly Line[], at: number): boolean {
  return GO_SUMMARY.test(textAt(lines, at));
}

/**
 * `go test -v`. There are no totals, but each test is named when it starts and
 * again with its result, so a name without both ends the attempt.
 */
export function parseGoTest(lines: readonly Line[], window: Window): Claim | undefined {
  interface Test {
    readonly frames: { at: number; bare: boolean }[];
    result?: string;
    resultAt: number;
    slow: boolean;
  }
  const tests = new Map<string, Test>();
  /** With `-count`, a name comes back after its earlier result. */
  const earlier: [string, Test][] = [];
  const isFrame = (at: number): boolean =>
    GO_START.test(textAt(lines, at)) || GO_RESULT.test(textAt(lines, at));
  let start = -1;

  for (let at = window.start; at < window.summary; at += 1) {
    const text = textAt(lines, at);
    const frame = GO_START.exec(text);
    if (frame !== null) {
      const [, verb = "", name = ""] = frame;
      let test = tests.get(name);
      start = start === -1 ? at : start;
      if (verb === "RUN" && test?.result !== undefined) {
        earlier.push([name, test]);
        test = undefined;
      }
      if ((verb === "RUN") !== (test === undefined)) {
        throw new Mismatch("A Go test that starts twice or never");
      }
      if (test?.result !== undefined) {
        throw new Mismatch("A Go test that continues after its result");
      }
      test ??= { frames: [], resultAt: -1, slow: false };
      tests.set(name, test);
      // Output below a frame belongs to that test, so the frame has to stay.
      const next = textAt(lines, at + 1);
      const bare = isFrame(at + 1) || /^(?:PASS|FAIL|coverage: .*)$/.test(next);
      test.frames.push({ at, bare });
      continue;
    }
    const result = GO_RESULT.exec(text);
    if (result !== null) {
      const [, spaces = "", state = "", name = "", seconds = ""] = result;
      const test = tests.get(name);
      if (test === undefined || test.result !== undefined) {
        throw new Mismatch("A Go test result without its test");
      }
      if (spaces.length !== (name.split("/").length - 1) * 4 && !name.includes("//")) {
        // Subtest names may hold slashes of their own; only less depth is possible.
        if (spaces.length > (name.split("/").length - 1) * 4 || spaces.length % 4 !== 0) {
          throw new Mismatch("A Go subtest at an unexpected depth");
        }
      }
      test.result = state;
      test.resultAt = at;
      test.slow = Number(seconds) >= GO_SLOW_SECONDS;
    }
  }
  if (tests.size === 0) {
    return undefined;
  }

  const passing = new PassingTests();
  for (const [name, test] of [...earlier, ...tests]) {
    if (test.result === undefined) {
      throw new Mismatch("A Go test without a result");
    }
    if (test.result !== "PASS" || test.slow) {
      continue;
    }
    // Log lines of a finished test follow its result, indented deeper.
    const own = textAt(lines, test.resultAt);
    const next = textAt(lines, test.resultAt + 1);
    const indent = own.length - own.trimStart().length;
    const logs = !isFrame(test.resultAt + 1) && next.startsWith(" ".repeat(indent + 1));
    if (logs || test.frames.some(({ bare }) => !bare)) {
      continue;
    }
    const frames = [...test.frames.map(({ at }) => at), test.resultAt];
    passing.add("", frames, [name], omittedTests);
  }
  return {
    format: "go-test",
    groups: passing.groups(),
    colour: { start, end: window.summary },
  };
}
