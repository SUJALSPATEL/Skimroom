import { describe, expect, it } from "vitest";

import {
  parseRequestBody,
  replaceJsonStrings,
  type JsonStringEdit,
} from "../src/proxy/request-body.js";
import { randomJsonText, seededRandom } from "./helpers/json-text.js";

function replace(body: string, ...edits: JsonStringEdit[]): string {
  return replaceJsonStrings(Buffer.from(body, "utf8"), edits).toString("utf8");
}

describe("replaceJsonStrings", () => {
  it("replaces nested strings and keeps every other byte", () => {
    const body = String.raw`
 { "n" : 1.10, "n":-0, "2":"\u00e9", "1":[ 1e-400 , {"t" : "old" , "k":"\\\"" } ],
   "s":"old" }  `;
    expect(
      replace(
        body,
        { path: ["s"], value: 'new "s"' },
        { path: ["1", 1, "t"], value: "line\nbreak" },
      ),
    ).toBe(
      body
        .replace('"s":"old"', String.raw`"s":"new \"s\""`)
        .replace('"t" : "old"', String.raw`"t" : "line\nbreak"`),
    );
  });

  it("replaces the occurrence JSON.parse keeps when a key is repeated", () => {
    expect(replace('{"a":"1","a":"2"}', { path: ["a"], value: "x" })).toBe(
      '{"a":"1","a":"x"}',
    );
    expect(replace('{"a":["1","1"],"a":["2"]}', { path: ["a", 0], value: "x" })).toBe(
      '{"a":["1","1"],"a":["x"]}',
    );
    expect(replace('{"a":1,"a":"2"}', { path: ["a"], value: "x" })).toBe(
      '{"a":1,"a":"x"}',
    );
  });

  it("matches keys by value, not by spelling", () => {
    expect(replace(String.raw`{"\u0061":"1"}`, { path: ["a"], value: "x" })).toBe(
      String.raw`{"\u0061":"x"}`,
    );
  });

  it("is not confused by quotes, backslashes, or brackets inside strings", () => {
    const noise = String.raw`"x":"\\","y":"\\\"]}","z":"{[\"a\":","é":"日本 👋🏽"`;
    expect(
      replace(`{${noise},"a":"1",${noise}}`, { path: ["a"], value: "\ud800é" }),
    ).toBe(String.raw`{${noise},"a":"\ud800é",${noise}}`);
  });

  it("throws when an edit does not address a string", () => {
    for (const path of [["missing"], ["n"], ["s", 0], ["o"]]) {
      expect(() => replace('{"n":1,"s":"1","o":{}}', { path, value: "x" })).toThrow(
        "Could not locate",
      );
    }
  });

  it("skips over deeply nested values without exhausting the stack", () => {
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    expect(replace(`{"d":${deep},"a":"1"}`, { path: ["a"], value: "x" })).toBe(
      `{"d":${deep},"a":"x"}`,
    );
  });

  it("changes only the edited string in generated documents", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const random = seededRandom(seed);
      const [first, second, third] = [1, 2, 3].map(() => randomJsonText(random));
      const document = (left: string, right: string): string =>
        `{"noise":${first ?? ""},"list":[${second ?? ""},{"t":${left}},{"t":${right}}],"end":${third ?? ""}}`;
      const body = document('"left"', '"right"');
      expect(parseRequestBody(Buffer.from(body, "utf8")), `seed ${String(seed)}`).toEqual(
        JSON.parse(body),
      );
      expect(
        replace(
          body,
          { path: ["list", 2, "t"], value: "R\\" },
          { path: ["list", 1, "t"], value: "" },
        ),
        `seed ${String(seed)}`,
      ).toBe(document('""', String.raw`"R\\"`));
    }
  });
});

describe("parseRequestBody", () => {
  it("rejects invalid JSON, a byte order mark, and malformed UTF-8", () => {
    const malformed = Buffer.concat([
      Buffer.from('{"a":"'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    expect(() => parseRequestBody(Buffer.from("{"))).toThrow();
    expect(() => parseRequestBody(Buffer.from("\ufeff{}", "utf8"))).toThrow();
    expect(() => parseRequestBody(malformed)).toThrow();
  });
});
