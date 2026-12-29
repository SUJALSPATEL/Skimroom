/** Synthetic usage records. They test the arithmetic and say nothing about savings. */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { changedTurns } from "../benchmark/offline/cache.js";
import { CONFIGURATIONS } from "../benchmark/offline/configurations.js";
import { buildFixtures } from "../benchmark/offline/fixtures.js";
import { judge } from "../benchmark/offline/formats.js";
import {
  addUp,
  costOf,
  readPriceList,
  readStream,
  readUsage,
  totalInput,
} from "../benchmark/offline/usage.js";

const MODEL = "claude-sonnet-5-6";
const prices = readPriceList();
const response = (usage: unknown, id = "msg_1"): unknown => ({
  id,
  type: "message",
  model: MODEL,
  usage,
});
const full = {
  input_tokens: 1_000,
  cache_creation_input_tokens: 3_000,
  cache_read_input_tokens: 50_000,
  output_tokens: 400,
  cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 1_000 },
};

describe("reading usage", () => {
  it("separates every kind of token and adds the input up", () => {
    const reading = readUsage(response(full));
    if (!reading.ok) throw new Error(reading.reason);
    expect(reading.usage).toEqual({
      uncachedInput: 1_000,
      cacheWrite5m: 2_000,
      cacheWrite1h: 1_000,
      cacheRead: 50_000,
      output: 400,
    });
    expect(totalInput(reading.usage)).toBe(54_000);
    // 1000*2 + 2000*2.5 + 1000*4 + 50000*0.1 + 400*10, per million
    expect(costOf(reading.usage, MODEL, prices)).toBeCloseTo(0.02, 12);
  });

  it.each([
    ["input_tokens", 2],
    ["output_tokens", 10],
  ])("prices a million %s at $%d", (field, dollars) => {
    const reading = readUsage(
      response({ input_tokens: 0, output_tokens: 0, [field]: 1_000_000 }),
    );
    if (!reading.ok) throw new Error(reading.reason);
    expect(costOf(reading.usage, MODEL, prices)).toBeCloseTo(dollars, 12);
  });

  it("accepts responses without caching", () => {
    for (const cache of [{}, { cache_read_input_tokens: null, cache_creation: null }]) {
      const reading = readUsage(
        response({ input_tokens: 5, output_tokens: 1, ...cache }),
      );
      expect(reading.ok && totalInput(reading.usage)).toBe(5);
    }
  });

  it.each([
    ["not an object", "text"],
    ["error response", { type: "error", error: { type: "overloaded_error" } }],
    ["no message id", { model: MODEL, usage: full }],
    ["no model", { id: "msg_1", usage: full }],
    ["no usage", { id: "msg_1", model: MODEL }],
    ["input_tokens missing or invalid", response({ output_tokens: 1 })],
    ["input_tokens missing or invalid", response({ ...full, input_tokens: "1000" })],
    ["output_tokens missing or invalid", response({ ...full, output_tokens: -1 })],
    ["output_tokens missing or invalid", response({ ...full, output_tokens: 1.5 })],
    [
      "cache_read_input_tokens invalid",
      response({ ...full, cache_read_input_tokens: NaN }),
    ],
    [
      "cache_creation_input_tokens invalid",
      response({ ...full, cache_creation_input_tokens: [] }),
    ],
    [
      "cache writes do not add up",
      response({ ...full, cache_creation: { ephemeral_5m_input_tokens: 1 } }),
    ],
    ["cache lifetime unknown", response({ ...full, cache_creation: undefined })],
  ])("refuses: %s", (reason, value) => {
    expect(readUsage(value)).toEqual({ ok: false, reason });
  });
});

describe("streams", () => {
  const start = {
    type: "message_start",
    message: { id: "msg_1", model: MODEL, usage: { ...full, output_tokens: 1 } },
  };
  const delta = { type: "message_delta", usage: { output_tokens: 400 } };

  it("takes the last, cumulative output count", () => {
    const events = [start, { type: "ping" }, delta, { type: "message_stop" }];
    expect(readStream(events)).toEqual(readUsage(response(full)));
  });

  it("refuses a stream that broke off or failed", () => {
    expect(readStream([start, delta])).toMatchObject({ reason: "stream ended early" });
    expect(readStream([start, { type: "error" }])).toMatchObject({
      reason: "error response",
    });
    expect(readStream([delta])).toMatchObject({ reason: "no message_start" });
  });
});

describe("adding up", () => {
  it("counts a repeated message once", () => {
    const one = readUsage(response(full));
    const two = readUsage(response(full, "msg_2"));
    const ledger = addUp([one, one, two], prices);
    expect(ledger).toMatchObject({ requests: 2, duplicates: 1, complete: true });
    expect(ledger.usage.cacheRead).toBe(100_000);
    expect(ledger.costUsd).toBeCloseTo(0.04, 12);
  });

  it("says that a total is incomplete instead of hiding failures", () => {
    const changed = readUsage(response({ ...full, output_tokens: 1 }));
    const ledger = addUp(
      [readUsage(response(full)), changed, readUsage({ type: "error" })],
      prices,
    );
    expect(ledger).toMatchObject({
      requests: 1,
      complete: false,
      refused: ["one id with different usage", "error response"],
    });
  });

  it("refuses to guess a price", () => {
    const reading = readUsage({ id: "m", model: "toString", usage: full });
    expect(() => addUp([reading], prices)).toThrow("No price for toString");
  });
});

describe("the reader of the format evaluation", () => {
  const none = (): readonly string[] => [];
  const original = "a.ts:1: x = 10\na.ts:2: y = 20";
  const question = {
    ask: "What is y?",
    answer: "20",
    find: (text: string) => /y = (\d+)/.exec(text)?.[1],
  };

  it("notices an altered and a lost answer", () => {
    const ask = (delivered: string, retrieved?: string) =>
      judge(question, delivered, original, none, retrieved);
    expect(ask(original)).toBe("in the text");
    expect(ask("a.ts:1: x = 10\na.ts:2: y = 21")).toBe("wrong");
    // A wrong answer in the text is not excused by a correct original.
    expect(ask("a.ts:2: y = 21", original)).toBe("wrong");
    expect(ask("a.ts:1: x = 10")).toBe("missing");
    expect(ask("a.ts:1: x = 10", original)).toBe("after retrieval");
    expect(ask("a.ts:1: x = 10", "y = 2")).toBe("wrong");
  });

  it("has 20 outputs with 40 questions that their originals answer", () => {
    const fixtures = buildFixtures();
    expect(fixtures).toHaveLength(20);
    const asked = fixtures.flatMap(({ results }) =>
      results
        .flat()
        .flatMap(({ text, questions }) =>
          questions.map(({ answer, find }) => find(text) === answer),
        ),
    );
    expect(asked).toEqual(Array.from({ length: 40 }, () => true));
  });

  it("notices changes to text that was already sent", () => {
    const body = (...messages: string[]): string => JSON.stringify({ messages });
    expect(changedTurns([body("a"), body("a", "b"), body("a", "b", "c")])).toEqual([]);
    expect(changedTurns([body("a"), body("a", "b"), body("a", "B", "c")])).toEqual([3]);
  });
});

it("compares the production strategies", () => {
  expect(CONFIGURATIONS.map(({ name, strategies }) => [name, strategies])).toEqual([
    ["A", []],
    ["B", ["json-compaction", "search-grouping", "line-numbers"]],
    [
      "C",
      [
        "json-compaction",
        "log-compaction",
        "search-grouping",
        "line-numbers",
        "terminal-output",
        "json-table",
        "repeat-reference",
      ],
    ],
  ]);
});

describe("local-only guard", () => {
  const guard = new URL("../benchmark/offline/local-only.mjs", import.meta.url).href;
  const run = (code: string) =>
    spawnSync(process.execPath, ["--import", guard, "--input-type=module", "-e", code], {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
    });

  // The guard ends the process before a name is looked up or a packet is sent.
  it.each([
    ["fetch", 'await fetch("https://provider.invalid/v1/messages")'],
    ["an address", '(await import("node:net")).connect(443, "192.0.2.1")'],
    ["TLS", '(await import("node:tls")).connect({ port: 443, host: "192.0.2.1" })'],
    ["a lookup", 'await (await import("node:dns")).promises.lookup("provider.invalid")'],
  ])("stops %s to another computer", (_name, code) => {
    const { status, stderr } = run(code);
    expect(stderr).toContain("STOPPED");
    expect(status).toBe(97);
  });

  it("allows this computer", () => {
    const code = `
      const { createServer } = await import("node:http");
      const server = createServer((_, res) => res.end("local"));
      await new Promise((done) => server.listen(0, "127.0.0.1", done));
      const answer = await fetch("http://127.0.0.1:" + server.address().port);
      console.log(await answer.text());
      process.exit(0);`;
    expect(run(code)).toMatchObject({ status: 0, stdout: "local\n" });
  });
});
