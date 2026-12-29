import { requireEqual } from "./counts.js";
import { textAt, type Claim, type Line, type RegroupedBlock } from "./document.js";
import { encodeFindings, type Finding } from "./lint-layout.js";

/** ESLint's default ("stylish") report and the plain diagnostics of tsc. */

const ESLINT_SUMMARY = /^[✖×] (\d+) problems? \((\d+) errors?, (\d+) warnings?\)$/;
const ESLINT_FINDING = /^ {2,}(\d+:\d+) +(error|warning) +(\S.*?) *$/;
const TSC_FINDING =
  /^(\S.*?\.(?:[cm]?[jt]sx?|json))\((\d+,\d+)\): ((?:error|warning) TS\d+: .+)$/;

/** Another layout has to be worth it: a handful of findings is easier to read as is. */
const MIN_FINDINGS = 4;
const MAX_SIZE = 0.9;

function block(
  lines: readonly Line[],
  kind: RegroupedBlock["kind"],
  start: number,
  end: number,
  findings: readonly Finding[],
): Claim | undefined {
  const output = encodeFindings(findings);
  let before = 0;
  for (let at = start; at <= end; at += 1) {
    before += textAt(lines, at).length + 1;
  }
  const after = output.reduce((sum, line) => sum + line.length + 1, 0);
  if (findings.length < MIN_FINDINGS || after > before * MAX_SIZE) {
    return undefined;
  }
  return { format: kind, blocks: [{ kind, start, end, output }], colour: { start, end } };
}

function eslintReport(lines: readonly Line[], summary: number): Claim | undefined {
  const [, problems, errors, warnings] =
    ESLINT_SUMMARY.exec(textAt(lines, summary)) ?? [];
  // Upwards from the summary: findings, their file, a blank line, and so on.
  const findings: Finding[] = [];
  let pending: Omit<Finding, "path">[] = [];
  let start = summary;
  let end = -1;
  for (let at = summary - 1; at >= 0; at -= 1) {
    const text = textAt(lines, at);
    const finding = ESLINT_FINDING.exec(text);
    if (finding !== null) {
      const [, position = "", severity = "", message = ""] = finding;
      // The columns are padded; two spaces keep the rule apart from the message.
      const text_ = `${severity} ${message.replace(/ {2,}(?=\S+$)/, "  ")}`;
      pending.push({ position, text: text_ });
      end = end === -1 ? at : end;
    } else if (pending.length > 0) {
      if (!/^\S/.test(text)) {
        break;
      }
      findings.push(...pending.map((item) => ({ ...item, path: text })));
      pending = [];
      start = at;
    } else if (text !== "") {
      break;
    }
  }
  if (findings.length === 0) {
    return undefined; // Another formatter with the same last line.
  }
  requireEqual("ESLint problems", findings.length, Number(problems));
  const failed = findings.filter(({ text }) => text.startsWith("error ")).length;
  requireEqual("ESLint errors", failed, Number(errors));
  requireEqual("ESLint warnings", findings.length - failed, Number(warnings));
  return block(lines, "eslint", start, end, findings.reverse());
}

/** Files are regrouped, so a block may hold findings only: any other line ends it. */
export function findLintReports(lines: readonly Line[]): Claim[] {
  const claims: (Claim | undefined)[] = [];
  let start = -1;
  let findings: Finding[] = [];
  const flush = (end: number): void => {
    if (findings.length > 0) {
      claims.push(block(lines, "tsc", start, end, findings));
    }
    findings = [];
  };
  lines.forEach(({ plain }, at) => {
    const finding = plain.includes("): ") ? TSC_FINDING.exec(plain) : null;
    if (finding !== null) {
      start = findings.length === 0 ? at : start;
      const [, path = "", position = "", text = ""] = finding;
      findings.push({ path, position, text });
      return;
    }
    const previous = findings.at(-1);
    if (previous !== undefined && /^ {2,}\S/.test(plain)) {
      findings[findings.length - 1] = { ...previous, text: `${previous.text}\n${plain}` };
      return;
    }
    flush(at - 1);
    if (ESLINT_SUMMARY.test(plain)) {
      claims.push(eslintReport(lines, at));
    }
  });
  flush(lines.length - 1);
  return claims.filter((claim) => claim !== undefined);
}
