import { describe, expect, it } from "vitest";

import {
  buildCorpus,
  describeCorpus,
  readFrozen,
} from "../benchmark/competitive/corpus/index.js";

describe("frozen tuning corpus", () => {
  const items = buildCorpus();

  it("regenerates every item with the recorded hash", () => {
    expect(describeCorpus(items)).toEqual(readFrozen());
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
});
