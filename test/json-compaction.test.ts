import { describe, expect, it } from "vitest";

import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { optimize } from "../src/index.js";
import type { StrategyContext, StrategyOutcome } from "../src/strategies/strategy.js";
import {
  randomJsonText,
  seededRandom,
  withoutInsignificantWhitespace,
} from "./helpers/json-text.js";

const strategy = jsonCompactionStrategy;

const context: StrategyContext = {
  contentType: "json",
  canRetain: false,
  retain: () => Promise.reject(new Error("json-compaction never retains")),
};

/** Applies the strategy synchronously; it never returns a promise. */
function apply(content: string): StrategyOutcome {
  const outcome = strategy.apply(content, context);
  if (outcome instanceof Promise) {
    throw new Error("json-compaction returned a promise unexpectedly");
  }
  return outcome;
}

/** Assert that a strategy outcome applied and return the new content. */
function compacted(outcome: StrategyOutcome): string {
  expect(outcome.status).toBe("optimized");
  if (outcome.status !== "optimized") {
    throw new Error("expected an optimized outcome");
  }
  return outcome.content;
}

describe("json-compaction: structure", () => {
  it("compacts a flat object and preserves its value", () => {
    const input = '{\n  "name": "skimroom",\n  "count": 3\n}';
    const outcome = apply(input);
    expect(outcome.status).toBe("optimized");
    if (outcome.status !== "optimized") return;
    expect(outcome.content).toBe('{"name":"skimroom","count":3}');
    expect(JSON.parse(outcome.content)).toEqual(JSON.parse(input));
  });

  it("compacts nested objects and arrays", () => {
    const input = `{
      "outer": {
        "items": [ 1, 2, { "deep": [ true, false, null ] } ]
      }
    }`;
    const outcome = apply(input);
    expect(compacted(outcome)).toBe(
      '{"outer":{"items":[1,2,{"deep":[true,false,null]}]}}',
    );
    expect(JSON.parse(compacted(outcome))).toEqual(JSON.parse(input));
  });

  it("preserves key order", () => {
    expect(compacted(apply('{ "z": 1, "a": 2, "m": 3 }'))).toBe('{"z":1,"a":2,"m":3}');
  });

  it("handles arrays of scalars", () => {
    expect(compacted(apply('[\n 1,\n "two",\n true,\n null\n]'))).toBe(
      '[1,"two",true,null]',
    );
  });

  it("handles empty objects and arrays", () => {
    expect(compacted(apply("{   }"))).toBe("{}");
    expect(compacted(apply("[   ]"))).toBe("[]");
    expect(compacted(apply('{ "a": { }, "b": [ ] }'))).toBe('{"a":{},"b":[]}');
  });

  it("handles a top-level scalar", () => {
    expect(compacted(apply('  "hello"  '))).toBe('"hello"');
    expect(compacted(apply(" 42 "))).toBe("42");
    expect(compacted(apply(" true "))).toBe("true");
    expect(compacted(apply(" null "))).toBe("null");
  });
});

describe("json-compaction: scalars and strings", () => {
  it("preserves string content, including whitespace inside strings", () => {
    const input = '{ "message": "  keep  my   spaces  " }';
    expect(compacted(apply(input))).toBe('{"message":"  keep  my   spaces  "}');
  });

  it("preserves escaped characters and emits valid JSON", () => {
    const input = `{
  "quote": "she said \\"hi\\"",
  "newline": "line1\\nline2",
  "tab": "a\\tb",
  "backslash": "c:\\\\path",
  "control": "\\u0007"
}`;
    const output = compacted(apply(input));
    expect(() => {
      JSON.parse(output);
    }).not.toThrow();
    expect(JSON.parse(output)).toEqual(JSON.parse(input));
  });

  it("preserves unicode, including non-BMP characters", () => {
    const input = '{ "emoji": "👋🏽", "greek": "λόγος", "cjk": "日本語" }';
    const parsed = JSON.parse(compacted(apply(input))) as Record<string, string>;
    expect(parsed["emoji"]).toBe("👋🏽");
    expect(parsed["greek"]).toBe("λόγος");
    expect(parsed["cjk"]).toBe("日本語");
  });

  it("preserves booleans and null", () => {
    expect(compacted(apply("[ true,\n false,\n null ]"))).toBe("[true,false,null]");
  });

  it("returns unchanged for already-compact booleans and null", () => {
    const outcome = apply("[true,false,null]");
    expect(outcome.status).toBe("unchanged");
  });

  it("preserves numeric values", () => {
    const input = "[ 0, 1, -1, 1.5, -2.25, 1e3, 1.5e-7, 123456789 ]";
    expect(JSON.parse(compacted(apply(input)))).toEqual(JSON.parse(input));
  });

  it("does not mistake long strings for unsafe integers", () => {
    expect(compacted(apply('{ "id": "123456789012345678901234567890" }'))).toBe(
      '{"id":"123456789012345678901234567890"}',
    );
  });

  it("refuses values JSON.parse rejects", () => {
    expect(apply('{ "x": NaN }').status).toBe("unchanged");
    expect(apply('{ "x": Infinity }').status).toBe("unchanged");
  });
});

/** Asserts that only insignificant whitespace went, judged by an independent tokenizer. */
function expectOnlyWhitespaceRemoved(input: string): void {
  const expected = withoutInsignificantWhitespace(input);
  const outcome = apply(input);
  if (expected === input) {
    expect(outcome).toMatchObject({
      status: "unchanged",
      reason: "no-optimization-benefit",
    });
    return;
  }
  const output = compacted(outcome);
  expect(output).toBe(expected);
  expect(JSON.parse(output)).toEqual(JSON.parse(input));
  // Idempotent: nothing is left to remove.
  expect(apply(output).status).toBe("unchanged");
}

describe("json-compaction: token preservation", () => {
  it.each([
    ["duplicate keys", '{ "a": 1, "a": 2 }', '{"a":1,"a":2}'],
    ["integer-like key order", '{ "b": 0, "10": 1, "9": 2 }', '{"b":0,"10":1,"9":2}'],
    ["__proto__ keys", '{ "__proto__": { "x": 1 } }', '{"__proto__":{"x":1}}'],
    [
      "long decimals",
      "[ 0.1000000000000000055511151231257827 ]",
      "[0.1000000000000000055511151231257827]",
    ],
    ["trailing zeros", "[ 1.10, 1.50, 2.0 ]", "[1.10,1.50,2.0]"],
    ["underflow and overflow", "[ 1e-400, -1e400 ]", "[1e-400,-1e400]"],
    [
      "integers beyond MAX_SAFE_INTEGER",
      "[ 9007199254740993, -123456789012345678901234567890 ]",
      "[9007199254740993,-123456789012345678901234567890]",
    ],
    ["negative zero", "[ -0, -0.0, -0e0 ]", "[-0,-0.0,-0e0]"],
    ["exponents", "[ 3e2, 3E+2, 3e-2, 1.5E-07 ]", "[3e2,3E+2,3e-2,1.5E-07]"],
    ["escaped quotes", String.raw`[ "\" , \"" , 1 ]`, String.raw`["\" , \"",1]`],
    [
      "runs of backslashes",
      String.raw`[ "\\" , "\\\" ]" , "\\\\" , "\\\\\" " ]`,
      String.raw`["\\","\\\" ]","\\\\","\\\\\" "]`,
    ],
    [
      "escape spellings",
      String.raw`[ "\/", "/", "\u00e9", "\u00E9", "é", "\u0020" ]`,
      String.raw`["\/","/","\u00e9","\u00E9","é","\u0020"]`,
    ],
    [
      "lone surrogate escapes",
      String.raw`[ "\ud800", "\udc00 \ud800" ]`,
      String.raw`["\ud800","\udc00 \ud800"]`,
    ],
    [
      "raw Unicode whitespace inside strings",
      '[ "\u2028 \u2029\u00a0\ufeff" ]',
      '["\u2028 \u2029\u00a0\ufeff"]',
    ],
    ["all four whitespace characters", '\t{\r\n "a" :\t[ ] }\n', '{"a":[]}'],
    ["nested empty containers", "[ { }, [ [ ], { } ] ]", "[{},[[],{}]]"],
    ["a top-level number", " -0 ", "-0"],
    ["a top-level string", String.raw` " \\ " `, String.raw`" \\ "`],
  ])("keeps %s verbatim", (_name, input, expected) => {
    expect(compacted(apply(input))).toBe(expected);
    expectOnlyWhitespaceRemoved(input);
  });

  it("removes only insignificant whitespace from generated documents", () => {
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const input = randomJsonText(seededRandom(seed));
      try {
        expectOnlyWhitespaceRemoved(input);
      } catch (error) {
        throw new Error(`seed ${String(seed)}: ${JSON.stringify(input)}`, {
          cause: error,
        });
      }
    }
  });

  it("handles deep nesting", () => {
    const depth = 200_000;
    expect(compacted(apply(`${"[ ".repeat(depth)}${"] ".repeat(depth)}`))).toBe(
      `${"[".repeat(depth)}${"]".repeat(depth)}`,
    );
  });

  it("handles large input", () => {
    const row = String.raw`{ "id" : 9007199254740993, "p" : 1.10, "s" : " \\\" é " }`;
    const input = `[ ${Array.from({ length: 40_000 }, () => row).join(" ,\n ")} ]`;
    expect(compacted(apply(input))).toBe(withoutInsignificantWhitespace(input));
  });
});

describe("json-compaction: malformed input", () => {
  const malformed = [
    "{",
    '{"a": }',
    "{'single': 'quotes'}",
    "[1, 2,]",
    '{"a": 1} trailing',
    "",
    "plain text",
    '{"unterminated": "string}',
    '\ufeff{ "a": 1 }',
    '{ "a":\u00a01 }',
    "[ 01 ]",
    "[ 1. ]",
  ];

  for (const input of malformed) {
    it(`leaves ${JSON.stringify(input)} unchanged`, () => {
      const outcome = apply(input);
      expect(outcome.status).toBe("unchanged");
      if (outcome.status !== "unchanged") return;
      expect(outcome.reason).toBe("invalid-content");
      expect(outcome.message).toContain("not valid JSON");
    });
  }
});

describe("json-compaction: benefit analysis", () => {
  it("returns unchanged for already compact JSON", () => {
    const outcome = apply('{"a":1,"b":[2,3]}');
    expect(outcome.status).toBe("unchanged");
    if (outcome.status !== "unchanged") return;
    expect(outcome.reason).toBe("no-optimization-benefit");
  });

  it("returns unchanged when compaction would not shrink the content", () => {
    const outcome = apply("42");
    expect(outcome.status).toBe("unchanged");
  });

  it("only counts byte savings that are real", () => {
    const input = '{\n"a": 1\n}';
    const output = compacted(apply(input));
    expect(output).toBe('{"a":1}');
    expect(Buffer.byteLength(output, "utf8")).toBeLessThan(
      Buffer.byteLength(input, "utf8"),
    );
  });
});

describe("json-compaction: large input", () => {
  it("compacts a large nested document", () => {
    const records = Array.from({ length: 2_000 }, (_, index) => ({
      id: index,
      name: `record-${String(index)}`,
      tags: ["alpha", "beta"],
      nested: { active: index % 2 === 0, score: index / 3 },
    }));
    const input = JSON.stringify({ records }, null, 2);
    const output = compacted(apply(input));
    expect(output.length).toBeLessThan(input.length);
    expect(JSON.parse(output)).toEqual({ records });
  });
});

describe("json-compaction: through the engine", () => {
  it("reports applied strategy metadata and accurate byte statistics", async () => {
    const input = '{\n  "a": 1,\n  "b": [1, 2]\n}';
    const result = await optimize({ content: input, contentType: "json" });

    expect(result.changed).toBe(true);
    expect(result.optimizedContent).toBe('{"a":1,"b":[1,2]}');
    expect(result.appliedStrategies).toHaveLength(1);
    expect(result.appliedStrategies[0]).toMatchObject({
      name: "json-compaction",
      version: "1.1.0",
    });
    expect(result.statistics.originalBytes).toBe(Buffer.byteLength(input, "utf8"));
    expect(result.statistics.optimizedBytes).toBe(
      Buffer.byteLength(result.optimizedContent, "utf8"),
    );
    expect(result.statistics.bytesSaved).toBe(
      result.statistics.originalBytes - result.statistics.optimizedBytes,
    );
    expect(result.statistics.byteReductionRatio).toBeGreaterThan(0);
    expect(result.statistics.byteReductionRatio).toBeLessThan(1);
    expect(result.warnings).toEqual([]);
  });

  it("measures multi-byte content in UTF-8 bytes, not characters", async () => {
    const input = '{\n  "greeting": "こんにちは"\n}';
    const result = await optimize({ content: input, contentType: "json" });
    expect(result.statistics.originalBytes).toBe(Buffer.byteLength(input, "utf8"));
    expect(result.statistics.originalBytes).toBeGreaterThan(input.length);
  });

  it("leaves malformed JSON unchanged and reports the skip", async () => {
    const input = '{ "a": 1, }';
    const result = await optimize({ content: input, contentType: "json" });
    expect(result.changed).toBe(false);
    expect(result.optimizedContent).toBe(input);
    expect(result.appliedStrategies).toEqual([]);
    expect(result.skippedStrategies[0]).toMatchObject({
      name: "json-compaction",
      reason: "invalid-content",
    });
    expect(result.statistics.bytesSaved).toBe(0);
    expect(result.statistics.byteReductionRatio).toBe(0);
  });
});
