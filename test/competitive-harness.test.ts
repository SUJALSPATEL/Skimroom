import { describe, expect, it } from "vitest";

import { simulateSession } from "../benchmark/competitive/cache-simulator.js";
import { buildCorpus } from "../benchmark/competitive/corpus/index.js";
import { compareOutputs } from "../benchmark/competitive/fidelity.js";
import {
  readBlocks,
  replay,
  replyBetween,
  tokens,
} from "../benchmark/competitive/request-view.js";
import { WORKLOADS, packItem, unpackItem } from "../benchmark/competitive/scoreboard.js";

const profile = {
  input: 2,
  cacheWriteMultiplier: 1.25,
  cacheReadMultiplier: 0.1,
  minimumCacheableTokens: 5,
};

const request = (...texts: string[]): string =>
  JSON.stringify({
    system: "You help with freight questions and answer in one short sentence.",
    messages: texts.map((text) => ({ role: "user", content: text })),
  });

describe("request view", () => {
  it("reads the same tool outputs that the corpus put in, for every provider shape", () => {
    for (const item of buildCorpus()) {
      const results = readBlocks(item.requests.at(-1) ?? "{}")
        .filter((block) => block.kind === "result")
        .map((block) => block.text);
      for (const text of item.texts) {
        expect(
          results.some((result) => result === text || result.includes(text)),
          item.id,
        ).toBe(true);
      }
    }
  });

  it("replays a conversation one tool turn at a time and ends with the exact body", () => {
    for (const item of buildCorpus().filter(({ category }) => category === "shapes")) {
      const body = item.requests[0] ?? "";
      const bodies = replay(body);
      expect(bodies.at(-1)).toBe(body);
      const counts = bodies.map(
        (step) => readBlocks(step).filter((block) => block.kind === "result").length,
      );
      expect(counts, item.id).toEqual([...counts].sort((a, b) => a - b));
      expect(new Set(counts).size, item.id).toBe(counts.length);
    }
  });
});

it("knows the model turn between two requests of a session, for every provider", () => {
  for (const item of buildCorpus().filter(({ category }) => category === "sessions")) {
    item.requests.slice(1).forEach((next, index) => {
      const body = item.requests[index] ?? "";
      const reply = JSON.stringify(replyBetween(body, next));
      expect(reply, item.id).toMatch(/tool_use|custom_tool_call|functionCall/);
      expect(reply, item.id).not.toMatch(/tool_result|_output"|functionResponse/);
    });
  }
});

describe("cache simulator", () => {
  it("writes the first request and reads its prefix in the next one", () => {
    const first = request("one two three four");
    const second = request("one two three four", "five six");
    const session = simulateSession([first, second], profile);
    const size = readBlocks(first).reduce((sum, block) => sum + tokens(block.text), 0);
    expect(session.steps[0]).toMatchObject({
      uncached: 0,
      cacheWrite: size,
      cacheRead: 0,
    });
    expect(session.steps[1]).toMatchObject({
      uncached: 0,
      cacheWrite: tokens("five six"),
      cacheRead: size,
    });
    expect(session.steps[0]?.costUsd).toBeCloseTo((size * 1.25 * 2) / 1e6, 12);
  });

  it("charges a rewritten history again, more strictly with explicit breakpoints", () => {
    const bodies = [request("a a a", "b b b"), request("a a a", "changed", "c c c")];
    const prefix = simulateSession(bodies, profile, "prefix").steps[1];
    const marked = simulateSession(bodies, profile, "breakpoint").steps[1];
    expect(prefix?.cacheRead).toBeGreaterThan(marked?.cacheRead ?? 0);
    expect(marked?.cacheRead).toBeGreaterThan(0);
  });

  it("does not cache prompts below the minimum size", () => {
    const session = simulateSession([request("x"), request("x", "y")], {
      ...profile,
      minimumCacheableTokens: 10_000,
    });
    expect(session.total).toMatchObject({ cacheWrite: 0, cacheRead: 0 });
  });
});

describe("fidelity", () => {
  it("separates complete, referenced, and incomplete outputs", () => {
    const original = "alpha: 1\nbeta: 2\nError: gamma failed";
    expect(
      compareOutputs(original, "alpha: 1 beta: 2 Error: gamma failed").fidelity,
    ).toBe("lossless");
    expect(
      compareOutputs(original, `alpha: 1\nskimroom://v1/${"a".repeat(64)}`),
    ).toMatchObject({
      fidelity: "reversible",
      diagnosticLines: 1,
      diagnosticLinesKept: 0,
    });
    expect(compareOutputs(original, "alpha: 1\nError: gamma failed")).toMatchObject({
      fidelity: "lossy",
      diagnosticLinesKept: 1,
    });
  });
});

it("accepts countable line numbers and pointers to an earlier output", () => {
  const listing = Array.from(
    { length: 30 },
    (_, index) => `${String(index + 1)}\tname${String(index)}`,
  );
  const thinned = listing.map((line, index) =>
    index % 10 === 0 ? line : line.replace(/^\d+/, ""),
  );
  expect(compareOutputs(listing.join("\n"), thinned.join("\n")).fidelity).toBe(
    "lossless",
  );
  const pointer = "[↑30L same as msg 2: 'name0']";
  expect(
    compareOutputs(listing.join("\n"), pointer, undefined, listing.join("\n")),
  ).toMatchObject({
    fidelity: "reversible",
    missingWords: 0,
  });
});

it("reads through the escapes of a table inside a JSON string", () => {
  const original = JSON.stringify([{ name: "north" }, { name: 'caf\u00e9 "tariff"' }]);
  const delivered = JSON.stringify({ items: "[2]{name}\nnorth\ntariff café\n" });
  expect(compareOutputs(original, delivered)).toMatchObject({
    fidelity: "lossless",
    missingWords: 0,
  });
  expect(
    compareOutputs("C:\\work\\north.ts:4: error", "C:\\work\\north.ts 4 error")
      .missingWords,
  ).toBe(0);
});

it("puts every item of version 1 in exactly one main scoreboard row", () => {
  for (const item of buildCorpus()) {
    const rows = WORKLOADS.filter(([, matches]) => matches(item as never));
    expect(rows.length, item.id).toBe(1);
  }
});

it("restores packed results exactly", () => {
  const totals = { outputs: 0, before: 0, after: 0 };
  const item = {
    id: "json/x",
    visibleTokens: { before: 5, after: 4 },
    byFidelity: {
      lossless: { outputs: 1, before: 5, after: 4 },
      reversible: totals,
      lossy: totals,
    },
    noticeTokens: 0,
    otherTokensAdded: 0,
    markerOnlyOutputs: 0,
    missingWords: 0,
    diagnosticLines: 2,
    diagnosticLinesKept: 0,
    latencyMs: 0,
    failures: [],
  } as never;
  expect(unpackItem(packItem(item) as never)).toEqual(item);
});
