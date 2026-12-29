import { describe, expect, it } from "vitest";

import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { RepeatTracker } from "../src/proxy/repeat-reference.js";
import {
  findNumberedListing,
  MIN_RUN_LINES,
  RepeatedLineIndex,
} from "../src/proxy/repeated-lines.js";
import { resolveToolResultConfig } from "../src/proxy/transformation.js";
import {
  TOOL_RESULT_STRATEGY_NAMES,
  type ToolResultStrategyName,
} from "../src/proxy/transformation-types.js";
import type { ContentReference } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { expandLineNumbers } from "../src/strategies/line-numbers.js";

const LINE_MARKER =
  /^\[skimroom: (\d+) lines omitted, same as output lines (\d+)-(\d+) of the earlier call `([^`]+)`(?: \(`[^`]+`\))?\]$/;
const CODE_MARKER =
  /^\[skimroom: lines (\d+)-(\d+) omitted, same code as lines (\d+)-(\d+) in the earlier call `([^`]+)`(?: \(`[^`]+`\))?\]$/;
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
      `${index % 3 === 0 ? "  " : ""}export const value${String(from + index)} = compute(${String(index)});`,
  );
}

function numbered(lines: readonly string[], first = 1, width = 6): string {
  return lines
    .map((line, index) => `${String(first + index).padStart(width)}\t${line}`)
    .join("\n");
}

const NUMBER = /^( *\d+)([\t\u2192].*)$/s;

/**
 * Rebuilds an original from what the model sees: this text, and the earlier outputs
 * as they were delivered.
 */
function decode(delivered: string, earlier: ReadonlyMap<string, string>): string {
  if (!delivered.startsWith("[Skimroom Context Notice]\n")) {
    return expandLineNumbers(delivered);
  }
  const seen = delivered.slice(delivered.indexOf("\n\n") + 2).split("\n");
  const sourceOf = (id: string | undefined): string[] =>
    expandLineNumbers(earlier.get(id ?? "") ?? "").split("\n");
  return seen
    .flatMap((line, index) => {
      const lineMarker = LINE_MARKER.exec(line);
      if (lineMarker !== null) {
        const [, count, first, last, id] = lineMarker;
        const source = sourceOf(id);
        const omitted = source.slice(Number(first) - 1, Number(last));
        expect(omitted).toHaveLength(Number(count));
        // The visible neighbours are the neighbours in the earlier output, too.
        expect(source[Number(first) - 2]).toBe(seen[index - 1]);
        expect(source[Number(last)]).toBe(seen[index + 1]);
        return omitted;
      }
      const codeMarker = CODE_MARKER.exec(line);
      if (codeMarker === null) {
        return [line];
      }
      const [first, last, sourceFirst, sourceLast] = codeMarker.slice(1, 5).map(Number);
      const codeAt = new Map(
        sourceOf(codeMarker[5]).flatMap((text) => {
          const match = NUMBER.exec(text);
          return match === null ? [] : [[Number(match[1]), match[2]] as const];
        }),
      );
      const [, before, codeBefore] = NUMBER.exec(seen[index - 1] ?? "") ?? [];
      const [, after, codeAfter] = NUMBER.exec(seen[index + 1] ?? "") ?? [];
      if (first === undefined || last === undefined || sourceFirst === undefined) {
        throw new Error("Unreadable marker");
      }
      expect(Number(before)).toBe(first - 1);
      expect(Number(after)).toBe(last + 1);
      expect((sourceLast ?? 0) - sourceFirst).toBe(last - first);
      expect(codeAt.get(sourceFirst - 1)).toBe(codeBefore);
      expect(codeAt.get((sourceLast ?? 0) + 1)).toBe(codeAfter);
      return Array.from({ length: last - first + 1 }, (_, offset) => {
        const code = codeAt.get(sourceFirst + offset);
        expect(code).toBeDefined();
        return `${String(first + offset).padStart((before ?? "").length)}${code ?? ""}`;
      });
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

  it.each([
    ["repeats alone", ["repeat-reference"]],
    ["line numbers thinned", ["repeat-reference", "line-numbers"]],
  ] as const)(
    "rebuilds the original exactly after random edits: %s",
    async (_name, strategies) => {
      const markers = { lines: 0, code: 0, shifted: 0, thinned: 0 };
      for (let seed = 1; seed <= 200; seed += 1) {
        const next = random(seed);
        const { deliver } = tracker(strategies);
        const earlier = new Map<string, string>();
        const eol = seed % 5 === 0 ? "\r\n" : "\n";
        const width = seed % 3 === 0 ? 1 : 6;
        let current = code(0, 120 + next(100)).map((line) => {
          // Repeated short lines make many places look alike.
          const kind = next(24);
          return kind < 6 ? "}" : kind === 6 ? 'throw new Error("no");' : line;
        });
        for (let step = 0; step < 6; step += 1) {
          const at = next(current.length);
          const edit = next(3);
          current = [
            ...current.slice(0, at),
            ...(edit === 0 ? [] : code(1000 * (step + 1), next(5))),
            ...current.slice(at + (edit === 1 ? 0 : next(6))),
          ];
          const from = next(120);
          const view = current.slice(from, from + 60 + next(150));
          const text =
            (seed % 4 === 0
              ? view.join(eol)
              : numbered(view, from + 1, width).replaceAll("\n", eol)) +
            (next(3) === 0 ? `${eol}${eol}<note>end of file</note>` : "");
          const id = `call_${String(step)}`;
          const delivered = await deliver(id, text);
          if (delivered.includes("byte-for-byte identical")) {
            continue;
          }
          expect(decode(delivered, earlier)).toBe(text);
          if (!delivered.startsWith("[Skimroom Context Notice]")) {
            earlier.set(id, delivered);
            markers.thinned += delivered === text ? 0 : 1;
          }
          for (const line of delivered.split("\n")) {
            const ranges = CODE_MARKER.exec(line);
            markers.lines += LINE_MARKER.test(line) ? 1 : 0;
            markers.code += ranges === null ? 0 : 1;
            markers.shifted += ranges !== null && ranges[1] !== ranges[3] ? 1 : 0;
          }
        }
      }
      expect(markers.lines).toBeGreaterThan(20);
      expect(markers.code).toBeGreaterThan(200);
      expect(markers.shifted).toBeGreaterThan(100);
      expect(markers.thinned > 0).toBe(strategies.length > 1);
    },
  );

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

  it("keeps repeated diagnostics of command output with three lines around", async () => {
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
      const first = output.join("\n");
      await deliver("call_1", first);
      const again = [...output, "done"].join("\n");
      const delivered = await deliver("call_2", again);
      expect(delivered).toContain(
        [...file.slice(36, 40), line, ...file.slice(40, 44)].join("\n"),
      );
      expect(delivered.match(/lines omitted, same as output/g)).toHaveLength(2);
      expect(decode(delivered, new Map([["call_1", first]]))).toBe(again);

      // Parts that are too short after the cut stay whole.
      const short = [...file.slice(18, 40), line, ...file.slice(40, 62), "x"];
      const padded = [...code(600, 30), ...short].join("\n");
      expect(await deliver("call_3", padded)).toBe(padded);
    }
  });

  it("keeps context that reaches into a run from a new diagnostic", async () => {
    const { deliver } = tracker();
    await deliver("call_1", file.join("\n"));
    const text = ["Error: something new", ...file].join("\n");
    const delivered = await deliver("call_2", text);
    expect(delivered).toContain(["Error: something new", ...file.slice(0, 4)].join("\n"));
    expect(delivered).toContain("same as output lines 5-99 of");
  });

  it("names both number ranges when an edit shifted a file listing", async () => {
    // Words like `Error` are part of the file there and do not cut the run.
    const lines = [...file.slice(0, 70), '  throw new Error("no");', ...file.slice(70)];
    const first = numbered(lines);
    const second = numbered([...lines.slice(0, 30), "added();", ...lines.slice(30)]);
    for (const strategies of [
      ["repeat-reference"],
      ["repeat-reference", "line-numbers"],
    ] as const) {
      const { deliver } = tracker(strategies);
      const before = await deliver("call_1", first);
      expect(before === first).toBe(strategies.length === 1);
      const delivered = await deliver("call_2", second);
      expect(delivered.slice(delivered.indexOf("\n\n") + 2).split("\n")).toEqual([
        `     1\t${file[0] ?? ""}`,
        "[skimroom: lines 2-29 omitted, same code as lines 2-29 in the earlier call `call_1` (`Read`)]",
        `    30\t${file[29] ?? ""}`,
        "    31\tadded();",
        `    32\t${file[30] ?? ""}`,
        "[skimroom: lines 33-101 omitted, same code as lines 32-100 in the earlier call `call_1` (`Read`)]",
        `   102\t${file[99] ?? ""}`,
      ]);
      expect(decode(delivered, new Map([["call_1", before]]))).toBe(second);
    }
  });

  it("does not compare listings with different separators or plain text", async () => {
    const { deliver } = tracker();
    await deliver("call_1", numbered(file));
    const arrows = numbered(file).replaceAll("\t", "\u2192");
    expect(await deliver("call_2", arrows)).toBe(arrows);
    const plain = file.map((line) => `\t${line}`).join("\n");
    expect(await deliver("call_3", plain)).toBe(plain);
  });

  it("recognizes only a single, consecutive, regularly padded listing", () => {
    const split = (text: string): string[] => text.split("\n");
    expect(findNumberedListing(split(numbered(file, 95, 1)))).toMatchObject({
      start: 0,
      firstNumber: 95,
    });
    expect(
      findNumberedListing(["intro", ...split(numbered(file, 8)), "", "outro"]),
    ).toMatchObject({ start: 1, firstNumber: 8, code: file.map((line) => `\t${line}`) });
    const lines = split(numbered(file));
    for (const other of [
      [...lines, ...lines],
      [...lines.slice(0, 40), ...lines.slice(41)],
      [...lines.slice(0, 40), "", ...lines.slice(40)],
      [...lines.slice(0, 40), (lines[40] ?? "").trimStart(), ...lines.slice(41)],
      [
        ...lines.slice(0, 40),
        (lines[40] ?? "").replace("\t", "\u2192"),
        ...lines.slice(41),
      ],
      ["id\tname", ...lines],
      split(numbered(file.map((line) => `${line}\tok`))),
      split(numbered(file.map((line) => line.trim()))),
      lines.slice(0, MIN_RUN_LINES - 1),
    ]) {
      expect(findNumberedListing(other)).toBeUndefined();
    }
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
    let all = "";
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
          const view = file.slice(from, from + 90);
          outputs.push(choice === 2 ? view.join("\n") : numbered(view, from + 1));
        }
        const sent = (await send(request(outputs), storage)).slice(0, -2);
        if (previous !== undefined) {
          expect(sent.startsWith(previous)).toBe(true);
        }
        previous = sent;
      }
      all += previous ?? "";
    }
    expect(all).toContain("lines omitted, same as output lines");
    expect(all).toContain("omitted, same code as lines");
    expect(all).toContain("every 10th numbered");
    expect(all).toContain("byte-for-byte identical");
  });

  it("handles 200 outputs of 50 KB in near-linear time", async () => {
    // Half repeat most of an earlier file; repetitive lines crowd the index.
    const outputs = Array.from({ length: 200 }, (_, index) => {
      const base = code(Math.floor(index / 2) * 5_000, 1_350).map((line, at) =>
        at % 7 === 0 ? "}" : line,
      );
      const lines = [...base.slice(index % 2), `end ${String(index)}`];
      return index % 4 < 2 ? numbered(lines) : lines.join("\n");
    });
    const body = request(outputs);
    expect(body.length).toBeGreaterThan(200 * 45_000);
    const storage = new InMemoryContentStore({ maxBytes: 100_000_000 });
    const started = performance.now();
    const sent = await send(body, storage);
    const elapsed = performance.now() - started;
    expect(sent.match(/omitted, same (?:as|code)/g)?.length).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(4_000);
  });
});
