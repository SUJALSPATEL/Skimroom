import { describe, expect, it } from "vitest";

import { jsonCompactionStrategy } from "../src/strategies/json-compaction.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { createSkimroom } from "../src/skimroom.js";

function sampleLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    lines.push(
      `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker polled queue depth=0`,
    );
  }
  return lines.join("\n");
}

describe("Skimroom SDK", () => {
  it("optimizes and retrieves the original in one object", async () => {
    const skim = createSkimroom({ storage: new InMemoryContentStore() });
    const content = sampleLog();
    const result = await skim.optimize({ content, contentType: "log" });

    expect(result.originalRetained).toBe(true);
    const reference = result.originalReference ?? "";
    expect(await skim.hasOriginal(reference)).toBe(true);
    expect((await skim.retrieveOriginal(reference)).content).toBe(content);
  });

  it("exposes its store and strategies", () => {
    const store = new InMemoryContentStore();
    const skim = createSkimroom({ storage: store });
    expect(skim.storage).toBe(store);
    expect(skim.strategies.map((s) => s.metadata.name)).toContain("json-compaction");
  });

  it("fails to retrieve when no store is configured", async () => {
    const skim = createSkimroom();
    expect(skim.storage).toBeUndefined();
    await expect(skim.retrieveOriginal("skimroom://v1/x")).rejects.toThrow(
      /no content store/,
    );
    expect(await skim.hasOriginal("skimroom://v1/x")).toBe(false);
  });

  it("accepts a custom strategy list", async () => {
    const skim = createSkimroom({ strategies: [jsonCompactionStrategy] });
    const result = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(result.changed).toBe(true);
    expect(skim.strategies.map((s) => s.metadata.name)).toEqual(["json-compaction"]);
  });

  it("supports retainOriginal through the SDK", async () => {
    const skim = createSkimroom({ storage: new InMemoryContentStore() });
    const result = await skim.optimize(
      { content: '{ "a": 1 }', contentType: "json" },
      { retainOriginal: true },
    );
    expect(result.originalRetained).toBe(true);
    const reference = result.originalReference ?? "";
    expect(await skim.hasOriginal(reference)).toBe(true);
  });

  it("skips reversible strategies with no store and still optimizes JSON", async () => {
    const skim = createSkimroom();
    const result = await skim.optimize({ content: '{ "a": 1 }', contentType: "json" });
    expect(result.changed).toBe(true);
    expect(result.originalRetained).toBe(false);
  });
});
