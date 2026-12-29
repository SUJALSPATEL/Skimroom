import { describe, expect, it } from "vitest";

import { jsonTableStrategy } from "../src/strategies/json-table.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import type { StrategyOutcome } from "../src/strategies/strategy.js";
import {
  jsonTokens,
  randomJsonText,
  seededRandom,
  withoutInsignificantWhitespace,
} from "./helpers/json-text.js";

async function run(
  content: string,
  contentType: "json" | "log" = "json",
): Promise<{ outcome: StrategyOutcome; retained: string[] }> {
  const retained: string[] = [];
  const outcome = await jsonTableStrategy.apply(content, {
    contentType,
    canRetain: true,
    retain: (original) => {
      retained.push(original);
      return Promise.resolve(new InMemoryContentStore().put(original).reference);
    },
  });
  return { outcome, retained };
}

/** The optimized text, after checking that it decodes to the input's tokens. */
async function optimized(
  content: string,
  contentType: "json" | "log" = "json",
): Promise<string> {
  const { outcome, retained } = await run(content, contentType);
  if (outcome.status !== "optimized") {
    throw new Error(`expected an optimized outcome: ${outcome.message}`);
  }
  expect(retained).toEqual([content]);
  expect(outcome.content.length).toBeLessThan(content.length);
  expect(decode(outcome.content)).toBe(minified(content, contentType));
  return outcome.content;
}

async function expectUnchanged(content: string, type: "json" | "log" = "json") {
  const { outcome, retained } = await run(content, type);
  expect(outcome.status).toBe("unchanged");
  expect(retained).toEqual([]);
}

function minified(content: string, contentType: "json" | "log"): string {
  return contentType === "json"
    ? withoutInsignificantWhitespace(content)
    : content.trim().split(/\r?\n/).map(withoutInsignificantWhitespace).join("\n");
}

// --- Decoder: written against the documented notation, sharing no code with `src`. ---

type Format =
  | { kind: "plain"; prefix: string }
  | { kind: "tuple"; list: boolean; fields: { path: string[]; format: Format }[] };

interface Leaf {
  path: string[];
  format: Format;
  constant?: string;
}

const JSON_LITERAL = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/;

class Decoder {
  private at = 0;
  private readonly sticky = new Map<string, RegExp>();

  constructor(private readonly text: string) {}

  document(): string {
    const ndjson = this.line().startsWith("NDJSON with tables: ");
    const value = ndjson ? this.table("\n") : this.value();
    expect(this.at).toBe(this.text.length);
    return value;
  }

  private match(pattern: RegExp): string | undefined {
    let sticky = this.sticky.get(pattern.source);
    if (sticky === undefined) {
      sticky = new RegExp(pattern.source, "y");
      this.sticky.set(pattern.source, sticky);
    }
    sticky.lastIndex = this.at;
    const found = sticky.exec(this.text)?.[0];
    this.at += found?.length ?? 0;
    return found;
  }

  private take(expected: string): boolean {
    const found = this.text.startsWith(expected, this.at);
    this.at += found ? expected.length : 0;
    return found;
  }

  private must(expected: string): void {
    if (!this.take(expected)) {
      const rest = this.text.slice(this.at, this.at + 40);
      throw new Error(`expected ${JSON.stringify(expected)} at ${JSON.stringify(rest)}`);
    }
  }

  private peekLine(): string {
    return this.text.slice(this.at, this.text.indexOf("\n", this.at));
  }

  private line(): string {
    const line = this.peekLine();
    this.at += line.length + 1;
    return line;
  }

  /** A JSON value in which `<table` may stand for any list or object. */
  private value(): string {
    if (this.text.startsWith("<table ", this.at)) {
      return this.table();
    }
    const open = this.match(/[{[]/);
    if (open === undefined) {
      return this.match(/"(?:[^"\\]|\\.)*"|[-+.\w]+/) ?? this.fail();
    }
    const close = open === "{" ? "}" : "]";
    const members: string[] = [];
    while (!this.take(close)) {
      if (members.length > 0) {
        this.must(",");
      }
      let key = "";
      if (open === "{") {
        key = `${this.match(/"(?:[^"\\]|\\.)*"/) ?? this.fail()}:`;
        this.must(":");
      }
      members.push(key + this.value());
    }
    return `${open}${members.join(",")}${close}`;
  }

  private fail(): never {
    throw new Error(`cannot decode ${this.text.slice(this.at, this.at + 60)}`);
  }

  private table(lines?: string): string {
    const head =
      /^<table (\d+) rows(?:, kinds ([^;]+))?(; \{\.\.\.\} and null rows are complete items)?>$/.exec(
        this.line(),
      );
    const count = Number(head?.[1] ?? this.fail());
    const kinds = head?.[2]?.split(",") ?? [""];
    const headers = new Map(kinds.map((kind) => [kind, this.header(kind)]));

    const rows: string[] = [];
    let keyed = false;
    for (let row = 0; row < count; row += 1) {
      if (head?.[3] !== undefined && /^(?:\{|null$)/.test(this.peekLine())) {
        rows.push(this.value());
        this.must("\n");
        continue;
      }
      const kind = head?.[2] === undefined ? "" : (this.match(/[\w.-]+/) ?? this.fail());
      const header = headers.get(kind) ?? this.fail();
      let first = kind === "";
      let name: string | undefined;
      if (header.keyed) {
        keyed = true;
        name = this.cell({ kind: "plain", prefix: "" }, /[^,\n]+/) ?? this.fail();
        first = false;
      }
      const cells = header.leaves.map((leaf): [string[], string | undefined] => {
        if (leaf.constant !== undefined) {
          return [leaf.path, leaf.constant];
        }
        if (!first) {
          this.must(",");
        }
        first = false;
        return [leaf.path, this.cell(leaf.format, /[^,\n]+/)];
      });
      this.must("\n");
      rows.push((name === undefined ? "" : `${name}:`) + nest(cells));
    }
    this.must("</table>");
    if (lines !== undefined) {
      return rows.join(lines);
    }
    return keyed ? `{${rows.join(",")}}` : `[${rows.join(",")}]`;
  }

  private header(kind: string): { leaves: Leaf[]; keyed: boolean } {
    const tag = kind === "" ? "" : `${kind} `;
    const constants: Leaf[] = [];
    let positions: number[] = [];
    if (this.take(`every ${tag}row`)) {
      if (this.take(" [key order ")) {
        positions = (this.match(/[\d,]+/) ?? "").split(",").map(Number);
        this.must("]");
      }
      this.must(": ");
      do {
        const { path } = this.label();
        this.must("=");
        const constant = this.cell({ kind: "plain", prefix: "" }, /[^,\n]+/);
        constants.push({
          path,
          format: { kind: "plain", prefix: "" },
          constant: constant ?? this.fail(),
        });
      } while (this.take(","));
      this.must("\n");
    }
    const prefixes = new Map<string, string>();
    if (this.take(`${tag}url prefix: `)) {
      do {
        const { path } = this.label();
        this.must("=");
        prefixes.set(path.join("."), this.match(/[^,\n]+/) ?? this.fail());
      } while (this.take(","));
      this.must("\n");
    }
    if (kind !== "") {
      this.must(`${kind}: `);
    }
    const keyed = this.take("(key)");
    const leaves: Leaf[] = [];
    if (keyed ? this.take(",") : this.text[this.at] !== "\n") {
      do {
        leaves.push(this.label());
      } while (this.take(","));
    }
    this.must("\n");
    for (const leaf of leaves) {
      setPrefixes(leaf.path, leaf.format, prefixes);
    }
    expect(prefixes.size).toBe(0);
    constants.forEach((constant, index) => {
      leaves.splice((positions[index] ?? leaves.length + 1) - 1, 0, constant);
    });
    return { leaves, keyed };
  }

  private label(): { path: string[]; format: Format } {
    const path: string[] = [];
    do {
      const key = this.match(/"(?:[^"\\]|\\.)*"|[\w@$-]+/) ?? this.fail();
      path.push(key.startsWith('"') ? key : `"${key}"`);
    } while (this.take("."));
    const list = this.take("[]");
    if (!this.take("{")) {
      return { path, format: { kind: "plain", prefix: "" } };
    }
    const fields = [];
    do {
      fields.push(this.label());
    } while (this.take(","));
    this.must("}");
    return { path, format: { kind: "tuple", list, fields } };
  }

  private cell(format: Format, bare: RegExp): string | undefined {
    const char = this.text[this.at];
    if (format.kind === "tuple" && char === "{") {
      this.must("{");
      const cells = format.fields.map((field, index): [string[], string | undefined] => {
        if (index > 0) {
          this.must(",");
        }
        return [field.path, this.cell(field.format, /[^,\n{}[\]]+/)];
      });
      this.must("}");
      return nest(cells);
    }
    if (format.kind === "tuple" && char === "[") {
      this.must("[");
      const items: string[] = [];
      while (!this.take("]")) {
        if (items.length > 0) {
          this.must(",");
        }
        items.push(this.cell(format, /[^,\n{}[\]]+/) ?? this.fail());
      }
      return `[${items.join(",")}]`;
    }
    const prefix = format.kind === "plain" ? format.prefix : "";
    if (char === '"') {
      return `"${prefix}${this.value().slice(1)}`;
    }
    if (char === "{" || char === "[") {
      return this.value();
    }
    const text = this.match(bare);
    return text === undefined || JSON_LITERAL.test(text) ? text : `"${prefix}${text}"`;
  }
}

function setPrefixes(path: string[], format: Format, prefixes: Map<string, string>) {
  if (format.kind === "plain") {
    format.prefix = prefixes.get(path.join(".")) ?? "";
    prefixes.delete(path.join("."));
    return;
  }
  for (const field of format.fields) {
    setPrefixes([...path, ...field.path], field.format, prefixes);
  }
}

/** An object from the values of its (nested) keys, without the absent ones. */
function nest(cells: [string[], string | undefined][]): string {
  const members: string[] = [];
  let index = 0;
  while (index < cells.length) {
    const [path, value] = cells[index] ?? [[], undefined];
    const key = path[0] ?? "";
    if (path.length === 1) {
      if (value !== undefined) {
        members.push(`${key}:${value}`);
      }
      index += 1;
      continue;
    }
    const inner: [string[], string | undefined][] = [];
    while (index < cells.length && cells[index]?.[0][0] === key) {
      const [innerPath, innerValue] = cells[index] ?? [[], undefined];
      inner.push([innerPath.slice(1), innerValue]);
      index += 1;
    }
    if (inner.some(([, innerValue]) => innerValue !== undefined)) {
      members.push(`${key}:${nest(inner)}`);
    }
  }
  return `{${members.join(",")}}`;
}

function decode(text: string): string {
  return new Decoder(text).document();
}

const list = <T>(count: number, record: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => record(index));

const text = (index: number): string => `row ${String(index)} text`;

// --- Tests ---

describe("json-table: notation", () => {
  it("states keys once and values common to all rows once", async () => {
    const content = JSON.stringify(
      list(40, (id) => ({
        id,
        state: "open",
        title: text(id),
        user: { login: `u-${String(id)}` },
      })),
      null,
      2,
    );
    const lines = (await optimized(content)).split("\n");
    expect(lines.slice(0, 5)).toEqual([
      "JSON with tables: each table row is one object; text without quotes is a string, except numbers, true, false, null.",
      "<table 40 rows>",
      "every row [key order 2]: state=open",
      "id,title,user.login",
      "0,row 0 text,u-0",
    ]);
  });

  it("keeps the rest of a wrapper object as JSON", async () => {
    const content = JSON.stringify({
      total: 40,
      items: list(40, (id) => ({ id, title: text(id) })),
      next: null,
    });
    const result = await optimized(content);
    expect(result).toContain('\n{"total":40,"items":<table 40 rows>\nid,title\n0,row 0');
    expect(result.endsWith('\n39,row 39 text\n</table>,"next":null}')).toBe(true);
  });

  it("distinguishes absent, null, empty, and look-alike values", async () => {
    const values = [
      undefined,
      null,
      "",
      "null",
      true,
      "true",
      7,
      "7",
      "007",
      " x",
      "a,b",
      "{}",
      "None",
      "a|b",
      "</table>",
    ];
    const content = JSON.stringify(
      list(60, (identifier) => ({
        identifier,
        optional: values[identifier % values.length],
      })),
    );
    const result = await optimized(content);
    expect(result).toContain("empty cell = key absent");
    expect(
      result
        .split("\n")
        .slice(3, 3 + values.length)
        .map((line) => line.slice(line.indexOf(",") + 1)),
    ).toEqual([
      "",
      "null",
      '""',
      '"null"',
      "true",
      '"true"',
      "7",
      '"7"',
      '"007"',
      '" x"',
      '"a,b"',
      '"{}"',
      '"None"',
      "a|b",
      '"</table>"',
    ]);
  });

  it("keeps every spelling of numbers and strings", async () => {
    const tokens = [
      "1.10",
      "-0",
      "1e-400",
      "12345678901234567890",
      String.raw`"\ud800\u0041\/"`,
    ];
    const rows = list(
      40,
      (id) =>
        `{ "identifier" : ${String(id)}, "value" : ${tokens[id % tokens.length] ?? ""} }`,
    );
    const result = await optimized(`[ ${rows.join(" ,\n")} ]`);
    for (const token of tokens) {
      expect(result).toContain(`,${token}\n`);
    }
  });

  it("writes nullable objects and lists of objects without their keys", async () => {
    const content = JSON.stringify(
      list(30, (id) => ({
        id,
        owner: id % 2 === 0 ? null : { login: `u${String(id)}`, admin: false },
        labels: list(id % 3, (label) => ({ name: `l[${String(label)}]`, rank: label })),
      })),
    );
    const result = await optimized(content);
    expect(result).toContain("\nid,owner{login,admin},labels[]{name,rank}\n");
    expect(result).toContain('\n5,{u5,false},[{"l[0]",0},{"l[1]",1}]\n');
    expect(result).toContain("\n6,null,[]\n");
  });

  it("shortens URLs to their distinct end", async () => {
    const content = JSON.stringify(
      list(30, (id) => ({
        id,
        url: `https://git.example.test/acme/issues/${String(id)}`,
      })),
    );
    const result = await optimized(content);
    expect(result).toContain(
      "\nurl prefix: url=https://git.example.test/acme/issues\nid,url\n0,/0\n",
    );
  });

  it("names the kinds of mixed records by the key that tells them apart", async () => {
    const content = JSON.stringify(
      list(60, (id) =>
        id % 2 === 0
          ? { type: "click", id, positionX: id * 3, positionY: id * 5, target: text(id) }
          : {
              type: "error",
              id,
              statusCode: 500,
              message: text(id),
              stack: "at a.ts:1:2",
            },
      ),
    );
    const result = await optimized(content);
    expect(result).toContain("\n<table 60 rows, kinds click,error>\n");
    expect(result).toContain("\nerror: id,message\n");
    expect(result).toContain("\nerror,1,row 1 text\n");
  });

  it("keeps a record that does not fit the columns as a full object", async () => {
    const rows = list(40, (id) => JSON.stringify({ identifier: id, title: text(id) }));
    rows[3] = '{"title":"reordered","identifier":3}';
    rows[9] = '{"identifier":9,"title":"a","title":"b"}';
    rows[20] = "null";
    const result = await optimized(`[${rows.join(",")}]`);
    expect(result).toContain(`\n${rows[3]}\n`);
    expect(result).toContain(`\n${rows[9]}\n`);
    expect(result).toContain("\nnull\n");
    expect(result).toContain("<table 40 rows; {...} and null rows are complete items>");
  });

  it("shows an object of similar records with its keys in the first column", async () => {
    const packages = Object.fromEntries(
      list(30, (id) => [
        `node_modules/p${String(id)}`,
        { version: `1.0.${String(id)}`, license: "MIT" },
      ]) as [string, unknown][],
    );
    const result = await optimized(JSON.stringify({ lockfileVersion: 3, packages }));
    expect(result).toContain(
      "\nevery row: license=MIT\n(key),version\nnode_modules/p0,1.0.0\n",
    );
  });

  it("accepts newline-delimited JSON declared as a log", async () => {
    const lines = list(40, (id) => JSON.stringify({ level: "info", id, msg: text(id) }));
    const result = await optimized(`${lines.join("\r\n")}\n`, "log");
    expect(result.startsWith("NDJSON with tables: ")).toBe(true);
  });
});

describe("json-table: content that stays unchanged", () => {
  const rows = list(60, (id) => ({ identifier: id, description: text(id) }));

  it.each([
    ["invalid JSON", `${JSON.stringify(rows)},`],
    ["a scalar", "12"],
    ["an empty list", "[]"],
    ["a list of strings", JSON.stringify(list(200, text))],
    [
      "one configuration object",
      JSON.stringify({ server: { host: "a", port: 1 }, on: true }),
    ],
    ["a short list", JSON.stringify(rows.slice(0, 4))],
    ["a list with other values", JSON.stringify([...rows, 0])],
    [
      "prose with short keys",
      JSON.stringify(list(20, () => ({ t: "lorem ipsum ".repeat(60) }))),
    ],
    ["repeated keys", `[${list(60, () => '{"name":1,"name":2}').join(",")}]`],
    [
      "__proto__ keys",
      `[${list(60, (id) => `{"__proto__":${String(id)},"name":2}`).join(",")}]`,
    ],
    [
      "very deep nesting",
      `${"[".repeat(5000)}${JSON.stringify(rows)}${"]".repeat(5000)}`,
    ],
  ])("%s", async (_, content) => {
    await expectUnchanged(content);
  });

  it("logs that are not JSON on every line", async () => {
    const lines = rows.map((row) => JSON.stringify(row));
    await expectUnchanged([...lines, "done"].join("\n"), "log");
    await expectUnchanged([...lines, "{oops}"].join("\n"), "log");
    await expectUnchanged([...lines, "", ...lines].join("\n"), "log");
    await expectUnchanged([...lines, '{"a":1},{"b":2}'].join("\n"), "log");
  });

  it("reports invalid JSON as such", async () => {
    const { outcome } = await run("[1,");
    expect(outcome).toMatchObject({ status: "unchanged", reason: "invalid-content" });
  });
});

const NASTY_STRINGS = [
  "",
  "null",
  "true",
  "-1.5e3",
  "007",
  "$cols",
  "$rows",
  "a,b",
  "a|b",
  ",",
  "</table>",
  "<table 3 rows>",
  "every row: a=1",
  "url prefix: a=b",
  "(key)",
  "A",
  "A: b",
  "{1,2}",
  "x}",
  "]",
  "a=b",
  " lead",
  "trail ",
  "\u00a0",
  "\u2028",
  "日本語",
  String.raw`\n`,
  String.raw`a\"b`,
  String.raw`\\`,
  String.raw`\ud800`,
  String.raw`\u002c`,
  "https://example.test/a/1",
  "https://example.test/a/b/2",
  "https://example.test/a/",
  "https://example.test/a",
  String.raw`https:\/\/example.test\/a`,
];
const NASTY_KEYS = [
  "id",
  "name",
  "type",
  "a",
  "b",
  "a.b",
  "c d",
  "",
  "every row",
  "url",
  "$cols",
  "(key)",
  "x{a}",
  "x[]",
  "a,b",
  "1",
  "日本",
  String.raw`\u0061`,
  String.raw`q\"`,
];

/** Raw JSON text of lists of records that share a random, sometimes violated, schema. */
function randomRecords(random: () => number): string {
  const below = (limit: number): number => Math.floor(random() * limit);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;
  const gap = (): string => (random() < 0.05 ? pick([" ", "\n", "\t "]) : "");
  type Make = () => string;

  const objectOf = (depth: number): Make => {
    const names = new Set(Array.from({ length: 1 + below(5) }, () => pick(NASTY_KEYS)));
    const fields = [...names].map((name) => ({
      name,
      make: valueOf(depth - 1),
      presence: random() < 0.6 ? 1 : random(),
    }));
    const oddity = random() < 0.2 ? 0.1 : 0;
    return () => {
      const members = fields
        .filter(({ presence }) => random() < presence)
        .map(({ name, make }) => `"${name}"${gap()}:${gap()}${make()}`);
      if (random() < oddity) {
        members.reverse();
      }
      if (random() < oddity) {
        members.push(
          `"${pick(["__proto__", "id", "extra"])}":${randomJsonText(random, 2)}`,
        );
      }
      return `{${members.join(`,${gap()}`)}}`;
    };
  };
  const listOf = (make: Make, limit: number): Make => {
    return () => `[${Array.from({ length: below(limit) }, make).join(",")}]`;
  };
  const valueOf = (depth: number): Make => {
    const kind = random();
    const constant = `"${pick(NASTY_STRINGS)}"`;
    const nested = depth > 0 ? objectOf(depth) : (): string => "{}";
    const makes: Make[] = [
      () => constant,
      () => `"${pick(NASTY_STRINGS)}"`,
      () => `"${pick(NASTY_STRINGS)}${pick(NASTY_STRINGS)}"`,
      () => `"https://example.test/${pick(["a", "b/c", "a"])}/${String(below(50))}"`,
      () => pick(["1.10", "-0", "1e-400", "12345678901234567890", "0", "null", "true"]),
      () => randomJsonText(random, 2),
      nested,
      nested,
      () => (random() < 0.3 ? "null" : nested()),
      listOf(nested, 5),
      listOf(nested, 5),
    ];
    const make = pick(makes);
    const noise = kind < 0.1 ? 0.1 : 0;
    return () => (random() < noise ? pick(["null", '""', "{}", "[]", "3"]) : make());
  };

  const makes = Array.from({ length: random() < 0.7 ? 1 : 2 + below(3) }, () =>
    objectOf(3),
  );
  const nulls = random() < 0.2 ? 0.1 : 0;
  const records = Array.from({ length: 24 + below(30) }, () =>
    random() < nulls ? "null" : pick(makes)(),
  );
  const form = random();
  if (form < 0.2 && nulls === 0) {
    return `{${records.map((record, index) => `"${pick(NASTY_STRINGS)}${String(index)}":${record}`).join(",")}}`;
  }
  const array = `[${gap()}${records.join(",")}]`;
  return form < 0.6 ? array : `{"items":${array},"more":${randomJsonText(random, 3)}}`;
}

describe("json-table: random JSON", () => {
  it("rebuilds the tokens of thousands of generated record lists", async () => {
    const random = seededRandom(20_260_301);
    const seen = new Map<string, number>();
    let changed = 0;
    for (let round = 0; round < 2600; round += 1) {
      const content = randomRecords(random);
      const { outcome } = await run(content);
      if (outcome.status === "unchanged") {
        expect(outcome.reason).toBe("no-optimization-benefit");
        continue;
      }
      changed += 1;
      const actual = decode(outcome.content);
      const wanted = jsonTokens(content).join("");
      if (actual !== wanted) {
        let at = 0;
        while (actual[at] === wanted[at]) {
          at += 1;
        }
        const near = (value: string): string =>
          value.slice(Math.max(0, at - 60), at + 60);
        throw new Error(
          `round ${String(round)}: ${near(actual)}\ninstead of ${near(wanted)}`,
        );
      }
      const marks = [
        "every row:",
        "[key order",
        "url prefix: ",
        ", kinds ",
        "(key)",
        "{...}",
        'means {"a"',
        "key absent",
      ];
      for (const mark of marks) {
        if (outcome.content.includes(mark)) {
          seen.set(mark, (seen.get(mark) ?? 0) + 1);
        }
      }
    }
    expect(changed).toBeGreaterThan(1200);
    // Every notation must have been exercised many times.
    expect(seen.size).toBe(8);
    expect(Math.min(...seen.values())).toBeGreaterThan(50);
  }, 60_000);

  it("never misreads arbitrary JSON", async () => {
    const random = seededRandom(7);
    for (let index = 0; index < 2000; index += 1) {
      const items = Array.from({ length: 20 }, () => randomJsonText(random, 3));
      const content = `[${items.join(",")}]`;
      const { outcome } = await run(content);
      if (outcome.status === "optimized") {
        expect(decode(outcome.content)).toBe(withoutInsignificantWhitespace(content));
      }
    }
  });
});

describe("json-table: scale", () => {
  it("handles 5 MB in linear time", async () => {
    const make = (count: number): string =>
      JSON.stringify(
        list(count, (id) => ({
          id,
          title: text(id),
          url: `https://example.test/items/${String(id)}`,
          owner: { login: `u${String(id % 9)}`, admin: false },
          tags: [{ name: "a", rank: id }],
        })),
      );
    const large = make(38_000);
    expect(large.length).toBeGreaterThan(5_000_000);
    await run(make(4_000));
    const started = performance.now();
    const { outcome } = await run(large);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(outcome.status).toBe("optimized");
  }, 20_000);

  it("survives nesting far beyond the depth limit", async () => {
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    await expectUnchanged(deep);
    const rows = list(
      60,
      (id) => `{"identifier":${String(id)},"nested":${deep.slice(199_950, 200_050)}}`,
    );
    await optimized(`[${rows.join(",")}]`);
  });
});
