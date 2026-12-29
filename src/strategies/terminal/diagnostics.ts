import { stripColour, type RegroupedBlock } from "./document.js";
import { decodeFindings } from "./lint-layout.js";

/**
 * The check that does not trust the parsers.
 *
 * `isDiagnostic` is broad on purpose: it is far better to keep a passing test
 * called "handles error 500" than to lose one real error. `findLostDiagnostics`
 * compares only the input text with the output text, so a parser that claims a
 * line it should not have claimed cannot get that past it.
 */

const WORDS =
  /error|warn|fail|fatal|panic|exception|assert|denied|vulnerab|deprecat|critical|traceback|abort|segfault|segmentation fault|\bkilled\b|unhandled|uncaught|expected|received|\bactual\b|\bnot ok\b|caused by|core dumped/i;
const FAILURE_SYMBOL = /[✗✘✖✕×❌⚠]/u;
/** `exit code 1`, `exited with 137`, `"exitCode": 2`, `exit status 1`. */
const NON_ZERO_EXIT =
  /\bexit(?:ed)?[\s_-]{0,3}(?:with\s{1,3})?(?:code|status)?["']?\s{0,3}[:=]?\s{0,3}["']?-?[1-9]/i;
const HTTP_FAILURE = /\bHTTP\/\d(?:\.\d)?["']?\s+[45]\d\d\b/i;
/** `file:12:5` and `file(12,5)`, but not a time such as 10:11:12. */
const POSITION = /(?<!\b\d{1,2}):\d+:\d+|\(\d+,\d+\)/;
const STACK_FRAME = /^\s*(?:at\s+\S|File ")|\bgoroutine \d+|\+0x[0-9a-f]+$/;
/** pytest's error lines and the marked line of a code frame. */
const MARKED_LINE = /^\s*(?:E\s{2,}|>\s)/;
/** Added or removed line of a diff. Lines of dashes only are rulers, not diffs. */
const DIFF_LINE = /^\s*[+-](?![+\-\s|]*$)/;
/** `go test -v` reports results behind three dashes; a passing one is no diff line. */
const GO_PASS = /^\s*--- PASS: \S+ \(\d+\.\d+s\)$/;

/** Whether a line may carry something a reader must not miss. */
export function isDiagnostic(text: string): boolean {
  return (
    WORDS.test(text) ||
    FAILURE_SYMBOL.test(text) ||
    NON_ZERO_EXIT.test(text) ||
    HTTP_FAILURE.test(text) ||
    POSITION.test(text) ||
    STACK_FRAME.test(text) ||
    MARKED_LINE.test(text) ||
    (DIFF_LINE.test(text) && !GO_PASS.test(text))
  );
}

/** Lines, and the states of lines that were redrawn with carriage returns. */
function units(text: string): string[] {
  return stripColour(text).split(/\r\n|\n|\r/);
}

/** First diagnostic of `input` that does not follow, in order, in `output`. */
function firstMissing(input: readonly string[], output: readonly string[]) {
  let at = 0;
  for (const unit of input) {
    if (!isDiagnostic(unit)) {
      continue;
    }
    while (at < output.length && output[at] !== unit) {
      at += 1;
    }
    if (at === output.length) {
      return unit;
    }
    at += 1;
  }
  return undefined;
}

const ESLINT_FINDING = /^\s+(\d+:\d+)\s+((?:error|warning)\s.*)$/;
const TSC_FINDING = /^(\S.*?)\((\d+,\d+)\): ((?:error|warning) TS\d+: .*)$/;

const squeeze = (text: string): string => text.trim().replace(/\s+/g, " ");

/**
 * Reads the findings of a block again, without the parser's help. A line that is
 * neither a finding, a file name nor blank is reported as an unknown one.
 */
function readFindings(block: RegroupedBlock, input: readonly string[]): string[] {
  const findings: string[] = [];
  let path = "";
  for (const line of input) {
    if (block.kind === "eslint") {
      const finding = ESLINT_FINDING.exec(line);
      if (finding !== null) {
        findings.push(squeeze(`${path} ${finding[1] ?? ""} ${finding[2] ?? ""}`));
      } else if (/^\s+\S/.test(line)) {
        findings.push(`unknown ${line}`);
      } else if (line !== "") {
        path = line;
      }
      continue;
    }
    const finding = TSC_FINDING.exec(line);
    if (finding !== null) {
      findings.push(
        squeeze(`${finding[1] ?? ""} ${finding[2] ?? ""} ${finding[3] ?? ""}`),
      );
    } else {
      findings.push(`${findings.pop() ?? "unknown"} ${squeeze(line)}`);
    }
  }
  return findings.sort();
}

function firstLostFinding(block: RegroupedBlock, input: readonly string[]) {
  const before = readFindings(block, input);
  const after = decodeFindings(block.kind, block.output)
    .map(({ path, position, text }) => squeeze(`${path} ${position} ${text}`))
    .sort();
  const lost = before.find((finding, index) => finding !== after[index]);
  return lost ?? (after.length === before.length ? undefined : "an added finding");
}

/**
 * Returns a diagnostic of `input` that is missing from `output`, or `undefined`
 * when all of them are there, verbatim apart from colour codes and in order.
 * Regrouped blocks are compared finding by finding instead.
 */
export function findLostDiagnostics(
  input: string,
  output: string,
  blocks: readonly RegroupedBlock[] = [],
): string | undefined {
  if (blocks.length === 0) {
    return firstMissing(units(input), units(output));
  }

  const lines = stripColour(input).split(/\r?\n/);
  const outputLines = stripColour(output).split(/\r?\n/);
  let inputAt = 0;
  let outputAt = 0;
  const compare = (inputEnd: number, outputEnd: number): string | undefined =>
    firstMissing(
      units(lines.slice(inputAt, inputEnd).join("\n")),
      units(outputLines.slice(outputAt, outputEnd).join("\n")),
    );

  for (const block of [...blocks].sort((a, b) => a.start - b.start)) {
    const header = block.output[0] ?? "";
    const found = outputLines.indexOf(header, outputAt);
    const present =
      found !== -1 && block.output.every((line, i) => outputLines[found + i] === line);
    if (!present) {
      return header;
    }
    const lost =
      compare(block.start, found) ??
      firstLostFinding(block, lines.slice(block.start, block.end + 1));
    if (lost !== undefined) {
      return lost;
    }
    inputAt = block.end + 1;
    outputAt = found + block.output.length;
  }
  return compare(lines.length, outputLines.length);
}
