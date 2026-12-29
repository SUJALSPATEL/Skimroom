import { describe, expect, it } from "vitest";
import { createOptimizer } from "../src/engine/engine.js";
import {
  expandGroupedHits,
  expandGroupedPaths,
  searchGroupingStrategy,
} from "../src/strategies/search-grouping.js";
import type { StrategyOutcome } from "../src/strategies/strategy.js";

function run(content: string): StrategyOutcome {
  const outcome = searchGroupingStrategy.apply(content, {
    contentType: "log",
    canRetain: false,
    retain: () => Promise.reject(new Error("a lossless strategy must not retain")),
  });
  if (outcome instanceof Promise) throw new Error("expected a synchronous outcome");
  return outcome;
}

function optimized(content: string): string {
  const outcome = run(content);
  if (outcome.status !== "optimized") throw new Error(outcome.message);
  return outcome.content;
}

function expectUnchanged(lines: readonly string[]): void {
  expect(run(lines.join("\n"))).toMatchObject({ status: "unchanged" });
}

/** Seeded generator (mulberry32), so a failure can be reproduced. */
function random(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * limit);
  };
}

describe("search-grouping: search hits", () => {
  it("writes each path once and keeps numbers, marks, text and separators", () => {
    const input = [
      "src/a.ts-11-function load() {",
      "src/a.ts:12:  return read(path);",
      "src/a.ts-13-}",
      "--",
      "src/a.ts:40:load();",
      "--",
      "src/lib/b.ts:3:import { load } from './a';",
      "src/lib/b.ts-4-",
      "src/lib/b.ts:5:load();",
      "",
    ].join("\n");
    expect(optimized(input)).toBe(
      [
        "src/a.ts",
        "11-function load() {",
        "12:  return read(path);",
        "13-}",
        "--",
        "40:load();",
        "--",
        "src/lib/b.ts",
        "3:import { load } from './a';",
        "4-",
        "5:load();",
        "",
      ].join("\n"),
    );
    expect(expandGroupedHits(optimized(input))).toBe(input);
  });

  it("leaves a path with a single hit in its original form", () => {
    const input = ["src/a.ts:1:x", "src/b.ts:2:x", "src/b.ts:3:x", "src/b.ts:4:x"];
    expect(optimized(input.join("\n"))).toBe("src/a.ts:1:x\nsrc/b.ts\n2:x\n3:x\n4:x");
  });

  it("keeps Windows drive paths, spaces in absolute paths and colons in the text", () => {
    const file = "C:\\Users\\Dev One\\app\\server.ts";
    const input = [
      `${file}:7:const url = "http://localhost:3000:12:";`,
      `${file}:8:at C:\\x.ts:12:4`,
      `${file}:19:a: b: c`,
    ].join("\r\n");
    expect(optimized(input)).toBe(
      [
        file,
        '7:const url = "http://localhost:3000:12:";',
        "8:at C:\\x.ts:12:4",
        "19:a: b: c",
      ].join("\r\n"),
    );
    expect(expandGroupedHits(optimized(input))).toBe(input);
  });

  it("reads a context line by its own path when its text looks like another hit", () => {
    const input = [
      "src/a.ts:12:start",
      "src/a.ts-13-see other-20-file.ts:99:text",
      "src/a.ts-14-10:12:33 ready",
      "src/a.ts:15:end",
    ].join("\n");
    expect(optimized(input)).toBe(
      "src/a.ts\n12:start\n13-see other-20-file.ts:99:text\n14-10:12:33 ready\n15:end",
    );
  });

  it("does not cut a file name that contains a number between dashes", () => {
    const input = [
      "notes.md:1:a",
      "notes.md-2024-old.md:3:b",
      "db/2024-01-02-add.sql:4:c",
      "db/2024-01-02-add.sql-5-d",
      "db/2024-01-02-add.sql:6:e",
    ].join("\n");
    expect(optimized(input)).toBe(
      "notes.md:1:a\nnotes.md-2024-old.md:3:b\ndb/2024-01-02-add.sql\n4:c\n5-d\n6:e",
    );
  });

  it("repeats the heading when line numbers start over", () => {
    const input = ["a.ts:5:x", "a.ts:9:x", "a.ts:1:y", "a.ts:2:y"].join("\n");
    expect(optimized(`${input}\n`.repeat(3))).toContain("a.ts\n5:x\n9:x\na.ts\n1:y\n2:y");
  });

  it("keeps surrounding lines such as a tool header or a truncation note", () => {
    const hits = [1, 2, 3, 4, 5].map((line) => `src/deep/file.ts:${String(line)}:x`);
    const input = ["Exit code: 0", "Output:", ...hits, "[limit reached: 5 of 80]"];
    expect(optimized(input.join("\n"))).toBe(
      "Exit code: 0\nOutput:\nsrc/deep/file.ts\n1:x\n2:x\n3:x\n4:x\n5:x\n[limit reached: 5 of 80]",
    );
  });
});

describe("search-grouping: path lists", () => {
  it("groups names below their directory", () => {
    const input = "README.md\nsrc/a.ts\nsrc/b.ts\nsrc/x/c.ts\nsrc/d.ts\nsrc/e.ts\n";
    expect(optimized(input)).toBe(
      "README.md\nsrc/\n a.ts\n b.ts\nsrc/x/c.ts\nsrc/\n d.ts\n e.ts\n",
    );
    expect(expandGroupedPaths(optimized(input))).toBe(input);
  });

  it("supports Windows paths and match counts", () => {
    const input =
      "C:\\app\\src\\a.ts:3\r\nC:\\app\\src\\b.ts:14\r\nC:\\app\\src\\Makefile:1";
    expect(optimized(input)).toBe("C:\\app\\src\\\r\n a.ts:3\r\n b.ts:14\r\n Makefile:1");
    expect(expandGroupedPaths(optimized(input))).toBe(input);
  });
});

describe("search-grouping: input that is left alone", () => {
  it.each([
    [
      "timestamped logs",
      ["2026-01-01T10:12:33 up", "2026-01-01T10:12:34 up", "2026-01-01T10:13:01 up"],
    ],
    [
      "logs with dates that contain slashes",
      ["2026/01/01 10:12:33 up", "2026/01/01 10:13:34 up", "2026/01/01 10:14:01 up"],
    ],
    [
      "access logs",
      [12, 13, 14].map(
        (minute) => `10.0.0.1 - - [10/Dec/2026:10:${String(minute)}:33] "GET"`,
      ),
    ],
    ["host and port", Array<string>(4).fill("db.local:5432: connected")],
    [
      "stack frames",
      [
        "    at load (src/a.ts:12:5)",
        "    at run (src/a.ts:20:5)",
        "    at src/a.ts:30:1",
      ],
    ],
    ["numbered source", ["src/a.ts", "1:import x;", "2:", "3:x();"]],
    [
      "prose with slashes",
      ["Use and/or here", "Use and/or there", "Use and/or anywhere"],
    ],
    ["URLs", ["https://x.test/a/b", "https://x.test/a/c", "https://x.test/a/d"]],
    ["status output", [" M src/a.ts", " M src/b.ts", " M src/c.ts"]],
    ["dates", ["01/02/2026", "01/02/2027", "01/02/2028"]],
    ["different files", ["src/a.ts:1:x", "src/b.ts:1:x", "src/c.ts:1:x", "src/d.ts:1:x"]],
    ["empty input", [""]],
  ])("%s", (_name, lines) => {
    expectUnchanged(lines);
  });

  it("a few hits inside a longer log", () => {
    const log = Array.from({ length: 20 }, (_, line) => `step ${String(line)} finished`);
    expectUnchanged([...log, "src/a.ts:1:x", "src/a.ts:2:x", "src/a.ts:3:x"]);
  });

  it("input whose own lines look like grouped entries", () => {
    const hits = ["src/long/name.ts:1:x", "src/long/name.ts:2:x", "src/long/name.ts:3:x"];
    expectUnchanged([...hits, "12:not below that file"]);
    expectUnchanged(["src/a.ts", "9:loose", ...hits]);
    expectUnchanged(["src/a.ts", "src/b.ts", "src/c.ts", " loose"]);
  });
});

describe("search-grouping: exact round trip", () => {
  const PATHS = [
    "src/a.ts",
    "src/a.ts-3-b.ts",
    "a-1-b/c-2-.ts",
    "./x/Makefile",
    "C:\\Program Files (x86)\\app\\m.go",
    "/srv/app/über/π.py",
    "app/(auth)/[id]/page.tsx",
    "12-notes.md",
    "README",
  ];
  const TEXTS = [
    "",
    " ",
    "x:1:y",
    "-4-",
    "a.ts:3:z",
    "--",
    "\tif (a) {",
    "7:7",
    "é\r",
    "src/",
  ];
  const NOISE = [
    "",
    "--",
    "Found 3 files",
    "12:x",
    " y",
    "src/",
    "src/a.ts",
    "\r",
    "--\r",
  ];

  it("restores every generated search result and path list", () => {
    let changed = 0;
    for (let seed = 1; seed <= 4000; seed += 1) {
      const next = random(seed);
      const pick = (from: readonly string[]): string => from[next(from.length)] ?? "";
      const listing = seed % 4 === 0;
      const noisy = seed % 3 === 0;
      const lines: string[] = [];
      for (let block = next(6) + 1; block > 0; block -= 1) {
        const path = pick(PATHS);
        let line = next(12) + 1;
        for (let count = next(7) + 1; count > 0; count -= 1) {
          if (noisy && next(12) === 0) lines.push(pick(NOISE));
          const mark = next(3) === 0 ? "-" : ":";
          const suffix = `${mark}${String(line)}${mark}${pick(TEXTS)}`;
          lines.push(
            listing ? `${path}${pick(["", ".js", "/z.c", ":4"])}` : path + suffix,
          );
          line += next(8) === 0 ? next(9) - 3 : 1;
        }
        if (next(2) === 0 && !listing) lines.push("--");
      }
      const input =
        lines.join(seed % 5 === 0 ? "\r\n" : "\n") + (next(2) === 0 ? "\n" : "");

      const outcome = run(input);
      if (outcome.status === "unchanged") continue;
      changed += 1;
      const expand = outcome.notes[0]?.includes("by file")
        ? expandGroupedHits
        : expandGroupedPaths;
      expect(expand(outcome.content), `seed ${String(seed)}`).toBe(input);
      expect(Buffer.byteLength(outcome.content)).toBeLessThan(Buffer.byteLength(input));
      expect(run(input)).toEqual(outcome);
    }
    expect(changed).toBeGreaterThan(1500);
  });

  it("handles large and hostile input in linear time", () => {
    const hits = Array.from({ length: 50_000 }, (_, n) => `src/a.ts:${String(n + 1)}:x`);
    expect(expandGroupedHits(optimized(hits.join("\n")))).toBe(hits.join("\n"));
    const started = performance.now();
    run(
      `a.ts:1:x\n${"-1".repeat(500_000)}\n${"/a".repeat(500_000)}:x\n${"a".repeat(500_000)}`,
    );
    run(`a.ts:1:x\n${"a-1-b\n".repeat(50_000)}`);
    run("--\n".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("search-grouping: engine integration", () => {
  it("runs without a store and is reported as lossless", async () => {
    const { metadata } = searchGroupingStrategy;
    expect(metadata).toMatchObject({
      name: "search-grouping",
      lossless: true,
      requiresStorage: false,
      supportedContentTypes: ["log"],
    });
    const content = "src/a.ts:1:x\nsrc/a.ts:2:y\nsrc/a.ts:3:z";
    const optimize = createOptimizer([searchGroupingStrategy]);
    const result = await optimize({ content, contentType: "log" });
    expect(result.optimizedContent).toBe("src/a.ts\n1:x\n2:y\n3:z");
    expect(result.originalRetained).toBe(false);
  });
});
