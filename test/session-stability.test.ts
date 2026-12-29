/**
 * Whole sessions through the real proxy and store: text that was already sent must
 * not change, except in the documented cases, and no reference may lead nowhere.
 */
import { readFile, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { blobFiles, playScenario, SCENARIOS } from "../benchmark/offline/cache.js";
import {
  McpSession,
  Route,
  temporaryDirectory,
} from "../benchmark/offline/environment.js";
import { buildFixtures, buildRequest } from "../benchmark/offline/fixtures.js";
import { createRetainingStore } from "../src/proxy/retention.js";
import { TOOL_RESULT_STRATEGY_NAMES } from "../src/proxy/transformation-types.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";

describe("sessions of eight requests", () => {
  it.each(SCENARIOS)("$name", async (scenario) => {
    const result = await playScenario(scenario);
    expect(result.changedTurns).toHaveLength(scenario.allowedChanges);
    expect(result.deadReferences).toBe(0);
  });
});

describe("a damaged original", () => {
  const MINUTE = 60_000;

  /** Minutes until a resend replaces a damaged copy that nobody tried to read. */
  async function replacedAfter(content: string, restart = false): Promise<number> {
    const folder = temporaryDirectory();
    try {
      let time = 0;
      const store = new DurableContentStore({ directory: folder.path });
      let retaining = createRetainingStore(store, () => time);
      await retaining.put(content);
      const file = blobFiles(folder.path)[0] ?? "";
      await writeFile(file, "damaged");
      if (restart) retaining = createRetainingStore(store, () => time);
      for (let minute = 0; minute <= 12; minute += 1) {
        time = minute * MINUTE;
        await retaining.put(content);
        if ((await readFile(file, "utf8")) === content) return minute;
      }
      return Infinity;
    } finally {
      folder.remove();
    }
  }

  it("that nobody reads is replaced within ten minutes of the last full write", async () => {
    const minutes = await Promise.all(
      ["a", "b", "c", "d", "e", "f"].map((name) => replacedAfter(`output ${name}`)),
    );
    expect(Math.min(...minutes)).toBeGreaterThanOrEqual(5);
    expect(Math.max(...minutes)).toBeLessThanOrEqual(10);
  });

  it("is replaced by the first resend after a restart", async () => {
    expect(await replacedAfter("output", true)).toBe(0);
  });

  it("fails one retrieval, and works again after the agent's next request", async () => {
    const folder = temporaryDirectory();
    const store = new DurableContentStore({ directory: folder.path });
    const route = await Route.open(TOOL_RESULT_STRATEGY_NAMES, store);
    const agent = await McpSession.open(folder.path);
    try {
      const fixture = buildFixtures().find(({ id }) => id === "tests-vitest");
      if (fixture === undefined) throw new Error("Unknown fixture");
      const original = fixture.results[0]?.[0]?.text;
      const request = buildRequest(fixture);
      const { received } = await route.send(request);
      const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(received)?.[0] ?? "";
      await writeFile(blobFiles(folder.path)[0] ?? "", "damaged");

      expect(await agent.retrieve(reference)).toEqual({ ok: false, code: "integrity" });
      // The proxy trusts its last look at the store for up to a second.
      await new Promise((done) => setTimeout(done, 1_100));
      expect((await route.send(request)).received).toBe(received);
      expect(await agent.retrieve(reference)).toMatchObject({ ok: true, text: original });
    } finally {
      await agent.close();
      await route.close();
      folder.remove();
    }
  }, 30_000);
});
