import { describe, expect, it } from "vitest";

import { decodeJsonTable, representsJson } from "../src/strategies/json-table-decoder.js";
import { jsonTableStrategy } from "../src/strategies/json-table.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import type { StrategyOutcome } from "../src/strategies/strategy.js";
import { jsonTokens, randomJsonText, seededRandom } from "./helpers/json-text.js";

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

/** The optimized text, after checking that it stands for the input. */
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
  expect(normalized(decodeJsonTable(outcome.content), contentType)).toBe(
    normalized(content, contentType),
  );
  return outcome.content;
}

async function expectUnchanged(content: string, type: "json" | "log" = "json") {
  const { outcome, retained } = await run(content, type);
  expect(outcome.status).toBe("unchanged");
  expect(retained).toEqual([]);
}

/**
 * The tokens of a document with the members of each object sorted by key, except in
 * objects that repeat a key. Built on the oracle tokenizer, not on code from `src`.
 */
function normalized(content: string, contentType: "json" | "log" = "json"): string {
  if (contentType === "log") {
    return content
      .trim()
      .split(/\r?\n/)
      .map((line) => normalized(line))
      .join("\n");
  }
  const tokens = jsonTokens(content);
  let next = 0;
  const value = (): string => {
    const open = tokens[next++] ?? "";
    if (open !== "{" && open !== "[") {
      return open;
    }
    const members: string[] = [];
    const names: string[] = [];
    while (tokens[next] !== "}" && tokens[next] !== "]") {
      let key = "";
      if (open === "{") {
        key = `${tokens[next] ?? ""}:`;
        names.push(JSON.parse(tokens[next] ?? "") as string);
        next += 2;
      }
      members.push(key + value());
      next += tokens[next] === "," ? 1 : 0;
    }
    const isSortable = open === "{" && new Set(names).size === names.length;
    return (
      open + (isSortable ? members.sort() : members).join(",") + (tokens[next++] ?? "")
    );
  };
  return value();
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
      "every row: state=open",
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

  it("keeps the complete value in every cell", async () => {
    const url = (id: number): string =>
      `https://git.example.test/acme/issues/${String(id)}`;
    const result = await optimized(
      JSON.stringify(list(40, (id) => ({ id, link: url(id) }))),
    );
    expect(result).toContain(`\nid,link\n0,${url(0)}\n1,${url(1)}\n`);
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
    rows[3] = '{"title":"swapped","identifier":3}';
    rows[9] = '{"identifier":9,"title":"a","title":"b"}';
    rows[20] = "null";
    const result = await optimized(`[${rows.join(",")}]`);
    expect(result).toContain("\n3,swapped\n");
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

/** Every notation; each seed must exercise all of them. */
const MARKS = ["every ", ", kinds ", "(key)", "{...}", 'means {"a"', "key absent"];

describe("json-table: random JSON", () => {
  it.each(list(12, (index) => 100 + index))(
    "stands for the same tokens as generated record lists (seed %i)",
    async (seed) => {
      const random = seededRandom(seed);
      const seen = new Set<string>();
      let changed = 0;
      for (let count = 0; count < 150; count += 1) {
        const content = randomRecords(random);
        const { outcome } = await run(content);
        if (outcome.status === "unchanged") {
          expect(outcome.reason).toBe("no-optimization-benefit");
          continue;
        }
        changed += 1;
        expect(normalized(decodeJsonTable(outcome.content))).toBe(normalized(content));
        for (const mark of MARKS) {
          if (outcome.content.includes(mark)) {
            seen.add(mark);
          }
        }
      }
      expect(changed).toBeGreaterThan(40);
      expect([...seen].sort()).toEqual([...MARKS].sort());
    },
  );

  it.each([1, 2, 3, 4])("never misreads arbitrary JSON (seed %i)", async (seed) => {
    const random = seededRandom(seed);
    for (let count = 0; count < 200; count += 1) {
      const items = Array.from({ length: 20 }, () => randomJsonText(random, 3));
      const content = `[${items.join(",")}]`;
      const { outcome } = await run(content);
      if (outcome.status === "optimized") {
        expect(normalized(decodeJsonTable(outcome.content))).toBe(normalized(content));
      } else {
        expect(outcome.reason).toBe("no-optimization-benefit");
      }
    }
  });
});

describe("json-table: verification", () => {
  const rows = list(40, (id) => ({
    id,
    ...(id % 3 === 0 ? {} : { note: text(id) }),
    owner: { login: `u${String(id)}`, admin: false },
    labels: [{ name: "a", rank: id }],
  }));
  const complete = '{"id":7,"id":8}';
  const json = `[${rows.map((row) => JSON.stringify(row)).join(",")},${complete}]`;

  it("accepts the members of an object in another order", async () => {
    const content = await optimized(json);
    expect(representsJson(content, json)).toBe(true);
    const reordered = json.replace(
      '{"login":"u4","admin":false}',
      '{"admin":false,"login":"u4"}',
    );
    expect(reordered).not.toBe(json);
    expect(representsJson(content, reordered)).toBe(true);
  });

  it.each([
    ["a digit", "\n14,row 14 text,", "\n15,row 14 text,"],
    ["two swapped rows", /\n(4,.*)\n(5,.*)\n/, "\n$2\n$1\n"],
    ["a dropped empty cell", "\n3,,u3,", "\n3,u3,"],
    ["an empty cell for an empty string", "\n3,,u3,", '\n3,"",u3,'],
    ["a string for a number", "\n14,", '\n"14",'],
    ["a missing row", /\n4,.*\n/, "\n"],
    ["a wrong row count", "<table 41 rows", "<table 40 rows"],
    ["a repeated row", /\n(4,.*)\n/, "\n$1\n$1\n"],
    ["swapped column names", "id,note,", "note,id,"],
    ["a repeated column name", "id,note,", "id,id,"],
    ["another constant", "owner.admin=false", "owner.admin=true"],
    ["a value within braces", "[{a,14}]", "[{a,41}]"],
    ["another complete record", complete, '{"id":8,"id":7}'],
    ["text after the table", /$/, " "],
    ["a missing end", "</table>", ""],
  ])("detects %s", async (_, from, to) => {
    const content = await optimized(json);
    const tampered = content.replace(from, to);
    expect(tampered).not.toBe(content);
    expect(representsJson(tampered, json)).toBe(false);
  });

  it("never confuses two different documents", async () => {
    const content = await optimized(json);
    expect(representsJson(content, json.replace('"id":8}', '"id":8,"x":1}'))).toBe(false);
    expect(representsJson(content, `${json} `)).toBe(false);
    expect(representsJson(json, json)).toBe(false);
  });

  it("rejects nesting that could exhaust the stack", () => {
    const start = "JSON with tables: x.\n<table 1 rows>\n";
    expect(representsJson(`${start}${"a{".repeat(1e5)}`, "[]")).toBe(false);
    expect(representsJson(`${start}a${".a".repeat(1e5)}\n1\n</table>`, "[]")).toBe(false);
    expect(representsJson(`JSON with tables: x.\n${"[".repeat(1e5)}`, "[]")).toBe(false);
  });
});

describe("json-table: scale", () => {
  it("handles 5 MB", async () => {
    const description = "lorem ipsum dolor sit amet ".repeat(16);
    const content = JSON.stringify(
      list(10_000, (id) => ({
        identifier: id,
        description,
        category: `category ${String(id % 9)}`,
        owner: { login: `u${String(id)}`, admin: false },
        tags: [{ name: "a", rank: id }],
      })),
    );
    expect(content.length).toBeGreaterThan(5_000_000);
    const { outcome } = await run(content);
    expect(outcome.status).toBe("optimized");
  });

  it("survives nesting far beyond the depth limit", async () => {
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    await expectUnchanged(deep);
    const nested = `${"[".repeat(50)}${"]".repeat(50)}`;
    const rows = list(60, (id) => `{"identifier":${String(id)},"nested":${nested}}`);
    await optimized(`[${rows.join(",")}]`);
  });
});
