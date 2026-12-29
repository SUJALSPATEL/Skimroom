/**
 * Compact layout for lint and compiler findings, and its decoder.
 *
 * Nothing is left out. A message that occurs several times is written once,
 * followed by each file with its positions; all other findings are listed under
 * their file. The decoder turns the layout back into single findings, which is
 * how the caller proves that none of them got lost.
 */

export type LintKind = "eslint" | "tsc";

export interface Finding {
  readonly path: string;
  /** Position as the tool spells it: `12:5` (ESLint) or `12,5` (tsc). */
  readonly position: string;
  /** Severity, message and rule, or the whole tsc message. */
  readonly text: string;
}

/** A message must repeat this often before it gets a list of its own. */
const MIN_REPEATS = 3;

const HEADER =
  /^\[(\d+) findings, regrouped, none omitted(?:; paths are relative to (.+))?\]$/;
const FOOTER = "[end of findings]";
const REPEATED = /^((?:error|warning)\s.*)$/;
const PLACES = /^ {2}(\S.*?) ((?:\d+[:,]\d+ ?)+)$/;
const SINGLE = /^ {2}(\d+[:,]\d+) ((?:error|warning)\s.*)$/;
const CONTINUATION = /^ {4}(.*)$/;

function commonDirectory(paths: readonly string[]): string {
  let prefix = paths[0] ?? "";
  for (const path of paths) {
    while (!path.startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
    }
  }
  return prefix.slice(0, Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\")) + 1);
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group === undefined) {
      groups.set(key(item), [item]);
    } else {
      group.push(item);
    }
  }
  return groups;
}

export function encodeFindings(findings: readonly Finding[]): string[] {
  const paths = [...new Set(findings.map(({ path }) => path))];
  const directory = paths.length > 1 ? commonDirectory(paths) : "";
  const short = (path: string): string => path.slice(directory.length);
  const suffix = directory === "" ? "" : `; paths are relative to ${directory}`;
  const out = [`[${String(findings.length)} findings, regrouped, none omitted${suffix}]`];

  const single: Finding[] = [];
  for (const [text, same] of groupBy(findings, (finding) => finding.text)) {
    if (same.length < MIN_REPEATS || text.includes("\n")) {
      single.push(...same);
      continue;
    }
    out.push(text);
    for (const [path, places] of groupBy(same, (finding) => finding.path)) {
      out.push(`  ${short(path)} ${places.map(({ position }) => position).join(" ")}`);
    }
  }
  for (const [path, inFile] of groupBy(single, (finding) => finding.path)) {
    out.push(short(path));
    for (const { position, text } of inFile) {
      const [first = "", ...more] = text.split("\n");
      out.push(`  ${position} ${first}`, ...more.map((line) => `    ${line}`));
    }
  }
  out.push(FOOTER);
  return out;
}

/** Inverse of `encodeFindings`; returns nothing for text it does not understand. */
export function decodeFindings(_kind: LintKind, output: readonly string[]): Finding[] {
  const header = HEADER.exec(output[0] ?? "");
  if (header === null || output.at(-1) !== FOOTER) {
    return [];
  }
  const directory = header[2] ?? "";
  const findings: Finding[] = [];
  let repeated: string | undefined;
  let path = "";

  for (const line of output.slice(1, -1)) {
    const message = REPEATED.exec(line);
    if (message !== null) {
      repeated = message[1] ?? "";
      continue;
    }
    if (!line.startsWith(" ")) {
      repeated = undefined;
      path = directory + line;
      continue;
    }
    if (repeated !== undefined) {
      const places = PLACES.exec(line);
      for (const position of places?.[2]?.trim().split(" ") ?? []) {
        findings.push({
          path: directory + (places?.[1] ?? ""),
          position,
          text: repeated,
        });
      }
      continue;
    }
    const finding = SINGLE.exec(line);
    if (finding !== null) {
      findings.push({ path, position: finding[1] ?? "", text: finding[2] ?? "" });
      continue;
    }
    const previous = findings.pop();
    if (previous !== undefined) {
      const more = CONTINUATION.exec(line)?.[1] ?? line;
      findings.push({ ...previous, text: `${previous.text}\n${more}` });
    }
  }
  return findings;
}
