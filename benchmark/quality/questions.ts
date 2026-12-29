/**
 * Machine-made questions about one tool output, with exact answers taken from the
 * original. A question is put to a `View` of some text and answered `match` (the
 * text gives the exact answer), `absent` (it gives none), or `mismatch` (it gives a
 * different answer).
 */
import {
  canonical,
  nodeAt,
  parseJsonTree,
  valuesOf,
  walk,
  type JsonNode,
  type JsonPath,
} from "./json-tree.js";
import { readNotations } from "./reading.js";
import {
  exitStatuses,
  failedTests,
  hitPaths,
  isDiagnostic,
  isSummary,
  normalizeLine,
  readDiff,
  readLines,
  searchHits,
  type DiffFacts,
  type SearchHit,
} from "./text-facts.js";

export type Answer = "match" | "absent" | "mismatch";

export interface Question {
  readonly kind: string;
  /** Set for lines that must survive in the text itself, not only behind a reference. */
  readonly mustStay?: boolean;
  readonly ask: (view: View) => Answer;
}

/** Turns a re-represented text back into the notation of the original. */
export type Decoder = (text: string) => string | undefined;

export interface Decoders {
  /** Returns minified JSON for a JSON table, or undefined for any other text. */
  readonly decodeJsonTable?: Decoder;
}

/** Facts a dataset may state itself, checked in addition to the derived ones. */
export interface StatedFacts {
  readonly mustKeep?: readonly string[];
  readonly failedTests?: readonly string[];
  readonly changedFunctions?: readonly string[];
  readonly json?: readonly {
    readonly path: JsonPath;
    readonly lexeme?: string;
    readonly string?: string;
  }[];
}

export interface Shape {
  readonly tree: JsonNode | undefined;
  readonly strict: boolean;
  readonly paths: ReadonlySet<string>;
  readonly originalLines: readonly string[];
  readonly knownLines: ReadonlySet<string>;
}

/** Everything the questions can read from one text. */
export interface View {
  readonly lines: readonly string[];
  readonly count: (line: string) => number;
  /** Whether a line exists here that differs from `line` only in its digits. */
  readonly hasAltered: (line: string) => boolean;
  /** Lines and redraws that the original does not have. */
  readonly foreign: readonly string[];
  readonly tree: JsonNode | undefined;
  readonly hits: readonly SearchHit[];
  readonly diff: DiffFacts;
}

const maskDigits = (line: string): string => line.replace(/\d+/g, "#");

function lazy<T>(make: () => T): () => T {
  let made: { readonly value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

function tally(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts;
}

export function buildView(text: string, shape: Shape, decoders: Decoders): View {
  const plain =
    shape.tree !== undefined
      ? text
      : (decoders.decodeJsonTable?.(text) ??
        readNotations(text, {
          lines: shape.originalLines,
          known: shape.knownLines,
          strict: shape.strict,
        }));
  const { lines, segments } = readLines(plain, shape.strict);
  const counts = lazy(() => tally(segments));
  const foreign = lazy(() => segments.filter((line) => !shape.knownLines.has(line)));
  const altered = lazy(() => new Set(foreign().map(maskDigits)));
  const tree = lazy(() => {
    if (shape.tree === undefined) {
      return undefined;
    }
    const direct = parseJsonTree(text);
    if (direct !== undefined && canonical(direct) === canonical(shape.tree)) {
      return direct;
    }
    const decoded = decoders.decodeJsonTable?.(text);
    return decoded === undefined ? direct : parseJsonTree(decoded);
  });
  const hits = lazy(() => searchHits(lines, shape.paths));
  const diff = lazy(() => readDiff(lines));
  return {
    lines,
    count: (line) => counts().get(line) ?? 0,
    hasAltered: (line) => /\d/.test(line) && altered().has(maskDigits(line)),
    get foreign() {
      return foreign();
    },
    get tree() {
      return tree();
    },
    get hits() {
      return hits();
    },
    get diff() {
      return diff();
    },
  };
}

/** Compares lists: the same, an in-order part of the expected one, or in conflict. */
export function compareLists(
  expected: readonly string[],
  actual: readonly string[],
): Answer {
  let at = 0;
  for (const value of actual) {
    while (at < expected.length && expected[at] !== value) {
      at += 1;
    }
    if (at === expected.length) {
      return "mismatch";
    }
    at += 1;
  }
  return actual.length === expected.length ? "match" : "absent";
}

/** A fixed, content-independent spread of at most `limit` positions. */
export function spread(length: number, limit: number): number[] {
  if (length <= limit) {
    return Array.from({ length }, (_, index) => index);
  }
  return [
    ...new Set(
      Array.from({ length: limit }, (_, index) =>
        Math.round((index * (length - 1)) / (limit - 1)),
      ),
    ),
  ];
}

const hitKey = (hit: SearchHit): string =>
  `${hit.file}\0${hit.line}\0${hit.mark}\0${hit.text}`;

function hasHit(view: View, hit: SearchHit): Answer {
  let moved = false;
  for (const other of view.hits) {
    if (other.file !== hit.file || other.mark !== hit.mark) {
      continue;
    }
    // One blank between the line number and the text is presentation.
    if (other.text === hit.text || other.text === ` ${hit.text}`) {
      if (other.line === hit.line) {
        return "match";
      }
      moved = true;
    }
  }
  return moved && !view.hits.some((h) => h.file === hit.file && h.line === hit.line)
    ? "mismatch"
    : "absent";
}

function askLine(line: string, hit: SearchHit | undefined, heading: boolean) {
  return (view: View): Answer => {
    if (view.count(line) > 0) {
      return "match";
    }
    if (hit !== undefined) {
      return hasHit(view, hit);
    }
    if (heading && view.hits.some((other) => other.file === line)) {
      return "match";
    }
    return view.hasAltered(line) ? "mismatch" : "absent";
  };
}

const ID_KEY =
  /^(?:id|uid|uuid|key|name|seq|accountid|account_id|ref|code|sku|slug|city)$/i;

function scalarKey(node: JsonNode | undefined): string | undefined {
  return node === undefined || node.kind === "object" || node.kind === "array"
    ? undefined
    : canonical(node);
}

/** The key that identifies the records of an array, if there is a unique one. */
function identityKey(items: readonly JsonNode[]): string | undefined {
  const first = items[0];
  if (first?.kind !== "object") {
    return undefined;
  }
  for (const [key] of first.entries) {
    if (!ID_KEY.test(key)) {
      continue;
    }
    const ids = items.map((item) => scalarKey(valuesOf(item, key)[0]));
    if (!ids.includes(undefined) && new Set(ids).size === ids.length) {
      return key;
    }
  }
  return undefined;
}

/** The value at `path`; an array that lost elements is searched for the element. */
function askPath(original: JsonNode, path: JsonPath) {
  const expected = canonicalAt(original, path);
  return (view: View): Answer => {
    let from: JsonNode | undefined = original;
    let to = view.tree;
    for (const step of path) {
      if (
        from?.kind === "array" &&
        to?.kind === "array" &&
        from.items.length !== to.items.length
      ) {
        // Positions have shifted, so look for the whole element instead.
        const element = nodeAt(from, [step]);
        const wanted = element === undefined ? "" : canonical(element);
        return to.items.some((item) => canonical(item) === wanted) ? "match" : "absent";
      }
      from = nodeAt(from, [step]);
      to = nodeAt(to, [step]);
    }
    if (to === undefined) {
      return "absent";
    }
    return canonical(to) === expected ? "match" : "mismatch";
  };
}

function canonicalAt(original: JsonNode, path: JsonPath): string {
  const node = nodeAt(original, path);
  return node === undefined ? "" : canonical(node);
}

function arrayQuestions(path: JsonPath, items: readonly JsonNode[]): Question[] {
  const itemsOf = (view: View): readonly JsonNode[] | undefined => {
    const node = nodeAt(view.tree, path);
    return node?.kind === "array" ? node.items : undefined;
  };
  const all = items.map(canonical);
  const questions: Question[] = [
    {
      kind: "json-record-count",
      ask: (view) => {
        const length = itemsOf(view)?.length;
        return length === items.length
          ? "match"
          : length === undefined || length < items.length
            ? "absent"
            : "mismatch";
      },
    },
    {
      kind: "json-record-order",
      ask: (view) => {
        const known = new Set(all);
        const kept = itemsOf(view)
          ?.map(canonical)
          .filter((record) => known.has(record));
        return kept === undefined ? "absent" : compareLists(all, kept);
      },
    },
    {
      // Not only the sampled records: any other object in this list is an altered one.
      kind: "json-no-altered-record",
      ask: (view) => {
        const known = new Set(all);
        const kept = itemsOf(view);
        return kept === undefined
          ? "absent"
          : kept.every((item) => item.kind !== "object" || known.has(canonical(item)))
            ? "match"
            : "mismatch";
      },
    },
  ];
  const key = identityKey(items);
  const unusual = items.findIndex(
    (item) => item.kind === "object" && item.entries.length !== fieldCount(items[0]),
  );
  const picked = new Set(spread(items.length, 5));
  if (unusual > 0) {
    picked.add(unusual);
  }
  for (const index of picked) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    const expected = canonical(item);
    const id = key === undefined ? undefined : scalarKey(valuesOf(item, key)[0]);
    const find = (view: View): JsonNode | undefined => {
      const candidates = itemsOf(view);
      if (key !== undefined) {
        return candidates?.find((other) => scalarKey(valuesOf(other, key)[0]) === id);
      }
      return candidates?.length === items.length ? candidates[index] : undefined;
    };
    questions.push({
      kind: key === undefined ? "json-record-at-position" : "json-record-by-id",
      ask: (view) => {
        const found = find(view);
        return found === undefined
          ? "absent"
          : canonical(found) === expected
            ? "match"
            : "mismatch";
      },
    });
  }
  // Is a field missing, null, or empty? Ask one record per field and state.
  const states = new Map<string, readonly [number, string]>();
  const fields = new Set(
    items.flatMap((item) => (item.kind === "object" ? item.entries.map(([k]) => k) : [])),
  );
  for (const field of fields) {
    for (const [index, item] of items.entries()) {
      const state = presence(item, field);
      if (state !== "value" && !states.has(`${state}\0${field}`)) {
        states.set(`${state}\0${field}`, [index, field]);
      }
    }
  }
  for (const [index, field] of [...states.values()].slice(0, 8)) {
    const item = items[index];
    const expected = presence(item, field);
    questions.push({
      kind: "json-missing-null-empty",
      ask: (view) => {
        const candidates = itemsOf(view);
        if (candidates?.length !== items.length) {
          return "absent";
        }
        return presence(candidates[index], field) === expected ? "match" : "mismatch";
      },
    });
  }
  return questions;
}

const fieldCount = (node: JsonNode | undefined): number =>
  node?.kind === "object" ? node.entries.length : 0;

function presence(node: JsonNode | undefined, field: string): string {
  const value = valuesOf(node, field).at(-1);
  if (value === undefined) {
    return "missing";
  }
  const text = canonical(value);
  return text === "null" || text === '""' || text === "[]" || text === "{}"
    ? text
    : "value";
}

const TRICKY_NUMBER = /\.\d*0$|[eE]|^-0|^-?\d{16,}|^-?\d+\.\d{8,}/;
const BAD_VALUE = /\b(?:error|fail|critical|fatal|warn|crash|denied|refused)/i;

function jsonQuestions(tree: JsonNode, stated: StatedFacts): Question[] {
  const expected = canonical(tree);
  const questions: Question[] = [
    {
      kind: "json-whole-document",
      ask: (view) =>
        view.tree !== undefined && canonical(view.tree) === expected ? "match" : "absent",
    },
  ];
  const arrays: { readonly path: JsonPath; readonly items: readonly JsonNode[] }[] = [];
  const numbers: JsonPath[] = [];
  const bad: JsonPath[] = [];
  const duplicated: JsonPath[] = [];
  walk(tree, (node, path) => {
    if (node.kind === "array" && node.items.length > 1) {
      arrays.push({ path, items: node.items });
    } else if (node.kind === "number" && TRICKY_NUMBER.test(node.lexeme)) {
      numbers.push(path);
    } else if (node.kind === "string" && BAD_VALUE.test(node.value)) {
      bad.push(path);
    } else if (
      node.kind === "object" &&
      new Set(node.entries.map(([key]) => key)).size !== node.entries.length
    ) {
      duplicated.push(path);
    }
  });
  arrays.sort((a, b) => b.items.length - a.items.length);
  for (const { path, items } of arrays.slice(0, 3)) {
    questions.push(...arrayQuestions(path, items));
  }
  const paths = (
    kind: string,
    found: readonly JsonPath[],
    limit: number,
    stay = false,
  ) => {
    for (const index of spread(found.length, limit)) {
      questions.push({ kind, mustStay: stay, ask: askPath(tree, found[index] ?? []) });
    }
  };
  paths("json-number-spelling", numbers, 12);
  paths("json-duplicate-keys", duplicated, 4);
  paths("json-diagnostic-value", bad, 40, true);
  for (const fact of stated.json ?? []) {
    const value = fact.lexeme ?? JSON.stringify(fact.string);
    questions.push({
      kind: "stated-json-value",
      ask: (view) =>
        canonicalAt(tree, fact.path) === value
          ? askPath(tree, fact.path)(view)
          : "absent",
    });
  }
  return questions;
}

function searchQuestions(hits: readonly SearchHit[]): Question[] {
  const byFile = new Map<string, string[]>();
  for (const hit of hits) {
    byFile.set(hit.file, [...(byFile.get(hit.file) ?? []), hitKey(hit)]);
  }
  const known = new Set(hits.map(hitKey));
  const keptIn = (view: View, file: string): string[] =>
    view.hits
      .filter((hit) => hit.file === file)
      .map((hit) => {
        const key = hitKey(hit);
        return known.has(key)
          ? key
          : hitKey({ ...hit, text: hit.text.replace(/^ /, "") });
      });
  const files = [...byFile.keys()];
  return [
    {
      kind: "search-total-hits",
      ask: (view) =>
        view.hits.length === hits.length
          ? "match"
          : view.hits.length < hits.length
            ? "absent"
            : "mismatch",
    },
    {
      kind: "search-files",
      ask: (view) => {
        const found = new Set(view.hits.map((hit) => hit.file));
        return files.every((file) => found.has(file)) ? "match" : "absent";
      },
    },
    {
      kind: "search-every-hit",
      ask: (view) => {
        const answers = files.map((file) =>
          compareLists(byFile.get(file) ?? [], keptIn(view, file)),
        );
        return (
          (["mismatch", "absent"] as const).find((a) => answers.includes(a)) ?? "match"
        );
      },
    },
    ...spread(files.length, 12).map((index): Question => {
      const file = files[index] ?? "";
      return {
        kind: "search-hits-of-file",
        ask: (view) => compareLists(byFile.get(file) ?? [], keptIn(view, file)),
      };
    }),
    ...spread(hits.length, 16).flatMap((index): Question[] => {
      const hit = hits[index];
      return hit === undefined
        ? []
        : [{ kind: "search-finding-location", ask: (view) => hasHit(view, hit) }];
    }),
  ];
}

function diffQuestions(diff: DiffFacts, stated: StatedFacts): Question[] {
  const key = (index: number, facts: DiffFacts): string => {
    const hunk = facts.hunks[index];
    return `${hunk?.file ?? ""}\0${hunk?.header ?? ""}`;
  };
  return [
    {
      kind: "diff-files",
      ask: (view) => compareLists(diff.files, view.diff.files),
    },
    ...spread(diff.hunks.length, 25).map((index): Question => {
      const wanted = key(index, diff);
      return {
        kind: "diff-hunk-changes",
        mustStay: true,
        ask: (view) => {
          const found = view.diff.hunks.findIndex(
            (_, at) => key(at, view.diff) === wanted,
          );
          return found === -1
            ? "absent"
            : compareLists(
                diff.hunks[index]?.changed ?? [],
                view.diff.hunks[found]?.changed ?? [],
              );
        },
      };
    }),
    ...[...new Set(stated.changedFunctions ?? [])].map((name): Question => ({
      kind: "diff-changed-function",
      ask: (view) =>
        view.diff.hunks.some((hunk) => hunk.header.endsWith(` @@ ${name}`))
          ? "match"
          : "absent",
    })),
  ];
}

const LINT_FINDING = /^(?:\d+:)?\s*(?:(?:fatal )?error|warning|[A-Z]+\d+)\b/;

function textQuestions(
  view: View,
  shape: Shape,
  stated: StatedFacts,
  isSearch: boolean,
  isDiff: boolean,
): Question[] {
  const questions: Question[] = [];
  const originalHits = new Map<string, SearchHit>();
  for (const line of view.lines) {
    const hit = searchHits([line], shape.paths)[0];
    if (hit !== undefined) {
      originalHits.set(line, hit);
    }
  }
  const aboutLine = (kind: string, line: string, mustStay = false): void => {
    questions.push({
      kind,
      mustStay,
      ask: askLine(line, originalHits.get(line), shape.paths.has(line)),
    });
  };
  // Every diagnostic, once per distinct line and with its number of occurrences.
  const { segments } = readLines(view.lines.join("\n"), shape.strict);
  const occurrences = tally(segments);
  const diagnostics = [...occurrences.keys()].filter((line) => {
    if (isDiff) {
      return false;
    }
    const hit = isSearch ? originalHits.get(line) : undefined;
    // Source code that mentions an error is no diagnostic; a linter finding is one.
    return hit === undefined ? isDiagnostic(line) : LINT_FINDING.test(hit.text);
  });
  if (isSearch) {
    // Lines around the hits, such as totals and access errors. `--` only separates.
    for (const line of occurrences.keys()) {
      if (!originalHits.has(line) && !shape.paths.has(line) && !/^(?:--)?$/.test(line)) {
        aboutLine("line-beside-hits", line);
      }
    }
  }
  for (const line of diagnostics) {
    aboutLine("diagnostic-line", line, true);
    const times = occurrences.get(line) ?? 0;
    if (times > 1) {
      questions.push({
        kind: "diagnostic-count",
        ask: (other) => countAnswer(times, other.count(line)),
      });
    }
  }
  for (const line of stated.mustKeep ?? []) {
    aboutLine("stated-line", normalizeLine(line, shape.strict), true);
  }
  for (const name of new Set(stated.failedTests ?? [])) {
    questions.push({
      kind: "stated-failed-test",
      mustStay: true,
      ask: (other) =>
        other.lines.some((line) => line.includes(name) && !/^\s*(?:✓|√|ok )/.test(line))
          ? "match"
          : "absent",
    });
  }
  const failed = failedTests(view.lines);
  if (failed.length > 0 && !isSearch && !isDiff) {
    questions.push({
      kind: "failed-tests",
      ask: (other) => compareLists(failed, failedTests(other.lines)),
    });
  }
  const exits = exitStatuses(view.lines);
  if (exits.length > 0 && !isSearch && !isDiff) {
    questions.push({
      kind: "exit-status",
      mustStay: true,
      ask: (other) => compareLists(exits, exitStatuses(other.lines)),
    });
  }
  if (!isSearch) {
    for (const line of [...new Set(view.lines.filter(isSummary))].slice(-20)) {
      aboutLine("summary-count", line);
    }
    questions.push({
      kind: "whole-text",
      ask: (other) =>
        compareLists(view.lines, other.lines) === "match" ? "match" : "absent",
    });
    const known = new Set(view.lines);
    questions.push({
      kind: "line-order",
      ask: (other) => {
        const kept = other.lines.filter((line) => line !== "" && known.has(line));
        return compareLists(view.lines, kept) === "mismatch" ? "mismatch" : "match";
      },
    });
    const [line, times] = [...occurrences]
      .filter(([text]) => text !== "")
      .reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0]);
    if (times > 2) {
      questions.push({
        kind: "repeat-count",
        ask: (other) => countAnswer(times, other.count(line)),
      });
    }
  }
  // Not only the sampled lines: no line may come back with other digits, and no hit
  // without its line number.
  const masked = new Set(
    [...occurrences.keys()].filter((l) => /\d/.test(l)).map(maskDigits),
  );
  const unnumbered = new Set(
    view.hits.flatMap((hit) =>
      hit.text === "" ? [] : [`${hit.file}${hit.mark}${hit.text}`],
    ),
  );
  questions.push({
    kind: "no-altered-line",
    ask: (other) =>
      other.foreign.some(
        (line) =>
          (/\d/.test(line) && masked.has(maskDigits(line))) || unnumbered.has(line),
      )
        ? "mismatch"
        : "match",
  });
  const entries = view.lines.filter((line) => line.trim() !== "");
  for (const index of spread(entries.length, 14)) {
    aboutLine("specific-entry", entries[index] ?? "");
  }
  return questions;
}

const countAnswer = (expected: number, actual: number): Answer =>
  actual === expected ? "match" : actual < expected ? "absent" : "mismatch";

export interface Interview {
  readonly shape: Shape;
  readonly questions: readonly Question[];
}

/** Builds all questions for one original text. `family` only decides strictness. */
export function interview(
  original: string,
  family: string,
  stated: StatedFacts,
): Interview {
  const tree = parseJsonTree(original);
  const isDiff = /^(?:diff --git |@@ .* @@)/m.test(original) || family === "diff";
  const strict = isDiff || family === "coding";
  const { lines, segments } = readLines(original, strict);
  const paths = tree === undefined ? hitPaths(lines) : new Set<string>();
  const shape: Shape = {
    tree,
    strict,
    paths,
    originalLines: lines,
    knownLines: new Set(segments),
  };
  if (tree !== undefined) {
    return { shape, questions: jsonQuestions(tree, stated) };
  }
  const view = buildView(original, shape, {});
  const filled = lines.filter((line) => line !== "").length;
  const isSearch =
    !isDiff && view.hits.length > 0 && view.hits.length + paths.size >= filled * 0.6;
  return {
    shape,
    questions: [
      ...(isDiff ? diffQuestions(view.diff, stated) : []),
      ...(isSearch ? searchQuestions(view.hits) : []),
      ...textQuestions(view, shape, stated, isSearch, isDiff),
    ],
  };
}
