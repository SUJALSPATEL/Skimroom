/**
 * Reads the notation of `json-table` (described in `json-table.ts`) back into JSON.
 *
 * The strategy uses this to check each of its results against the input before it
 * delivers them, so nothing here may rely on how the writer builds a table: the only
 * input is the text itself. Anything unexpected in the text is an error.
 *
 * Linear in the size of the JSON; recursion is bounded by `MAX_DEPTH`.
 */

/** Containers nested deeper than this are copied verbatim and never hold tables. */
export const MAX_DEPTH = 32;

/** Text copied verbatim, or a container that was put together from several places. */
type Value =
  | string
  | {
      /** Key tokens of an object; absent for a list. */
      readonly keys?: readonly string[];
      readonly items: readonly Value[];
    };

/** How to read the cells of one column. */
interface Column {
  /** Key tokens from the row's object down to the value. */
  readonly path: readonly string[];
  /** For `x{a,b}` and `x[]{a,b}`: the columns between the braces. */
  readonly fields?: readonly Column[];
}

/** Where the parts of an object come from: a cell number, a fixed value, or both nested. */
type Template = Map<
  string,
  Template | { readonly cell: number } | { readonly value: Value }
>;

interface Header {
  readonly keyed: boolean;
  readonly columns: readonly Column[];
  readonly template: Template;
}

const LITERAL = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/;
const TABLE_START =
  /^<table (\d+) rows(?:, kinds ([\w.,-]+))?(; \{\.\.\.\} and null rows are complete items)?>$/;
const PLAIN_KEY = /[\w@$-]+/y;

class Reader {
  private position = 0;

  constructor(private readonly text: string) {}

  document(): { readonly value: Value; readonly ndjson: boolean } {
    const legend = this.line();
    const ndjson = legend.startsWith("NDJSON with tables: ");
    if (!ndjson && !legend.startsWith("JSON with tables: ")) {
      this.fail("a legend");
    }
    const value = this.value(0);
    if (this.position !== this.text.length) {
      this.fail("the end");
    }
    return { value, ndjson };
  }

  private fail(expected: string): never {
    throw new Error(`Expected ${expected} at position ${String(this.position)}`);
  }

  private take(expected: string): boolean {
    const found = this.text.startsWith(expected, this.position);
    this.position += found ? expected.length : 0;
    return found;
  }

  private expect(expected: string): void {
    if (!this.take(expected)) {
      this.fail(JSON.stringify(expected));
    }
  }

  private line(): string {
    const end = this.text.indexOf("\n", this.position);
    if (end === -1) {
      this.fail("a line");
    }
    const line = this.text.slice(this.position, end);
    this.position = end + 1;
    return line;
  }

  /** A string token, verbatim. */
  private string(): string {
    const end = endOfString(this.text, this.position);
    const token = this.text.slice(this.position, end);
    this.position = end;
    return token;
  }

  /** The characters up to the first one in `stops`. */
  private until(stops: string): string {
    const start = this.position;
    while (
      this.position < this.text.length &&
      !stops.includes(this.text.charAt(this.position))
    ) {
      this.position += 1;
    }
    return this.text.slice(start, this.position);
  }

  /** A whole container, verbatim. */
  private container(): string {
    const start = this.position;
    this.position = endOfContainer(this.text, start);
    return this.text.slice(start, this.position);
  }

  /** JSON in which a table may stand for a list or an object. */
  private value(depth: number): Value {
    const open = this.text[this.position];
    if (open === "<") {
      return this.table();
    }
    if (open === '"') {
      return this.string();
    }
    if (open !== "{" && open !== "[") {
      const token = this.until(",]}");
      return LITERAL.test(token) ? token : this.fail("a JSON value");
    }
    if (depth === MAX_DEPTH) {
      return this.container();
    }
    this.position += 1;
    const close = open === "{" ? "}" : "]";
    const keys: string[] = [];
    const items: Value[] = [];
    while (!this.take(close)) {
      if (items.length > 0) {
        this.expect(",");
      }
      if (open === "{") {
        keys.push(this.string());
        this.expect(":");
      }
      items.push(this.value(depth + 1));
    }
    return open === "{" ? { keys, items } : { items };
  }

  private table(): Value {
    const start = TABLE_START.exec(this.line());
    if (start === null) {
      this.fail("a table");
    }
    const kinds = start[2]?.split(",");
    const single = kinds === undefined ? this.header("") : undefined;
    const headers = new Map(kinds?.map((kind) => [kind, this.header(kind)]));

    const names: string[] = [];
    const items: Value[] = [];
    for (let count = Number(start[1]); count > 0; count -= 1) {
      if (start[3] !== undefined && this.atCompleteItem()) {
        items.push(this.line());
        continue;
      }
      const header = single ?? headers.get(this.until(",\n")) ?? this.fail("a kind");
      if (header.keyed) {
        const name = this.cell({ path: [] }, false);
        names.push(typeof name === "string" ? name : this.fail("a key"));
      }
      const isFirst = single !== undefined && !header.keyed;
      const cells = header.columns.map((column, index) => {
        if (index > 0 || !isFirst) {
          this.expect(",");
        }
        return this.cell(column, false);
      });
      this.expect("\n");
      items.push(assemble(header.template, cells) ?? { keys: [], items: [] });
    }
    this.expect("</table>");
    return single?.keyed === true ? { keys: names, items } : { items };
  }

  private atCompleteItem(): boolean {
    return (
      this.text[this.position] === "{" || this.text.startsWith("null\n", this.position)
    );
  }

  /** The lines above the rows that belong to `kind`, or to the whole table. */
  private header(kind: string): Header {
    const template: Template = new Map();
    if (this.take(kind === "" ? "every row: " : `every ${kind} row: `)) {
      do {
        const { path } = this.column(0);
        this.expect("=");
        const value = this.cell({ path }, false) ?? this.fail("a value");
        place(template, path, { value });
      } while (this.take(","));
      this.expect("\n");
    }
    if (kind !== "") {
      this.expect(`${kind}: `);
    }
    const keyed = this.take("(key)");
    const columns: Column[] = [];
    if (!this.take("\n")) {
      do {
        if (keyed && columns.length === 0) {
          this.expect(",");
        }
        const column = this.column(0);
        place(template, column.path, { cell: columns.length });
        columns.push(column);
      } while (this.take(","));
      this.expect("\n");
    }
    return { keyed, columns, template };
  }

  private column(depth: number): Column {
    const path: string[] = [];
    do {
      if (this.text[this.position] === '"') {
        path.push(this.string());
      } else {
        PLAIN_KEY.lastIndex = this.position;
        const key = PLAIN_KEY.exec(this.text)?.[0] ?? this.fail("a key");
        this.position += key.length;
        path.push(`"${key}"`);
      }
    } while (this.take("."));
    if (depth + path.length > MAX_DEPTH) {
      this.fail("less nesting");
    }
    if (!this.take("[]{") && !this.take("{")) {
      return { path };
    }
    const fields: Column[] = [];
    do {
      fields.push(this.column(depth + path.length));
    } while (this.take(","));
    this.expect("}");
    return { path, fields };
  }

  /** The value of one cell, or undefined when the key is absent. */
  private cell(column: Column, inTuple: boolean): Value | undefined {
    const open = this.text[this.position];
    if (open === '"') {
      return this.string();
    }
    if (open === "{" || open === "[") {
      return column.fields === undefined
        ? this.container()
        : this.tuples(column, column.fields, open);
    }
    const text = this.until(inTuple ? ",{}[]\n" : ",\n");
    if (text === "") {
      return undefined;
    }
    return LITERAL.test(text) ? text : `"${text}"`;
  }

  private tuples(column: Column, fields: readonly Column[], open: "{" | "["): Value {
    this.position += 1;
    const items: Value[] = [];
    if (open === "[") {
      while (!this.take("]")) {
        if (items.length > 0) {
          this.expect(",");
        }
        this.expect("{");
        this.position -= 1;
        items.push(this.tuples(column, fields, "{"));
      }
      return { items };
    }
    const keys: string[] = [];
    fields.forEach((field, index) => {
      if (index > 0) {
        this.expect(",");
      }
      const value = this.cell(field, true);
      if (value !== undefined) {
        keys.push(field.path[0] ?? this.fail("a key"));
        items.push(value);
      }
    });
    this.expect("}");
    return { keys, items };
  }
}

/** Adds one source to the template; two for the same key are an error. */
function place(
  template: Template,
  path: readonly string[],
  source: { readonly cell: number } | { readonly value: Value },
): void {
  let parent = template;
  for (const key of path.slice(0, -1)) {
    const child = parent.get(key) ?? (new Map() as Template);
    if (!(child instanceof Map)) {
      throw new Error(`${key} is both a value and an object`);
    }
    parent.set(key, child);
    parent = child;
  }
  const last = path.at(-1);
  if (last === undefined || parent.has(last)) {
    throw new Error("A column occurs twice");
  }
  parent.set(last, source);
}

/** The object that a row describes, or undefined when all of its keys are absent. */
function assemble(
  template: Template,
  cells: readonly (Value | undefined)[],
): Value | undefined {
  const keys: string[] = [];
  const items: Value[] = [];
  for (const [key, source] of template) {
    let value: Value | undefined;
    if (source instanceof Map) {
      value = assemble(source, cells);
    } else {
      value = "cell" in source ? cells[source.cell] : source.value;
    }
    if (value !== undefined) {
      keys.push(key);
      items.push(value);
    }
  }
  return items.length === 0 ? undefined : { keys, items };
}

/** Position after the string token that starts at `start`. */
function endOfString(text: string, start: number): number {
  if (text[start] === '"') {
    for (let index = start + 1; index < text.length; index += 1) {
      const char = text[index];
      if (char === '"') {
        return index + 1;
      }
      if (char === "\\") {
        index += 1;
      }
    }
  }
  throw new Error(`Expected a string at position ${String(start)}`);
}

/** Position after the container that starts at `start`. */
function endOfContainer(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      index = endOfString(text, index);
      continue;
    }
    index += 1;
    if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  throw new Error(`Container without end at position ${String(start)}`);
}

function serialize(value: Value): string {
  if (typeof value === "string") {
    return value;
  }
  const { keys } = value;
  const items = value.items.map((item, index) =>
    keys === undefined ? serialize(item) : `${keys[index] ?? ""}:${serialize(item)}`,
  );
  return keys === undefined ? `[${items.join(",")}]` : `{${items.join(",")}}`;
}

/** Compares decoded values with minified JSON, token by token. */
class Comparison {
  private position = 0;

  constructor(private readonly json: string) {}

  matches(value: Value): boolean {
    return this.next(value) && this.position === this.json.length;
  }

  private take(expected: string): boolean {
    const found = this.json.startsWith(expected, this.position);
    this.position += expected.length;
    return found;
  }

  /** Whether `value` comes next. What follows a scalar shows that it ends there. */
  private next(value: Value): boolean {
    if (typeof value === "string") {
      return this.take(value);
    }
    const { keys, items } = value;
    if (keys !== undefined) {
      return this.nextObject(keys, items);
    }
    return (
      this.take("[") &&
      items.every((item, index) => (index === 0 || this.take(",")) && this.next(item)) &&
      this.take("]")
    );
  }

  /** Members may come in another order, as long as no key occurs twice. */
  private nextObject(keys: readonly string[], items: readonly Value[]): boolean {
    if (!this.take("{")) {
      return false;
    }
    let remaining: Map<string, Value> | undefined;
    for (let index = 0; index < items.length; index += 1) {
      if (index > 0 && !this.take(",")) {
        return false;
      }
      if (this.json[this.position] !== '"') {
        return false;
      }
      const end = endOfString(this.json, this.position);
      const key = this.json.slice(this.position, end);
      this.position = end;
      if (remaining === undefined && key !== keys[index]) {
        if (hasRepeatedKey(keys)) {
          return false;
        }
        remaining = new Map();
        for (let rest = index; rest < items.length; rest += 1) {
          remaining.set(keys[rest] ?? "", items[rest] ?? "");
        }
      }
      const item = remaining === undefined ? items[index] : remaining.get(key);
      remaining?.delete(key);
      if (item === undefined || !this.take(":") || !this.next(item)) {
        return false;
      }
    }
    return this.take("}");
  }
}

function hasRepeatedKey(keys: readonly string[]): boolean {
  const names = keys.map((key) =>
    key.includes("\\") ? (JSON.parse(key) as string) : key.slice(1, -1),
  );
  return new Set(names).size < keys.length;
}

/**
 * The minified JSON that a `json-table` text stands for; for NDJSON, one line per
 * record. Members of an object can come in another order than in the original.
 *
 * @throws Error when the text does not follow the notation.
 */
export function decodeJsonTable(text: string): string {
  const { value, ndjson } = new Reader(text).document();
  return ndjson && typeof value !== "string"
    ? value.items.map(serialize).join("\n")
    : serialize(value);
}

/**
 * Whether a `json-table` text stands for exactly `json`: the same tokens, the same
 * order of list items, and the same keys in each object. Only the order of members
 * may differ, and only in objects that the table took apart; all JSON copied into the
 * text, such as complete records and objects with repeated keys, must be identical.
 *
 * @param json - Minified JSON; for NDJSON, a list of the records.
 */
export function representsJson(text: string, json: string): boolean {
  try {
    return new Comparison(json).matches(new Reader(text).document().value);
  } catch {
    return false;
  }
}
