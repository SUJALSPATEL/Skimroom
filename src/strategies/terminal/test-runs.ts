import { isDiagnostic } from "./diagnostics.js";
import {
  Mismatch,
  textAt,
  type Claim,
  type Line,
  type OmittedGroup,
} from "./document.js";
import {
  isJestSummary,
  isMochaSummary,
  isNodeSummary,
  isVitestSummary,
  parseJest,
  parseMocha,
  parseNodeSpec,
  parseTap,
  parseVitest,
  type Window,
} from "./js-runners.js";
import {
  isCargoSummary,
  isGoSummary,
  isPytestSummary,
  parseCargoTest,
  parseGoTest,
  parsePytest,
} from "./native-runners.js";

/**
 * Finds test runs by their summaries.
 *
 * Every supported runner ends a run with a summary only it prints, so a run is the
 * text between the previous summary and its own. Text of other commands may be in
 * there as well; it is not claimed, because no line of it is a counted result.
 */

interface Runner {
  readonly isSummary: (lines: readonly Line[], at: number) => boolean;
  readonly parse: (lines: readonly Line[], window: Window) => Claim | undefined;
  /** A line that only this runner prints at the start of a run. */
  readonly start?: RegExp;
}

const RUNNERS: readonly Runner[] = [
  {
    isSummary: isVitestSummary,
    parse: parseVitest,
    start: /^ {1,2}(?:RUN|DEV) {2}v\d+\.\d+/,
  },
  { isSummary: isJestSummary, parse: parseJest },
  { isSummary: isMochaSummary, parse: parseMocha },
  {
    isSummary: (lines, at) => isNodeSummary(lines, at, "ℹ"),
    parse: parseNodeSpec,
  },
  {
    isSummary: (lines, at) => isNodeSummary(lines, at, "#"),
    parse: parseTap,
    start: /^TAP version \d+$/,
  },
  { isSummary: isPytestSummary, parse: parsePytest, start: /^=+ test session starts/ },
  { isSummary: isCargoSummary, parse: parseCargoTest, start: /^running \d+ tests?$/ },
  { isSummary: isGoSummary, parse: parseGoTest, start: /^=== RUN {3}\S/ },
];

/** @throws Mismatch when a run is cut off, mixed with another, or does not add up. */
export function findTestRuns(lines: readonly Line[]): Claim[] {
  const claims: Claim[] = [];
  let start = 0;
  const foreign = new Set<Runner>();
  lines.forEach((line, at) => {
    if (line.plain === "") {
      return;
    }
    for (const runner of RUNNERS) {
      if (runner.start?.test(line.plain) === true) {
        foreign.add(runner);
      }
    }
    const runner = RUNNERS.find(({ isSummary }) => isSummary(lines, at));
    if (runner === undefined) {
      return;
    }
    foreign.delete(runner);
    if (foreign.size > 0) {
      throw new Mismatch("Output of two test runners is mixed");
    }
    const claim = runner.parse(lines, { start, summary: at });
    if (claim !== undefined) {
      claims.push(claim);
    }
    start = at + 1;
  });
  return claims;
}

const COVERAGE_HEADER =
  /^File +\| % Stmts +\| % Branch +\| % Funcs +\| % Lines +\| Uncovered Line #s *$/;
const COVERAGE_RULE = /^-+(?:\|-+){5}$/;
const COVERAGE_FULL = /^( *\S.*?) *\| +100 \| +100 \| +100 \| +100 \| *$/;

/**
 * Coverage tables of Istanbul and V8. Rows with 100 in all columns are joined into
 * one line with their names; every row below that stays as it is.
 */
export function findCoverageTables(lines: readonly Line[]): Claim[] {
  const claims: Claim[] = [];
  for (let at = 1; at < lines.length; at += 1) {
    if (
      !COVERAGE_HEADER.test(textAt(lines, at)) ||
      !COVERAGE_RULE.test(textAt(lines, at - 1)) ||
      !COVERAGE_RULE.test(textAt(lines, at + 1))
    ) {
      continue;
    }
    const start = at - 1;
    at += 2;
    if (!/^All files +\|/.test(textAt(lines, at))) {
      continue;
    }
    const groups: OmittedGroup[] = [];
    let rows: { at: number; name: string }[] = [];
    const flush = (): void => {
      if (rows.length > 1) {
        const names = rows.map(({ name }) => name.trim()).join(", ");
        const indent = /^ */.exec(rows[0]?.name ?? "")?.[0] ?? "";
        const marker = `${indent}${names} | 100 in all columns`;
        groups.push({ lines: rows.map((row) => row.at), marker });
      }
      rows = [];
    };
    for (at += 1; at < lines.length; at += 1) {
      const text = textAt(lines, at);
      if (COVERAGE_RULE.test(text) || text.split("|").length !== 6) {
        break;
      }
      const name = COVERAGE_FULL.exec(text)?.[1];
      // A row that is indented differently starts or ends a directory.
      const sameLevel = /^ */.exec(rows[0]?.name ?? name ?? "")?.[0];
      if (
        name === undefined ||
        isDiagnostic(text) ||
        /^ */.exec(name)?.[0] !== sameLevel
      ) {
        flush();
      }
      if (name !== undefined && !isDiagnostic(text)) {
        rows.push({ at, name });
      }
    }
    flush();
    if (COVERAGE_RULE.test(textAt(lines, at))) {
      claims.push({ format: "coverage", groups, colour: { start, end: at } });
    }
  }
  return claims;
}
