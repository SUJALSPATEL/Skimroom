import { describe, expect, it } from "vitest";

import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { RepeatTracker } from "../src/proxy/repeat-reference.js";
import { MIN_RUN_LINES, RepeatedLineIndex } from "../src/proxy/repeated-lines.js";
import { resolveToolResultConfig } from "../src/proxy/transformation.js";
import {
  TOOL_RESULT_STRATEGY_NAMES,
  type ToolResultStrategyName,
} from "../src/proxy/transformation-types.js";
import type { ContentReference } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

const LINE_MARKER =
  /^\[skimroom: (\d+) lines omitted, same as output lines (\d+)-(\d+) of the earlier call `([^`]+)`(?: \(`[^`]+`\))?\]$/;
const signal = new AbortController().signal;

/** Small deterministic generator, so a failing seed can be repeated. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
}

function code(from: number, count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) =>
      `export const value${String(from + index)} = compute(${String(index)});`,
  );
}

function numbered(lines: readonly string[], first = 1): string {
  return lines
    .map((line, index) => `${String(first + index).padStart(6)}\t${line}`)
    .join("\n");
}

/** Rebuilds an original from what the model sees: this text and earlier outputs. */
function decode(delivered: string, earlier: ReadonlyMap<string, string>): string {
  if (!delivered.startsWith("[Skimroom Context Notice]\n")) {
    return delivered;
  }
  const seen = delivered.slice(delivered.indexOf("\n\n") + 2).split("\n");
  return seen
    .flatMap((line, index) => {
      const marker = LINE_MARKER.exec(line);
      if (marker === null) {
        return [line];
      }
      const [, count, first, last, id] = marker;
      const source = (earlier.get(id ?? "") ?? "").split("\n");
      const omitted = source.slice(Number(first) - 1, Number(last));
      expect(omitted).toHaveLength(Number(count));
      // The visible neighbours are the neighbours in the earlier output, too.
      expect(source[Number(first) - 2]).toBe(seen[index - 1]);
      expect(source[Number(last)]).toBe(seen[index + 1]);
      return omitted;
    })
    .join("\n");
}

function tracker(
  strategies: readonly ToolResultStrategyName[] = ["repeat-reference"],
  storage = new InMemoryContentStore(),
) {
  const repeats = new RepeatTracker(
    resolveToolResultConfig({ enabled: true, strategies, storage }),
    true,
  );
  const deliver = async (id: string, text: string): Promise<string> => {
    const result = await repeats.evaluate(text, { id, name: "Read" }, signal);
    return result?.status === "optimized" ? result.deliveredContent : text;
  };
  return { repeats, deliver, storage };
}

describe("repeated lines", () => {
  const file = code(0, 100);
  const edited = [...file.slice(0, 50), "const inserted = true;", ...file.slice(50)];

  it("replaces the inside of each run and keeps the rest and the run's ends", async () => {
    const { deliver, storage } = tracker();
    const first = file.join("\n");
    const second = edited.join("\n");
    expect(await deliver("call_1", first)).toBe(first);
    const delivered = await deliver("call_2", second);

    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(delivered)?.[0];
    expect(storage.get(reference as ContentReference).content).toBe(second);
    expect(delivered.slice(delivered.indexOf("\n\n") + 2).split("\n")).toEqual([
      file[0],
      "[skimroom: 48 lines omitted, same as output lines 2-49 of the earlier call `call_1` (`Read`)]",
      file[49],
      "const inserted = true;",
      file[50],
      "[skimroom: 48 lines omitted, same as output lines 52-99 of the earlier call `call_1` (`Read`)]",
      file[99],
    ]);
    expect(decode(delivered, new Map([["call_1", first]]))).toBe(second);
  });

  it("needs a run of the minimum length, wherever it starts", () => {
    for (let offset = 0; offset < 15; offset += 1) {
      for (const [length, found] of [
        [MIN_RUN_LINES, 1],
        [MIN_RUN_LINES - 1, 0],
      ] as const) {
        const index = new RepeatedLineIndex<string>();
        index.add(file, "a");
        const text = [...code(500, 7), ...file.slice(offset, offset + length), "end"];
        const runs = index.find(text, () => true);
        expect(runs).toHaveLength(found);
        if (found === 1) {
          expect(runs[0]).toEqual({ start: 7, length, source: "a", sourceStart: offset });
        }
      }
    }
  });

  it("rebuilds the original exactly after random edits and overlaps", async () => {
    let replaced = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const next = random(seed);
      const { deliver } = tracker();
      const earlier = new Map<string, string>();
      const eol = seed % 5 === 0 ? "\r\n" : "\n";
      let current = code(0, 120 + next(100)).map((line) =>
        // Repeated short lines make many places look alike.
        next(4) === 0 ? "}" : line,
      );
      for (let step = 0; step < 6; step += 1) {
        const at = next(current.length);
        const edit = next(3);
        current = [
          ...current.slice(0, at),
          ...(edit === 0 ? [] : code(1000 * (step + 1), next(5))),
          ...current.slice(at + (edit === 1 ? 0 : next(6))),
        ];
        const from = next(40);
        const view = current.slice(from, from + 60 + next(150));
        const text =
          (seed % 2 === 0 ? numbered(view, from + 1) : view.join(eol)) +
          (next(3) === 0 ? eol : "");
        const id = `call_${String(step)}`;
        const delivered = await deliver(id, text);
        replaced += delivered === text ? 0 : 1;
        // Only outputs the model sees in full can be decoded from.
        if (!delivered.includes("byte-for-byte identical")) {
          expect(decode(delivered, earlier)).toBe(text);
        }
        if (delivered === text) {
          earlier.set(id, text);
        }
      }
    }
    expect(replaced).toBeGreaterThan(200);
  });

  it("refers only to output that was delivered unmodified", async () => {
    const { deliver } = tracker();
    const first = file.join("\n");
    await deliver("call_1", first);
    const second = [...edited, ...code(300, 60)].join("\n");
    expect(await deliver("call_2", second)).toContain("of the earlier call `call_1`");
    // The lines new in call_2 were visible, but call_2 as a whole was modified.
    const third = [...code(300, 60), "end"].join("\n");
    expect(await deliver("call_3", third)).toBe(third);
    // Now call_3 is a complete, visible copy of them.
    const fourth = ["start", ...code(300, 60)].join("\n");
    expect(await deliver("call_4", fourth)).toContain("of the earlier call `call_3`");
  });

  it("does not refer to output that a text strategy changed", async () => {
    const { deliver } = tracker(TOOL_RESULT_STRATEGY_NAMES);
    const noisy = [...file, ...Array.from({ length: 60 }, () => "polling queue-depth=0")];
    expect(await deliver("call_1", noisy.join("\n"))).toContain(
      "identical lines omitted",
    );
    const later = [...file, "end"].join("\n");
    expect(await deliver("call_2", later)).toBe(later);
  });

  it("forgets everything on reset and skips blocks of the same call", async () => {
    const { deliver, repeats } = tracker();
    await deliver("call_1", file.join("\n"));
    const second = edited.join("\n");
    expect(await deliver("call_1", second)).toBe(second);
    repeats.reset();
    const third = ["start", ...file].join("\n");
    expect(await deliver("call_3", third)).toBe(third);
  });

  it("keeps repeated diagnostics of command output", async () => {
    for (const line of [
      "Error: connection refused",
      "    at connect (net.js:10:5)",
      "1 test failed",
      "exit status 2",
      "not ok 3 - parses dates",
      "WARN deprecated option",
      '{"status":503}',
    ]) {
      const { deliver } = tracker();
      const output = [...file.slice(0, 40), line, ...file.slice(40)];
      await deliver("call_1", output.join("\n"));
      const again = [...output, "done"].join("\n");
      expect(await deliver("call_2", again)).toBe(again);
    }
  });

  it("does refer to such words inside a numbered file listing", async () => {
    const { deliver } = tracker();
    const listing = [...file.slice(0, 40), 'throw new Error("no");', ...file.slice(40)];
    const first = numbered(listing);
    await deliver("call_1", first);
    const second = numbered([...listing, "added();"]);
    const delivered = await deliver("call_2", second);
    expect(delivered).toContain("99 lines omitted");
    expect(decode(delivered, new Map([["call_1", first]]))).toBe(second);
    // Numbers that do not count up are data, not a listing.
    const table = listing.map((line, index) => `${String(index * 2)}\t${line}`);
    await deliver("call_3", table.join("\n"));
    const more = [...table, "9\tx"].join("\n");
    expect(await deliver("call_4", more)).toBe(more);
  });

  it("leaves JSON and texts with marker-like lines alone", async () => {
    const { deliver } = tracker();
    const rows = (count: number): string =>
      JSON.stringify(
        Array.from({ length: count }, (_, id) => ({ id, name: `row-${String(id)}` })),
        null,
        2,
      );
    await deliver("call_1", rows(60));
    expect(await deliver("call_2", rows(61))).toBe(rows(61));

    await deliver("call_3", file.join("\n"));
    const padding = code(700, 300);
    const odd = [...padding, "[skimroom: 3 lines", ...file, ...padding].join("\n");
    expect(await deliver("call_4", odd)).toBe(odd);
  });

  it("does not replace lines that are shorter than a marker", async () => {
    const { deliver } = tracker();
    const braces = Array.from({ length: 24 }, (_, index) => `}${String(index)}`);
    await deliver("call_1", [...code(0, 40), ...braces].join("\n"));
    const second = [...braces, ...code(200, 40)].join("\n");
    expect(await deliver("call_2", second)).toBe(second);
  });

  it("uses a text strategy instead when that result is smaller", async () => {
    // Full repeat: compact JSON is shorter than any notice.
    const spaced = `{"a":1,${" ".repeat(1200)}"b":2}`;
    const full = tracker(TOOL_RESULT_STRATEGY_NAMES);
    await full.deliver("call_1", spaced);
    expect(await full.deliver("call_2", spaced)).toBe('{"a":1,"b":2}');

    // Partial repeat: most of the text is one collapsible run.
    const partial = tracker(TOOL_RESULT_STRATEGY_NAMES);
    await partial.deliver("call_1", file.join("\n"));
    const polling = Array.from({ length: 400 }, () => "polling queue-depth=0 retries=0");
    const mixed = [...file.slice(0, 25), ...polling].join("\n");
    expect(await partial.deliver("call_2", mixed)).toContain("identical lines omitted");
  });

  it("changes nothing when the original cannot be retained", async () => {
    const storage = new InMemoryContentStore();
    storage.put = () => {
      throw new Error("disk full");
    };
    const { deliver } = tracker(["repeat-reference"], storage);
    await deliver("call_1", file.join("\n"));
    expect(await deliver("call_2", edited.join("\n"))).toBe(edited.join("\n"));
  });
});

function request(outputs: readonly string[]): string {
  return JSON.stringify({
    messages: outputs.flatMap((text, index) => {
      const id = `toolu_${String(index)}`;
      return [
        {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "Read", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] },
          ],
        },
      ];
    }),
  });
}

async function send(body: string, storage: InMemoryContentStore) {
  const config = resolveToolResultConfig({
    enabled: true,
    strategies: TOOL_RESULT_STRATEGY_NAMES,
    storage,
  });
  const outcome = await createAnthropicToolResultTransformer(config).transform(
    Buffer.from(body),
    { requestId: "req_test", requestBytes: body.length, signal },
  );
  return outcome.kind === "transformed" ? outcome.body.toString("utf8") : body;
}

describe("repeated lines in a whole request", () => {
  it("keeps the sent prefix byte-identical while the history grows", async () => {
    for (let seed = 1; seed <= 8; seed += 1) {
      const next = random(seed);
      const storage = new InMemoryContentStore();
      const log = Array.from({ length: 80 }, () => "worker polled depth=0").join("\n");
      let file = code(0, 150);
      const outputs: string[] = [];
      let previous: string | undefined;
      for (let step = 0; step < 14; step += 1) {
        const choice = next(5);
        if (choice === 0) {
          outputs.push(log);
        } else if (choice === 1 && outputs.length > 0) {
          outputs.push(outputs[next(outputs.length)] ?? log);
        } else {
          const at = next(file.length);
          file = [...file.slice(0, at), `edit(${String(step)});`, ...file.slice(at)];
          const from = next(50);
          outputs.push(numbered(file.slice(from, from + 90), from + 1));
        }
        const sent = (await send(request(outputs), storage)).slice(0, -2);
        if (previous !== undefined) {
          expect(sent.startsWith(previous)).toBe(true);
        }
        previous = sent;
      }
      expect(previous).toContain("lines omitted, same as output lines");
    }
  });

  it("handles 200 outputs of 50 KB in near-linear time", async () => {
    // Half repeat most of an earlier file; repetitive lines crowd the index.
    const outputs = Array.from({ length: 200 }, (_, index) => {
      const base = code(Math.floor(index / 2) * 5_000, 1_350).map((line, at) =>
        at % 7 === 0 ? "}" : line,
      );
      return [...base.slice(index % 2), `end ${String(index)}`].join("\n");
    });
    const body = request(outputs);
    expect(body.length).toBeGreaterThan(200 * 45_000);
    const storage = new InMemoryContentStore({ maxBytes: 100_000_000 });
    const started = performance.now();
    const sent = await send(body, storage);
    const elapsed = performance.now() - started;
    expect(sent.match(/lines omitted, same as/g)?.length).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(4_000);
  });
});
