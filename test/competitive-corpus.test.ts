import { describe, expect, it } from "vitest";

import {
  buildCorpus,
  describeCorpus,
  readFrozen,
} from "../benchmark/competitive/corpus/index.js";
import {
  CORRECTED,
  UNPADDED,
  buildVersion2Additions,
  correctTotals,
  describeVersion2,
  type FrozenVersion2,
} from "../benchmark/competitive/corpus/version-2.js";

describe("frozen tuning corpus", () => {
  const items = buildCorpus();

  it("regenerates every item with the recorded hash", () => {
    const { version2, ...version1 } = readFrozen() as ReturnType<typeof readFrozen> & {
      version2: FrozenVersion2;
    };
    expect(describeCorpus(items)).toEqual(version1);
    expect(describeVersion2(buildVersion2Additions(items))).toEqual(version2);
  });

  it("generates the same bytes twice in one process", () => {
    expect(buildCorpus()).toEqual(items);
  });

  it("has unique ids, valid request bodies, and every category", () => {
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
    for (const item of items) {
      for (const body of item.requests) {
        expect(() => JSON.parse(body) as unknown, item.id).not.toThrow();
      }
    }
    expect([...new Set(items.map((item) => item.category))].sort()).toEqual([
      "coding",
      "json",
      "search",
      "sessions",
      "shapes",
      "terminal",
    ]);
  });

  it("labels repeated tool outputs", () => {
    for (const item of items) {
      const large = item.texts.filter((text) => text.length > 1_000);
      if (new Set(large).size < large.length) {
        expect(item.crossItemRepeats, item.id).toBe(true);
      }
    }
  });

  it("grows each session by appending, so that its history is a stable prefix", () => {
    for (const item of items.filter(({ category }) => category === "sessions")) {
      const histories = item.requests.map((body) => {
        const parsed = JSON.parse(
          body.replaceAll(',"cache_control":{"type":"ephemeral"}', ""),
        ) as Record<string, unknown[] | undefined>;
        return parsed["messages"] ?? parsed["input"] ?? parsed["contents"] ?? [];
      });
      histories.slice(1).forEach((history, index) => {
        const previous = histories[index] ?? [];
        expect(history.slice(0, previous.length), item.id).toEqual(previous);
      });
    }
  });

  it("changes nothing but the totals and the padding in version 2", () => {
    const byId = new Map(items.map((item) => [item.id, item.texts[0] ?? ""]));
    for (const { id, texts } of buildVersion2Additions(items)) {
      const lines = (texts[0] ?? "").split("\n");
      const before = (byId.get(CORRECTED[id] ?? UNPADDED[id] ?? "") ?? "").split("\n");
      const changed = lines.filter((line, index) => line !== before[index]);
      expect(lines.length, id).toBe(before.length);
      if (id in CORRECTED) {
        expect(changed, id).toHaveLength(1);
        expect(changed[0], id).toMatch(/skipped|ignored/);
      } else {
        expect(lines, id).toEqual(
          before.map((line) => line.trimStart().replace(/^(\d+)$/, "$1\t")),
        );
      }
    }
  });

  it("counts skipped tests apart from passed ones", () => {
    expect(
      correctTotals("    ○ skipped a\nTests:       2 failed, 98 passed, 100 total"),
    ).toBe("    ○ skipped a\nTests:       2 failed, 1 skipped, 97 passed, 100 total");
    expect(correctTotals("tests/a.py ..s  [ 1%]\n=== 3 passed in 1.0s ===")).toBe(
      "tests/a.py ..s  [ 1%]\n=== 2 passed, 1 skipped in 1.0s ===",
    );
    expect(
      correctTotals(
        "test a ... ignored\ntest result: ok. 5 passed; 0 failed; 0 ignored;",
      ),
    ).toBe("test a ... ignored\ntest result: ok. 4 passed; 0 failed; 1 ignored;");
  });
});
