import { describe, expect, it } from "vitest";

import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { optimize } from "../src/index.js";
import type { StrategyContext, StrategyOutcome } from "../src/strategies/strategy.js";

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

  it("normalizes number formatting without changing the value", () => {
    const output = compacted(apply("[ 1.50, 2.0, 3e2 ]"));
    expect(output).toBe("[1.5,2,300]");
    expect(JSON.parse(output)).toEqual([1.5, 2, 300]);
  });

  it("refuses to rewrite negative zero", () => {
    const outcome = apply("[ -0 ]");
    expect(outcome.status).toBe("unchanged");
    if (outcome.status !== "unchanged") return;
    expect(outcome.reason).toBe("invalid-content");
    expect(outcome.message).toContain("cannot be represented exactly");
  });

  it("refuses to rewrite integers that exceed safe precision", () => {
    const outcome = apply('{ "big": 123456789012345678901234567890 }');
    expect(outcome.status).toBe("unchanged");
    if (outcome.status !== "unchanged") return;
    expect(outcome.reason).toBe("invalid-content");
    expect(outcome.message).toContain("cannot be represented exactly");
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
      version: "1.0.0",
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
