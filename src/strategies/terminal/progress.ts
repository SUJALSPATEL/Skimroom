import { isDiagnostic } from "./diagnostics.js";
import {
  stripColour,
  textAt,
  type Claim,
  type Line,
  type OmittedGroup,
  type Rewrite,
} from "./document.js";

/**
 * Progress displays: one counter that is printed again and again.
 *
 * A state may only go when a later state of the same counter stays. "Same" means the
 * same tool, label and total, with numbers that never go down.
 */

interface State {
  /** Names the counter; states with different keys never belong together. */
  readonly key: string;
  readonly values: readonly number[];
}

const SIZE = String.raw`[\d.]+ ?[kKMGT]?i?B?`;
const UNIT: Readonly<Record<string, number>> = {
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
};

function bytes(text: string): number {
  const match = /^([\d.]+) ?([kKMGT]?)/.exec(text);
  return Number(match?.[1]) * (UNIT[match?.[2] ?? ""] ?? 1);
}

/** Grammar of one tool's counter. */
type Counter = (text: string) => State | undefined;

const GIT = new RegExp(
  String.raw`^((?:remote: )?(?:Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects|Unpacking objects|Updating files|Checking out files|Filtering content)): +(\d+)% \((\d+)/(\d+)\)(?:, ${SIZE}(?:ytes)? \| ${SIZE}(?:ytes)?/s)?(?:, done\.)?$`,
);
/** Without a postfix: `loss=0.31` after the speed is a result, not progress. */
const TQDM =
  /^(.{0,80}?) *(\d+)%\|[^|]*\| *([\d.]+[kMG]?)\/([\d.]+[kMG]?) \[[\d:]+<[\d:?]+, *[\d.?]+ ?[A-Za-z]+\/[A-Za-z]+\]$/;
const PIP_BAR = new RegExp(
  String.raw`^ +[━╸╺ ]+ +([\d.]+)/([\d.]+ [kMG]?B)(?: +[\d.?]+ [kMG]?B/s)?(?: +eta [\d:-]+| +[\d:]+)?$`,
);
const PIP_OLD_BAR =
  /^ +\|[█▏▎▍▌▋▊▉ ]+\| ([\d.]+ [kMG]?B)(?: [\d.]+ [kMG]?B\/s)?(?: eta [\d:-]+)?$/;
const PNPM =
  /^Progress: resolved (\d+), reused (\d+), downloaded (\d+), added (\d+)(?:, done)?$/;
const WEBPACK = /^<s> \[webpack\.Progress\] (\d+)% [a-z]/;
const WGET = /^ *(\d+)K(?: [.]{1,10}| {11})+ +(\d+)% +[\d.]+[KMG]?[ =][\d.hms]+$/;
const KUBECTL =
  /^(?:\d\d:\d\d:\d\d )?(Waiting for (?:deployment|daemon set|statefulset) \S+ rollout to finish:) (\d+) (?:out )?of (\d+ [a-z ]+)\.\.\.$/;
const CURL_HEADER = /^ +% Total +% Received % Xferd +Average Speed/;
const CURL =
  /^ *\d+ +([\d.]+[kMG]?) +(\d+) +([\d.]+[kMG]?) +\d+ +[\d.]+[kMG]? +[\d.]+[kMG]? +[\d.]+[kMG]? +[\d:-]+ +[\d:-]+ +[\d:-]+ +[\d.]+[kMG]?$/;

const COUNTERS: readonly Counter[] = [
  (text) => {
    const match = GIT.exec(text);
    return match === null
      ? undefined
      : { key: `git ${match[1] ?? ""} ${match[4] ?? ""}`, values: [Number(match[3])] };
  },
  (text) => {
    const match = TQDM.exec(text);
    return match === null
      ? undefined
      : {
          key: `tqdm ${match[1] ?? ""} ${match[4] ?? ""}`,
          values: [Number(match[2]), bytes(match[3] ?? "")],
        };
  },
  (text) => {
    const match = PIP_BAR.exec(text);
    return match === null
      ? undefined
      : { key: `pip ${match[2] ?? ""}`, values: [Number(match[1])] };
  },
  (text) => {
    const match = PIP_OLD_BAR.exec(text);
    return match === null ? undefined : { key: "pip", values: [bytes(match[1] ?? "")] };
  },
  (text) => {
    const match = PNPM.exec(text);
    return match === null
      ? undefined
      : { key: "pnpm", values: match.slice(1).map(Number) };
  },
  (text) => {
    const match = WEBPACK.exec(text);
    return match === null ? undefined : { key: "webpack", values: [Number(match[1])] };
  },
  (text) => {
    const match = KUBECTL.exec(text);
    return match === null
      ? undefined
      : { key: `${match[1] ?? ""} ${match[3] ?? ""}`, values: [Number(match[2])] };
  },
  (text) => {
    const match = WGET.exec(text);
    return match === null
      ? undefined
      : { key: "wget", values: [Number(match[1]), Number(match[2])] };
  },
];

function readState(text: string, counters: readonly Counter[]): State | undefined {
  for (const counter of counters) {
    const state = counter(text);
    if (state !== undefined) {
      return state;
    }
  }
  return undefined;
}

function follows(previous: State, next: State): boolean {
  return (
    previous.key === next.key &&
    next.values.every((value, index) => value >= (previous.values[index] ?? Infinity))
  );
}

/** Shorter series are cheaper to show than to explain. */
const MIN_SERIES = 3;

/** Longest redrawn line that is looked at, and longest single state. */
const MAX_REDRAWN = 2_000_000;
const MAX_STATE = 400;

const ERASE_LINE = new RegExp(`${String.fromCharCode(27)}\\[[02]?K`, "g");

/**
 * The final state of a line that was redrawn with carriage returns, or nothing when
 * any state is not the same counter further on.
 */
function finalState(line: Line, curl: boolean): string | undefined {
  if (line.raw.length > MAX_REDRAWN) {
    return undefined;
  }
  const states = line.raw
    .replace(ERASE_LINE, "")
    .split("\r")
    .filter((state) => state.trim() !== "");
  if (states.length < 2) {
    return undefined;
  }
  const counters: readonly Counter[] = curl ? [readCurl] : COUNTERS;
  let previous: State | undefined;
  for (const raw of states) {
    const text = raw.length > MAX_STATE ? "" : stripColour(raw).trimEnd();
    const state = readState(text, counters);
    if (
      state === undefined ||
      isDiagnostic(text) ||
      (previous !== undefined && !follows(previous, state))
    ) {
      return undefined;
    }
    previous = state;
  }
  return states.at(-1);
}

function readCurl(text: string): State | undefined {
  const match = CURL.exec(text);
  return match === null ? undefined : { key: "curl", values: [bytes(match[3] ?? "")] };
}

export function findProgress(lines: readonly Line[]): Claim[] {
  const rewrites: Rewrite[] = [];
  const groups: OmittedGroup[] = [];
  let series: number[] = [];
  let last: State | undefined;
  const flush = (): void => {
    if (series.length >= MIN_SERIES) {
      const omitted = series.slice(0, -1);
      const marker = `[... ${String(omitted.length)} earlier progress lines omitted]`;
      groups.push({ lines: omitted, marker });
    }
    series = [];
    last = undefined;
  };

  lines.forEach((line, at) => {
    if (line.raw.includes("\r")) {
      flush();
      const text = finalState(line, CURL_HEADER.test(textAt(lines, at - 2)));
      if (text !== undefined) {
        rewrites.push({ line: at, text });
      }
      return;
    }
    const text = line.plain.trimEnd();
    // Every counter has a percentage, a bar or fixed words.
    const state = /%|[━█▏▎▍▌▋▊▉]|^Progress: |Waiting for /.test(text)
      ? readState(text, COUNTERS)
      : undefined;
    if (state === undefined || isDiagnostic(text)) {
      flush();
      return;
    }
    if (last !== undefined && !follows(last, state)) {
      flush();
    }
    series.push(at);
    last = state;
  });
  flush();

  if (rewrites.length === 0 && groups.length === 0) {
    return [];
  }
  return [
    {
      format: "progress",
      groups,
      rewrites,
      ...(rewrites.length > 0 && { remarks: ["overwritten progress states"] }),
    },
  ];
}
