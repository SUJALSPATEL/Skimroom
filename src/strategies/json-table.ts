import { jsonCompactionStrategy } from "./json-compaction.js";
import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyContext,
  type StrategyOutcome,
} from "./strategy.js";

/**
 * Shows lists of JSON records as tables, so that repeated keys are stated once.
 *
 * `{"items":[{"id":1,"tag":"a","ok":true},{"id":2,"tag":"007","ok":true}, ...]}` becomes
 *
 *     {"items":<table 40 rows>
 *     every row: ok=true
 *     id,tag
 *     1,a
 *     2,"007"
 *     ...
 *     </table>}
 *
 * below one legend line that explains only the notations in use. A `<table` can
 * only stand where JSON expects a value, so it is never confused with data.
 *
 * Notations:
 * - Cells are JSON tokens copied verbatim. A string loses its quotes only when it
 *   cannot be read as anything else; an empty cell means that the key is absent.
 * - `a.b` is a key of a nested object that every row having `a` has as an object.
 * - `a{b,c}` and `a[]{b,c}` hold an object, or a list of objects, as `{1,2}`.
 * - `every row:` has the columns with one value. `[key order 2,3]` are their positions
 *   among all columns, given when they are not the last ones.
 * - `url prefix:` has the common start of all URLs of a column.
 * - Records of a few different kinds get one header per kind (`click:`, or `A:` if
 *   no key names the kinds), and the first cell of a row names its kind.
 * - A record that fits no header stays a complete JSON object on its own line, and
 *   so does a `null` in the list; the first line of the table announces them.
 * - An object whose values are similar records has its own keys in column `(key)`.
 *
 * What this guarantees: the minified original can be rebuilt token for token from
 * the output, including number spellings, escapes, record order, and key order.
 * `JSON.parse` only validates and compares keys; no value passes through it. The
 * form is still a new representation, so the exact input is retained first.
 */

/** Containers nested deeper than this are copied verbatim. */
const MAX_DEPTH = 32;
const MIN_ROWS = 3;
const MAX_COLUMNS = 256;
/** Share of non-empty cells below which counting commas gets error-prone. */
const MIN_FILL = 0.5;
/** Longer lists inside one cell are hard to read; they stay JSON. */
const MAX_LIST_IN_CELL = 50;
const KIND_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const KIND_NAME = /^"[A-Za-z][\w.-]{0,23}"$/;
/** Said in the first line of a table that has such rows. */
const FULL_RECORDS = "; {...} and null rows are complete items";
/** A single table must beat the JSON it replaces by this share of tokens. */
const MIN_TABLE_SAVING = 0.1;
/**
 * The whole result must beat minified JSON by this share and this many estimated
 * tokens. The retrieval notice costs about 110 tokens, which flat records repay from
 * roughly 15 to 25 rows on; below that, JSON is what models know best.
 */
const MIN_SAVING = 0.15;
const MIN_SAVED_TOKENS = 150;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

// --- Parsing: positions in minified JSON; no value is ever converted. ---

interface Shape {
  /** Key tokens, verbatim and in order. */
  readonly keys: readonly string[];
  /** False when keys repeat or include `__proto__`. */
  readonly regular: boolean;
}

interface JsonNode {
  readonly kind: "scalar" | "array" | "object" | "opaque";
  readonly start: number;
  readonly end: number;
  readonly items: readonly JsonNode[];
  /** Present for objects only; objects with the same keys share it. */
  readonly shape?: Shape;
}

const NO_ITEMS: readonly JsonNode[] = [];

function endOfString(json: string, start: number): number {
  let index = start + 1;
  while (json.charCodeAt(index) !== QUOTE) {
    index += json.charCodeAt(index) === BACKSLASH ? 2 : 1;
  }
  return index + 1;
}

function endOfContainer(json: string, start: number): number {
  let depth = 0;
  let index = start;
  do {
    const char = json[index];
    if (char === '"') {
      index = endOfString(json, index);
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
    index += 1;
  } while (depth > 0);
  return index;
}

function describeShape(keys: readonly string[]): Shape {
  const names = new Set(
    keys.map((key) =>
      key.includes("\\") ? (JSON.parse(key) as string) : key.slice(1, -1),
    ),
  );
  return { keys, regular: names.size === keys.length && !names.has("__proto__") };
}

/** Parses minified JSON that is known to be valid. */
function parse(json: string): JsonNode {
  const shapes = new Map<string, Shape>();
  let position = 0;

  const value = (depth: number): JsonNode => {
    const start = position;
    const open = json[start];
    if (open !== "{" && open !== "[") {
      if (open === '"') {
        position = endOfString(json, start);
      } else {
        while (position < json.length && !",]}".includes(json.charAt(position))) {
          position += 1;
        }
      }
      return { kind: "scalar", start, end: position, items: NO_ITEMS };
    }
    if (depth === MAX_DEPTH) {
      position = endOfContainer(json, start);
      return { kind: "opaque", start, end: position, items: NO_ITEMS };
    }

    const close = open === "{" ? "}" : "]";
    const keys: string[] = [];
    const items: JsonNode[] = [];
    position += 1;
    while (json[position] !== close) {
      if (json[position] === ",") {
        position += 1;
      }
      if (open === "{") {
        const keyEnd = endOfString(json, position);
        keys.push(json.slice(position, keyEnd));
        position = keyEnd + 1;
      }
      items.push(value(depth + 1));
    }
    position += 1;
    if (open === "[") {
      return { kind: "array", start, end: position, items };
    }
    const signature = keys.join(",");
    let shape = shapes.get(signature);
    if (shape === undefined) {
      shape = describeShape(keys);
      shapes.set(signature, shape);
    }
    return { kind: "object", start, end: position, items, shape };
  };

  return value(0);
}

// --- Token estimate: decides between forms, never reported as a measurement. ---

/**
 * Cheap stand-in for a tokenizer: within about 10% of o200k_base on JSON and on the
 * tables made from it, while byte counts undervalue punctuation.
 */
function estimateTokens(text: string): number {
  let tokens = 0;
  let index = 0;
  while (index < text.length) {
    const kind = characterClass(text.charCodeAt(index));
    const start = index;
    do {
      index += 1;
    } while (index < text.length && characterClass(text.charCodeAt(index)) === kind);
    const length = index - start;
    if (kind === "letter") {
      tokens += 1 + Math.floor((length - 1) / 9);
    } else if (kind === "space") {
      tokens += length > 1 ? 1 : 0;
    } else if (kind === "other") {
      tokens += length * 0.8;
    } else {
      tokens += Math.ceil(length / 3);
    }
  }
  return tokens;
}

function characterClass(code: number): "letter" | "digit" | "space" | "other" | "mark" {
  if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) {
    return "letter";
  }
  if (code >= 0x30 && code <= 0x39) {
    return "digit";
  }
  if (code === 0x20) {
    return "space";
  }
  return code > 0x7f ? "other" : "mark";
}

// --- Cells ---

type CellFormat =
  | { readonly kind: "plain" }
  | { readonly kind: "url"; readonly prefix: string }
  | {
      readonly kind: "tuple";
      readonly list: boolean;
      readonly keys: readonly string[];
      readonly fields: readonly CellFormat[];
      /** Whether some of the objects lack some of the keys. */
      readonly sparse: boolean;
    };

const PLAIN: CellFormat = { kind: "plain" };

const PLAIN_KEY = /^"[A-Za-z_@$][\w@$-]*"$/;
/** Text that a reader could take for a number, also in other languages. */
const NUMBER_LIKE = /^[-+]?(?:0x[\da-f]*|[\d_]*(?:\.\d*)?(?:e[-+]?\d*)?)$/i;
const LITERAL_LIKE = /^(?:null|true|false|none|nil|undefined|nan|[-+]?infinity)$/i;
const NEEDS_QUOTES = /^[\s{[(<]|[\\,\u2028\u2029]|\s$/;
const BRACKETS = /[{}[\]]/;
const URL_PREFIX = /^[a-z][a-z\d+.-]*:\/\/[^\s"\\,/][^\s"\\,]*$/i;

function label(key: string): string {
  return PLAIN_KEY.test(key) ? key.slice(1, -1) : key;
}

/** `text` is the inside of a string token, verbatim. */
function stringCell(text: string, inTuple: boolean): string {
  const quoted =
    NEEDS_QUOTES.test(text) ||
    NUMBER_LIKE.test(text) ||
    LITERAL_LIKE.test(text) ||
    (inTuple && BRACKETS.test(text));
  return quoted ? `"${text}"` : text;
}

/** One column of a table; `values` has one entry per row, undefined for "key absent". */
interface Column {
  readonly label: string;
  readonly values: readonly (JsonNode | undefined)[];
  readonly format: CellFormat;
  readonly constant: boolean;
}

/** Which notations a text uses, for the legend. */
interface Rendered {
  readonly text: string;
  readonly notations: ReadonlySet<Notation>;
}
type Notation = "absent" | "tuple" | "key" | "kinds" | "table";

const NO_NOTATIONS: ReadonlySet<Notation> = new Set();

interface MergedKeys {
  readonly keys: readonly string[];
  /** Shapes whose key order contradicts `keys`, or with irregular keys. */
  readonly unfit: ReadonlySet<Shape>;
}

/** One key order that as many records as possible follow; frequent shapes go first. */
function mergeKeys(records: readonly JsonNode[]): MergedKeys | undefined {
  const counts = new Map<Shape, number>();
  for (const { shape } of records) {
    if (shape !== undefined) {
      counts.set(shape, (counts.get(shape) ?? 0) + 1);
    }
  }
  const shapes = [...counts].sort((a, b) => b[1] - a[1]).map(([shape]) => shape);

  let keys: string[] = [];
  let positions = new Map<string, number>();
  const unfit = new Set<Shape>();
  for (const shape of shapes) {
    let last = -1;
    const fits =
      shape.regular &&
      shape.keys.every((key) => {
        const position = positions.get(key);
        if (position === undefined) {
          return true;
        }
        const ascending = position > last;
        last = position;
        return ascending;
      });
    if (!fits) {
      unfit.add(shape);
      continue;
    }
    if (shape.keys.every((key) => positions.has(key))) {
      continue;
    }
    // Insert each new key right after the key that precedes it in this shape.
    const merged: string[] = [];
    let copied = 0;
    for (const key of shape.keys) {
      const position = positions.get(key);
      if (position === undefined) {
        merged.push(key);
      } else {
        merged.push(...keys.slice(copied, position + 1));
        copied = position + 1;
      }
    }
    keys = [...merged, ...keys.slice(copied)];
    if (keys.length > MAX_COLUMNS) {
      return undefined;
    }
    positions = new Map(keys.map((key, position) => [key, position]));
  }
  // The same name in two spellings would look like two columns.
  return describeShape(keys).regular ? { keys, unfit } : undefined;
}

/** Values of `records` per key, or undefined when too many cells would be empty. */
function valuesByKey(
  records: readonly (JsonNode | undefined)[],
  keys: readonly string[],
): (JsonNode | undefined)[][] | undefined {
  const members = records.reduce((sum, record) => sum + (record?.items.length ?? 0), 0);
  if (keys.length === 0 || members < MIN_FILL * records.length * keys.length) {
    return undefined;
  }
  const positions = new Map(keys.map((key, position) => [key, position]));
  const columns = keys.map(() =>
    Array.from<JsonNode | undefined>({ length: records.length }),
  );
  records.forEach((record, row) => {
    record?.shape?.keys.forEach((key, index) => {
      const column = columns[positions.get(key) ?? -1];
      if (column !== undefined) {
        column[row] = record.items[index];
      }
    });
  });
  return columns;
}

const isDefined = <T>(value: T | undefined): value is T => value !== undefined;

class TableWriter {
  constructor(private readonly json: string) {}

  /** The value as JSON in which record lists are replaced by tables where that helps. */
  render(node: JsonNode): Rendered {
    let text = this.raw(node);
    if (node.items.length === 0) {
      return { text, notations: NO_NOTATIONS };
    }
    const nested = node.items.map((item) => this.render(item));
    const notations = new Set<Notation>();
    for (const item of nested) {
      for (const notation of item.notations) {
        notations.add(notation);
      }
    }
    if (notations.size > 0) {
      const { shape } = node;
      const members = nested.map((item, index) =>
        shape === undefined ? item.text : `${shape.keys[index] ?? ""}:${item.text}`,
      );
      text = shape === undefined ? `[${members.join(",")}]` : `{${members.join(",")}}`;
    }

    let best: Rendered = { text, notations };
    const tables = this.tables(node);
    if (tables.length > 0) {
      let limit = estimateTokens(text) * (1 - MIN_TABLE_SAVING);
      for (const table of tables) {
        const tokens = estimateTokens(table.text);
        if (tokens < limit) {
          best = table;
          limit = tokens;
        }
      }
    }
    return best;
  }

  /** All ways to write `node` as one table. */
  private tables(node: JsonNode): Rendered[] {
    const records = node.items;
    const isRecord = (item: JsonNode): boolean =>
      item.kind === "object" || (node.kind === "array" && this.raw(item) === "null");
    if (records.length < MIN_ROWS || !records.every(isRecord)) {
      return [];
    }
    if (node.kind === "object") {
      return node.shape?.regular === true
        ? [this.oneKind(records, node.shape.keys)].filter(isDefined)
        : [];
    }
    return [this.oneKind(records), this.manyKinds(records)].filter(isDefined);
  }

  /** One header for all records. `names` are the keys of the records in an object. */
  private oneKind(
    records: readonly JsonNode[],
    names?: readonly string[],
  ): Rendered | undefined {
    const merged = mergeKeys(records);
    if (merged === undefined || (names !== undefined && merged.unfit.size > 0)) {
      return undefined;
    }
    const fitting = records.filter(
      ({ shape }) => shape !== undefined && !merged.unfit.has(shape),
    );
    const notations = new Set<Notation>(["table"]);
    const group = this.group(fitting, merged.keys, "", notations, names);
    if (group === undefined) {
      return undefined;
    }

    if (fitting.length === records.length) {
      return table(group.rows, group.header, "", notations);
    }
    // Rows that start with "{" or consist of "null" must have no other meaning.
    if (group.rows.some((row) => row.startsWith("{") || row === "null")) {
      return undefined;
    }
    const next = group.rows.values();
    const rows = records.map((record) =>
      record.shape === undefined || merged.unfit.has(record.shape)
        ? this.raw(record)
        : (next.next().value ?? ""),
    );
    return table(rows, group.header, FULL_RECORDS, notations);
  }

  /** One header per kind of record, where a kind is a list of keys. */
  private manyKinds(records: readonly JsonNode[]): Rendered | undefined {
    const byShape = new Map<Shape | undefined, JsonNode[]>();
    for (const record of records) {
      const members = byShape.get(record.shape);
      if (members === undefined) {
        byShape.set(record.shape, [record]);
      } else {
        members.push(record);
      }
    }
    const kinds = [...byShape].filter(
      ([shape, members]) =>
        shape?.regular === true &&
        shape.keys.length <= MAX_COLUMNS &&
        members.length >= MIN_ROWS,
    );
    if (kinds.length < 2 || kinds.length > KIND_LETTERS.length) {
      return undefined;
    }

    const notations = new Set<Notation>(["table", "kinds"]);
    const header: string[] = [];
    const rowsOf = new Map<Shape | undefined, Iterator<string, undefined>>();
    const names = this.kindNames(kinds.map(([, members]) => members));
    for (const [index, [shape, members]] of kinds.entries()) {
      const name = names[index] ?? "";
      const group = this.group(members, shape?.keys ?? [], name, notations);
      if (group === undefined) {
        return undefined;
      }
      header.push(...group.header);
      rowsOf.set(shape, group.rows.values());
    }
    const rows = records.map(
      (record) => rowsOf.get(record.shape)?.next().value ?? this.raw(record),
    );
    const details = `, kinds ${names.join(",")}${kinds.length < byShape.size ? FULL_RECORDS : ""}`;
    return table(rows, header, details, notations);
  }

  /** The values of a key that tells the kinds apart, such as `type`, else letters. */
  private kindNames(kinds: readonly (readonly JsonNode[])[]): readonly string[] {
    for (const key of kinds[0]?.[0]?.shape?.keys ?? []) {
      const names = kinds.map((records) => {
        const index = records[0]?.shape?.keys.indexOf(key) ?? -1;
        if (index === -1) {
          return "";
        }
        const values = records.map((record) => this.raw(record.items[index]));
        return values.every((value) => value === values[0]) ? (values[0] ?? "") : "";
      });
      if (
        new Set(names).size === names.length &&
        names.every(
          (name) => KIND_NAME.test(name) && !LITERAL_LIKE.test(name.slice(1, -1)),
        )
      ) {
        return names.map((name) => name.slice(1, -1));
      }
    }
    return kinds.map((_, index) => KIND_LETTERS.charAt(index));
  }

  /** Header lines and rows for records that all follow the order of `keys`. */
  private group(
    records: readonly JsonNode[],
    keys: readonly string[],
    kind: string,
    notations: Set<Notation>,
    names?: readonly string[],
  ): { readonly header: readonly string[]; readonly rows: string[] } | undefined {
    const byKey = records.length < MIN_ROWS ? undefined : valuesByKey(records, keys);
    if (byKey === undefined) {
      return undefined;
    }
    const all: Column[] = [];
    keys.forEach((key, index) => {
      this.addColumns(label(key), byKey[index] ?? [], all);
    });
    // Rows need something to show, unless a kind or a key already does that.
    const firstVaries = kind === "" && names === undefined;
    const keepConstants = firstVaries && all.every((column) => column.constant);
    const columns: Column[] = [];
    const constants: Column[] = [];
    const positions: number[] = [];
    all.forEach((column, index) => {
      if (column.constant && !keepConstants) {
        constants.push(column);
        positions.push(index + 1);
      } else {
        columns.push(column);
      }
    });

    const tag = kind === "" ? "" : `${kind} `;
    const header: string[] = [];
    if (constants.length > 0) {
      // Positions are needed to rebuild the key order, except at the end.
      const trailing = positions[0] === columns.length + 1;
      const where = trailing ? "" : ` [key order ${positions.join(",")}]`;
      const cells = constants.map(
        (column) => `${column.label}=${this.cell(column.values[0], PLAIN, false)}`,
      );
      header.push(`every ${tag}row${where}: ${cells.join(",")}`);
    }
    const prefixes = columns.flatMap((column) =>
      urlPrefixes(column.label, column.format),
    );
    if (prefixes.length > 0) {
      header.push(`${tag}url prefix: ${prefixes.join(",")}`);
    }
    const labels = columns.map((column) => column.label + formatLabel(column.format));
    if (names !== undefined) {
      labels.unshift("(key)");
      notations.add("key");
    }
    header.push(`${kind === "" ? "" : `${kind}: `}${labels.join(",")}`);

    if (
      columns.some(
        (column) => column.values.includes(undefined) || hasAbsentKeys(column.format),
      )
    ) {
      notations.add("absent");
    }
    if (columns.some((column) => column.format.kind === "tuple")) {
      notations.add("tuple");
    }
    const rows = records.map((_, row) => {
      const cells = columns.map((column) =>
        this.cell(column.values[row], column.format, false),
      );
      if (names !== undefined) {
        cells.unshift(stringCell((names[row] ?? "").slice(1, -1), false));
      }
      if (kind !== "") {
        cells.unshift(kind);
      }
      return cells.join(",");
    });
    return { header, rows };
  }

  /** Adds the column of one key, or one column per nested key. */
  private addColumns(
    name: string,
    values: readonly (JsonNode | undefined)[],
    columns: Column[],
  ): void {
    const present = values.filter(isDefined);
    const first = this.raw(present[0]);
    if (
      present.length === values.length &&
      present.every((value) => this.raw(value) === first)
    ) {
      columns.push({ label: name, values, format: PLAIN, constant: true });
      return;
    }
    // Empty objects would be indistinguishable from an absent key.
    if (present.every((value) => value.kind === "object" && value.items.length > 0)) {
      const merged = mergeKeys(present);
      const byKey =
        merged?.unfit.size === 0 ? valuesByKey(values, merged.keys) : undefined;
      if (merged !== undefined && byKey !== undefined) {
        merged.keys.forEach((key, index) => {
          this.addColumns(`${name}.${label(key)}`, byKey[index] ?? [], columns);
        });
        return;
      }
    }
    columns.push({ label: name, values, format: this.format(present), constant: false });
  }

  /** The shortest unambiguous format for the values of one column. */
  private format(values: readonly JsonNode[]): CellFormat {
    const present = values.filter((value) => this.raw(value) !== "null");
    const list = present.some((value) => value.kind === "array");
    const isContainer = present.every(
      (value) => value.kind === (list ? "array" : "object"),
    );
    if (!isContainer) {
      return this.urlFormat(present);
    }
    if (present.some((value) => list && value.items.length > MAX_LIST_IN_CELL)) {
      return PLAIN;
    }
    const records = list ? present.flatMap((value) => value.items) : present;
    if (records.length < MIN_ROWS || records.some((record) => record.kind !== "object")) {
      return PLAIN;
    }
    const merged = mergeKeys(records);
    const byKey =
      merged?.unfit.size === 0 ? valuesByKey(records, merged.keys) : undefined;
    if (merged === undefined || byKey === undefined) {
      return PLAIN;
    }
    const fields = byKey.map((column) => this.format(column.filter(isDefined)));
    const sparse = byKey.some((column) => column.includes(undefined));
    return { kind: "tuple", list, keys: merged.keys, fields, sparse };
  }

  private urlFormat(values: readonly JsonNode[]): CellFormat {
    const first = values[0];
    if (first === undefined || values.length < MIN_ROWS || !this.isString(first)) {
      return PLAIN;
    }
    let common = this.raw(first).slice(1, -1);
    for (const value of values) {
      if (!this.isString(value)) {
        return PLAIN;
      }
      let length = 0;
      while (
        length < common.length &&
        common.charCodeAt(length) === this.json.charCodeAt(value.start + 1 + length)
      ) {
        length += 1;
      }
      common = common.slice(0, length);
      if (length === 0) {
        return PLAIN;
      }
    }
    // Cells keep the "/" so that they still look like the end of a URL.
    const prefix = common.slice(0, Math.max(0, common.lastIndexOf("/")));
    return URL_PREFIX.test(prefix) ? { kind: "url", prefix } : PLAIN;
  }

  private cell(node: JsonNode | undefined, format: CellFormat, inTuple: boolean): string {
    if (node === undefined) {
      return "";
    }
    if (format.kind === "tuple" && node.kind === "object") {
      let index = 0;
      const cells = format.keys.map((key, field) => {
        if (node.shape?.keys[index] !== key) {
          return "";
        }
        index += 1;
        return this.cell(node.items[index - 1], format.fields[field] ?? PLAIN, true);
      });
      return `{${cells.join(",")}}`;
    }
    if (format.kind === "tuple" && node.kind === "array") {
      return `[${node.items.map((item) => this.cell(item, format, true)).join(",")}]`;
    }
    if (this.isString(node)) {
      const skipped = format.kind === "url" ? format.prefix.length : 0;
      return stringCell(this.json.slice(node.start + 1 + skipped, node.end - 1), inTuple);
    }
    return this.raw(node);
  }

  private isString(node: JsonNode): boolean {
    return this.json.charCodeAt(node.start) === QUOTE;
  }

  private raw(node: JsonNode | undefined): string {
    return node === undefined ? "" : this.json.slice(node.start, node.end);
  }
}

function formatLabel(format: CellFormat): string {
  if (format.kind !== "tuple") {
    return "";
  }
  const fields = format.keys.map(
    (key, index) => label(key) + formatLabel(format.fields[index] ?? PLAIN),
  );
  return `${format.list ? "[]" : ""}{${fields.join(",")}}`;
}

function hasAbsentKeys(format: CellFormat): boolean {
  return format.kind === "tuple" && (format.sparse || format.fields.some(hasAbsentKeys));
}

function urlPrefixes(name: string, format: CellFormat): string[] {
  if (format.kind === "url") {
    return [`${name}=${format.prefix}`];
  }
  return format.kind === "tuple"
    ? format.fields.flatMap((field, index) =>
        urlPrefixes(`${name}.${label(format.keys[index] ?? "")}`, field),
      )
    : [];
}

function table(
  rows: readonly string[],
  header: readonly string[],
  details: string,
  notations: ReadonlySet<Notation>,
): Rendered {
  const open = `<table ${String(rows.length)} rows${details}>`;
  return { text: [open, ...header, ...rows, "</table>"].join("\n"), notations };
}

/** One line that explains the notations in use and no others. */
function legend(source: "JSON" | "NDJSON", used: ReadonlySet<Notation>): string {
  const parts = [
    "each table row is one object",
    "text without quotes is a string, except numbers, true, false, null",
  ];
  if (used.has("absent")) {
    parts.push("empty cell = key absent");
  }
  if (used.has("tuple")) {
    parts.push('in a column x{a,b}, {1,2} means {"a":1,"b":2}');
  }
  if (used.has("kinds")) {
    parts.push("the first cell names the header to use");
  }
  if (used.has("key")) {
    parts.push("(key) = the object's key in its parent");
  }
  return `${source} with tables: ${parts.join("; ")}.`;
}

// --- Strategy ---

const unchanged = (message: string): StrategyOutcome => ({
  status: "unchanged",
  reason: "no-optimization-benefit",
  message,
});

/** The records of newline-delimited JSON objects as one JSON array, else undefined. */
function joinNdjson(content: string): string | undefined {
  const text = content.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) {
    return undefined;
  }
  const lines = text.split(/\r?\n/);
  if (lines.length < MIN_ROWS) {
    return undefined;
  }
  for (const line of lines) {
    if (!line.startsWith("{")) {
      return undefined;
    }
    try {
      JSON.parse(line);
    } catch {
      return undefined;
    }
  }
  return `[${lines.join(",")}]`;
}

async function apply(
  content: string,
  context: StrategyContext,
): Promise<StrategyOutcome> {
  const isNdjson = context.contentType === "log";
  const source = isNdjson ? joinNdjson(content) : content;
  if (source === undefined) {
    return unchanged("Content is not newline-delimited JSON objects");
  }
  const compaction = await jsonCompactionStrategy.apply(source, context);
  if (compaction.status === "unchanged" && compaction.reason === "invalid-content") {
    return compaction;
  }
  const json = compaction.status === "optimized" ? compaction.content : source;

  const root = parse(json);
  const { text, notations } = new TableWriter(json).render(root);
  if (notations.size === 0 || (isNdjson && !text.startsWith("<table"))) {
    return unchanged("No list of similar records that is shorter as a table");
  }

  const optimized = `${legend(isNdjson ? "NDJSON" : "JSON", notations)}\n${text}`;
  const before = estimateTokens(json);
  const saved = before - estimateTokens(optimized);
  if (
    saved < MIN_SAVED_TOKENS ||
    saved < MIN_SAVING * before ||
    optimized.length >= json.length
  ) {
    return unchanged("Tables would save too little over minified JSON");
  }

  await context.retain(content);
  return {
    status: "optimized",
    content: optimized,
    notes: ["Listed repeated JSON keys once in table headers; original retained"],
  };
}

export const jsonTableStrategy: OptimizationStrategy = {
  metadata: defineStrategy({
    name: "json-table",
    version: "1.0.0",
    description:
      "Shows lists of similar JSON records as tables that state each key once, retaining the original.",
    supportedContentTypes: ["json", "log"],
    lossless: false,
    reversible: true,
    requiresStorage: true,
    qualities: ["recoverable-via-reference"],
  }),
  apply,
};
