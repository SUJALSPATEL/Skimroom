/**
 * Facts that can be read out of plain-text tool output: lines, diagnostics,
 * failing tests, exit statuses, search hits, and diff hunks. The same readers run
 * on the original and on the optimized text, so a question is answered from the
 * optimized text only when that text really carries the answer.
 */
import { canonical, parseJsonTree } from "./json-tree.js";

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

export const stripAnsi = (text: string): string =>
  text.includes("\u001b") ? text.replace(ANSI, "") : text;

/**
 * The comparable form of one line. Colours never count. Trailing blanks count
 * only in `strict` text (source code and diffs). A line that is itself a JSON
 * document is compared token by token, so its whitespace does not count.
 */
export function normalizeLine(line: string, strict: boolean): string {
  const plain = stripAnsi(line);
  const trimmed = plain.trimEnd();
  if (/^\s*[{[].*[}\]]$/.test(trimmed)) {
    const tree = parseJsonTree(trimmed);
    if (tree !== undefined && !strict) {
      return canonical(tree);
    }
  }
  return strict ? plain : trimmed;
}

/**
 * Splits text into comparable lines. A line that redraws itself with carriage
 * returns yields what a terminal shows at the end; `segments` has every redraw.
 */
export function readLines(
  text: string,
  strict: boolean,
): { readonly lines: string[]; readonly segments: string[] } {
  const lines: string[] = [];
  const segments: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split("\r").map((part) => normalizeLine(part, strict));
    const shown = parts.filter((part) => part !== "").at(-1) ?? "";
    lines.push(shown);
    segments.push(...parts);
  }
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return { lines, segments };
}

const PASSING =
  /^\s*(?:✓|✔|√|ok\s+\d+\b|PASS(?:ED)?\b|Passed\s|--- PASS|\[\s+OK\s+\])|\bPASSED(?:\s+\[\s*\d+%\])?$|\.\.\. ok$/;
const DIAGNOSTIC = new RegExp(
  [
    // Severity written as a level, not merely mentioned.
    String.raw`\b(?:ERROR|ERR!|WARN|WARNING|FATAL|CRITICAL|SEVERE|PANIC)\b`,
    String.raw`\b(?:level|[Ss]everity|lvl)["']?\s*[=:]\s*["']?(?:error|warn|warning|fatal|critical|high)\b`,
    String.raw`\b(?:[Ee]rror|[Ww]arning|[Ff]atal|[Pp]anic|fatal error)(?:\[\w+\])?(?:\s+[A-Z]+\d+)?:`,
    String.raw`\s(?:error|warning)\s{2,}\S`,
    String.raw`\bnpm (?:error|warn)\b`,
    String.raw`\b(?:[A-Z]\w*)?(?:Error|Exception|Failure)\b\s*(?::|$)`,
    String.raw`Traceback \(most recent|\bpanicked at\b|^Caused by:|assertion .*failed|Failed asserting`,
    // Findings of linters and compilers, and where they are.
    String.raw`^\S*[./\\]\S*:\d+:\d+:\s|^\s*--> \S+:\d+|^\s*\^-- |^In \S+ line \d+:$`,
    String.raw`^\s*[Ss]everity:\s|\sWarning\s{2,}`,
    // Failing tests in the usual runners.
    String.raw`\bFAIL(?:ED|URE|URES)?\b|^\s*(?:✕|✗|✘|×|✖)|^\s*not ok\b|^\s*Failed\s|\(FAILED - \d+\)`,
    String.raw`^\s*(?:Expected|Received|expected|actual|got|left|right|want)\s*:|: got .*, want `,
    // Stack frames, failing statuses.
    String.raw`^\s+at\s+\S.*[(:]\S*\d|^\s+File ".*", line \d+|^\s+\.\.\. \d+ more$`,
    String.raw`\bexit(?:ed)?(?:\s+with)?(?:\s+exit)?\s*(?:code|status)?\s*[:=]?\s*[1-9]\d*\b`,
    String.raw`HTTP\/\d(?:\.\d)?"?\s+[45]\d{2}\b|\bstatus[=:]\s*[45]\d{2}\b`,
  ].join("|"),
);

/**
 * A line that no optimizer may drop. A passing test whose *name* mentions an
 * error is not a diagnostic; everything else that looks like one is.
 */
export function isDiagnostic(line: string): boolean {
  return DIAGNOSTIC.test(line) && !PASSING.test(line);
}

const SUMMARY =
  /\b\d+\s+(?:passed|failed|failing|passing|skipped|errors?|warnings?|problems?|examples?|failures?|vulnerabilities|tests?|rows?|accounts)\b|\bTests(?: run)?:\s|^# (?:tests|pass|fail)\b|\bFound \d+\b/i;

export const isSummary = (line: string): boolean => SUMMARY.test(line);

const FAILED_TEST: readonly RegExp[] = [
  /^test (.*) \.\.\. FAILED$/,
  /^(\S.*::.*?)\s+FAILED(?:\s+\[\s*\d+%\])?$/,
  /^\s*(?:✕|✗|✘|×)\s+(.*?)(?:\s+\(?\d[\d.]*\s*m?s\)?)?$/,
  /^\s*--- FAIL: (.*?)(?: \([\d.]+s\))?$/,
  /^\s*not ok \d+ - (.*)$/,
  /^\[ {2}FAILED {2}\] (\S+\.\S+)/,
  /^\s*Failed (\S+)(?: \[.*\])?$/,
  /^\[ERROR\] (\S+)\s+(?:--\s+)?Time elapsed.*<<< (?:FAILURE|ERROR)!/,
  /^\s*(.*) \(FAILED - \d+\)$/,
  /^\s*\d+\) (.*?):?$/,
];

/** Names of failing tests, in order, from the usual runners. */
export function failedTests(lines: readonly string[]): string[] {
  const names: string[] = [];
  for (const line of lines) {
    for (const pattern of FAILED_TEST) {
      const name = pattern.exec(line)?.[1];
      if (name !== undefined) {
        names.push(name);
        break;
      }
    }
  }
  return names;
}

const EXIT =
  /\bexit(?:ed)?(?:\s+with)?(?:\s+exit)?\s*(?:code|status)\s*[:=]?\s*(\d+)\b|\breturned (\d+) exit status\b/i;

/** Exit statuses stated in the text, in order. */
export function exitStatuses(lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    const found = EXIT.exec(line);
    const status = found?.[1] ?? found?.[2];
    return status === undefined ? [] : [status];
  });
}

/** One search hit (`:`) or context line (`-`). `text` keeps any column number. */
export interface SearchHit {
  readonly file: string;
  readonly line: string;
  readonly mark: string;
  readonly text: string;
}

const FLAT_HIT = /^((?:[A-Za-z]:(?=[\\/]))?[^:]*[^:\s]):(\d+):(.*)$/;
const GROUPED_HIT = /^\s*(\d+)([:-])(.*)$/;
// Log lines often contain `path:line:` further in; a path that owns a hit starts the line.
const looksLikePath = (value: string): boolean =>
  /^\S/.test(value) &&
  /[\\/.]/.test(value) &&
  !/^\W*\d{4}-\d{2}/.test(value) &&
  !/\d{2}$/.test(value);

/** Paths that own hits, from both `path:line:` and heading layouts. */
export function hitPaths(lines: readonly string[]): Set<string> {
  const paths = new Set<string>();
  lines.forEach((line, index) => {
    const flat = FLAT_HIT.exec(line)?.[1];
    if (flat !== undefined && looksLikePath(flat)) {
      paths.add(flat);
    } else if (
      flat === undefined &&
      looksLikePath(line) &&
      !GROUPED_HIT.test(line) &&
      /^\d+:/.test(lines[index + 1] ?? "")
    ) {
      paths.add(line);
    }
  });
  return paths;
}

/** Reads hits in either layout. Only `paths` can be headings or own context lines. */
export function searchHits(
  lines: readonly string[],
  paths: ReadonlySet<string>,
): SearchHit[] {
  const hits: SearchHit[] = [];
  let heading: string | undefined;
  for (const line of lines) {
    const flat = FLAT_HIT.exec(line);
    if (flat?.[1] !== undefined && paths.has(flat[1])) {
      hits.push({ file: flat[1], line: flat[2] ?? "", mark: ":", text: flat[3] ?? "" });
      continue;
    }
    const bare = line.replace(/^(?:#+|>|==>|\*)\s+/, "").replace(/\s*(?:<==|:)$/, "");
    const counted = bare.replace(/\s*[[(]\d+[^\])]*[\])]$/, "");
    if (paths.has(bare) || paths.has(counted) || paths.has(line)) {
      heading = paths.has(line) ? line : paths.has(bare) ? bare : counted;
      continue;
    }
    const context = /^(.*?)-(\d+)-(.*)$/.exec(line);
    if (context?.[1] !== undefined && paths.has(context[1])) {
      hits.push({
        file: context[1],
        line: context[2] ?? "",
        mark: "-",
        text: context[3] ?? "",
      });
      continue;
    }
    const grouped = GROUPED_HIT.exec(line);
    if (heading !== undefined && grouped !== null) {
      hits.push({
        file: heading,
        line: grouped[1] ?? "",
        mark: grouped[2] ?? "",
        text: grouped[3] ?? "",
      });
    }
  }
  return hits;
}

/** One diff hunk: its file, its `@@` line, and its added and removed lines. */
export interface DiffHunk {
  readonly file: string;
  readonly header: string;
  readonly changed: string[];
}

export interface DiffFacts {
  readonly files: string[];
  readonly hunks: DiffHunk[];
}

/** Reads a unified diff, with or without git headers. */
export function readDiff(lines: readonly string[]): DiffFacts {
  const files: string[] = [];
  const hunks: DiffHunk[] = [];
  let file = "";
  let hunk: DiffHunk | undefined;
  lines.forEach((line, index) => {
    const git = /^diff --git (.*)$/.exec(line)?.[1];
    if (git !== undefined) {
      file = git;
      files.push(git);
      hunk = undefined;
    } else if (/^--- /.test(line) && /^\+\+\+ /.test(lines[index + 1] ?? "")) {
      hunk = undefined;
    } else if (/^\+\+\+ /.test(line) && hunk === undefined) {
      file = line.slice(4);
      files.push(file);
    } else if (/^@@ .* @@/.test(line)) {
      hunk = { file, header: line, changed: [] };
      hunks.push(hunk);
    } else if (/^[+-]/.test(line)) {
      hunk?.changed.push(line);
    }
  });
  return { files, hunks };
}
