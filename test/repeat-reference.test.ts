import { describe, expect, it } from "vitest";

import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { createGeminiFunctionResponseTransformer } from "../src/providers/gemini-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../src/providers/openai-transform.js";
import { REPEAT_REFERENCE_STRATEGY_NAME } from "../src/proxy/repeat-reference.js";
import {
  containsSkimroomMarker,
  resolveToolResultConfig,
} from "../src/proxy/transformation.js";
import type { ToolResultStrategyName } from "../src/proxy/transformation-types.js";
import type { ContentReference } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

const ONLY_REPEATS: readonly ToolResultStrategyName[] = [REPEAT_REFERENCE_STRATEGY_NAME];
const ALL: readonly ToolResultStrategyName[] = [
  "json-compaction",
  "log-compaction",
  REPEAT_REFERENCE_STRATEGY_NAME,
];

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly text: string;
}

/** How each provider writes one tool call plus its result into the history. */
const PROVIDERS = {
  anthropic: {
    create: createAnthropicToolResultTransformer,
    field: "messages",
    entries: ({ id, name, text }: Step): unknown[] => [
      { role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] },
        ],
      },
    ],
    user: (text: string): unknown => ({
      role: "user",
      content: [{ type: "text", text }],
    }),
  },
  "openai functions": {
    create: createOpenAiFunctionOutputTransformer,
    field: "input",
    entries: ({ id, name, text }: Step): unknown[] => [
      { type: "function_call", call_id: id, name, arguments: "{}" },
      { type: "function_call_output", call_id: id, output: text },
    ],
    user: (text: string): unknown => ({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    }),
  },
  "openai custom tools": {
    create: createOpenAiFunctionOutputTransformer,
    field: "input",
    entries: ({ id, name, text }: Step): unknown[] => [
      { type: "custom_tool_call", call_id: id, name, input: "" },
      {
        type: "custom_tool_call_output",
        call_id: id,
        output: [
          { type: "input_text", text: "Script completed\n" },
          { type: "input_text", text },
        ],
      },
    ],
    user: (text: string): unknown => ({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    }),
  },
  gemini: {
    create: createGeminiFunctionResponseTransformer,
    field: "contents",
    entries: ({ id, name, text }: Step): unknown[] => [
      { role: "model", parts: [{ functionCall: { id, name, args: {} } }] },
      {
        role: "user",
        parts: [{ functionResponse: { id, name, response: { output: text } } }],
      },
    ],
    user: (text: string): unknown => ({ role: "user", parts: [{ text }] }),
  },
};
type ProviderName = keyof typeof PROVIDERS;

interface RunOptions {
  readonly strategies?: readonly ToolResultStrategyName[] | undefined;
  readonly storage?: InMemoryContentStore | undefined;
  readonly signal?: AbortSignal;
  readonly request?: Record<string, unknown>;
}

function history(
  provider: ProviderName,
  entries: readonly unknown[],
  request: Record<string, unknown> = {},
): string {
  return JSON.stringify({ model: "m", ...request, [PROVIDERS[provider].field]: entries });
}

async function run(
  provider: ProviderName,
  entries: readonly unknown[],
  options: RunOptions = {},
) {
  const { strategies = ONLY_REPEATS, storage = new InMemoryContentStore() } = options;
  const body = history(provider, entries, options.request);
  const config = resolveToolResultConfig({ enabled: true, strategies, storage });
  const outcome = await PROVIDERS[provider].create(config).transform(Buffer.from(body), {
    requestId: "req_test",
    requestBytes: body.length,
    signal: options.signal ?? new AbortController().signal,
  });
  return {
    record: outcome.record,
    changed: outcome.kind === "transformed",
    body: outcome.kind === "transformed" ? outcome.body.toString("utf8") : body,
  };
}

const source = Array.from(
  { length: 60 },
  (_, line) => `export const value${String(line)} = ${String(line * 7)};`,
).join("\n");
const json = JSON.stringify(
  Array.from({ length: 60 }, (_, id) => ({ id, name: `row-${String(id)}` })),
  null,
  2,
);
const log = Array.from({ length: 80 }, () => "worker polled depth=0 retries=0").join(
  "\n",
);

function failingStore(): InMemoryContentStore {
  const storage = new InMemoryContentStore();
  storage.put = () => {
    throw new Error("disk full");
  };
  return storage;
}

describe.each(Object.keys(PROVIDERS) as ProviderName[])("repeats: %s", (provider) => {
  const { entries, user } = PROVIDERS[provider];
  const twice = [
    ...entries({ id: "call_1", name: "Read", text: source }),
    ...entries({ id: "call_2", name: "Read", text: source }),
  ];

  it("replaces only the later copy, names the first call, and keeps the original", async () => {
    const storage = new InMemoryContentStore();
    const result = await run(provider, twice, { storage });
    const notice = /"(\[Skimroom Context Notice\](?:[^"\\]|\\.)*)"/.exec(
      result.body,
    )?.[1];
    const text = JSON.parse(`"${notice ?? ""}"`) as string;
    expect(text).toContain("identical to text returned by the earlier tool call");
    expect(text).toContain("`call_1` (`Read`)");
    expect(containsSkimroomMarker(text)).toBe(true);
    const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(text)?.[0];
    expect(storage.get(reference as ContentReference).content).toBe(source);
    // Undoing that one replacement restores the request exactly.
    expect(result.body.replace(JSON.stringify(text), () => JSON.stringify(source))).toBe(
      history(provider, twice),
    );
    expect(result.record.outcomes.filter((o) => o.status === "optimized")).toMatchObject([
      { strategy: "repeat-reference", originalRetained: true },
    ]);
    const saved = Buffer.byteLength(source) - Buffer.byteLength(text);
    expect(result.record.bytesSaved).toBe(saved);
  });

  it("points every repeat at the first occurrence", async () => {
    const more = [...twice, ...entries({ id: "call_3", name: "Read", text: source })];
    const { body } = await run(provider, more);
    expect(body.match(/earlier tool call `call_1`/g)).toHaveLength(2);
    expect(body).not.toContain("earlier tool call `call_2`");
  });

  it("is off unless named", async () => {
    for (const strategies of [undefined, ["log-compaction"] as const]) {
      const config = resolveToolResultConfig({
        enabled: true,
        ...(strategies === undefined ? {} : { strategies }),
      });
      expect(config.strategies).not.toContain(REPEAT_REFERENCE_STRATEGY_NAME);
    }
    const { changed } = await run(provider, twice, {
      strategies: ["json-compaction", "log-compaction"],
    });
    expect(changed).toBe(false);
  });

  it("never touches user text and never treats it as an earlier output", async () => {
    const mixed = [
      user(source),
      ...entries({ id: "call_1", name: "Read", text: source }),
      user(source),
    ];
    expect((await run(provider, mixed)).changed).toBe(false);
  });

  it("keeps the sent prefix byte-identical while the history grows", async () => {
    const steps: Step[] = [
      { id: "c1", name: "Read", text: source },
      { id: "c2", name: "query", text: json },
      { id: "c3", name: "Bash", text: log },
      { id: "c4", name: "Read", text: source },
      { id: "c5", name: "query", text: json },
      { id: "c6", name: "Bash", text: log },
      { id: "c7", name: "Read", text: source },
    ];
    for (const strategies of [ONLY_REPEATS, ALL]) {
      const storage = new InMemoryContentStore();
      let previous: string | undefined;
      for (let count = 1; count <= steps.length; count += 1) {
        const turns = steps.slice(0, count).flatMap(entries);
        const { body } = await run(provider, turns, { strategies, storage });
        // The history is the last field, so only the closing "]}" may differ.
        const sent = body.slice(0, -2);
        if (previous !== undefined) {
          expect(sent.startsWith(previous)).toBe(true);
          expect(sent.length).toBeGreaterThan(previous.length);
        }
        previous = sent;
      }
      expect(previous?.match(/identical to text returned/g)).toHaveLength(4);
    }
  });

  it("still counts an earlier output that another strategy optimized", async () => {
    const storage = new InMemoryContentStore();
    const logs = [
      ...entries({ id: "call_1", name: "Bash", text: log }),
      ...entries({ id: "call_2", name: "Bash", text: log }),
    ];
    const { body, record } = await run(provider, logs, { strategies: ALL, storage });
    expect(record.outcomes.map((o) => o.strategy)).toEqual([
      "log-compaction",
      "repeat-reference",
    ]);
    expect(body).toContain("which may be shortened too");
  });

  it("is idempotent when its own output is sent back", async () => {
    const storage = new InMemoryContentStore();
    const { body } = await run(provider, twice, { storage });
    const parsed = JSON.parse(body) as Record<string, unknown[]>;
    const again = await run(provider, parsed[PROVIDERS[provider].field] ?? [], {
      storage,
    });
    expect(again.changed).toBe(false);
    expect(again.body).toBe(body);
  });

  it("changes nothing when the original cannot be retained", async () => {
    const { changed, record } = await run(provider, twice, { storage: failingStore() });
    expect(changed).toBe(false);
    expect(record.outcomes.at(-1)).toMatchObject({
      status: "skipped",
      strategy: "repeat-reference",
      skipReason: "retention-failed",
    });
  });

  it("falls back to a lossless strategy when retention fails", async () => {
    const rows = [
      ...entries({ id: "call_1", name: "query", text: json }),
      ...entries({ id: "call_2", name: "query", text: json }),
    ];
    const { body, record } = await run(provider, rows, {
      strategies: ALL,
      storage: failingStore(),
    });
    expect(record.outcomes.map((o) => o.strategy)).toEqual([
      "json-compaction",
      "json-compaction",
    ]);
    expect(body).not.toContain("skimroom://");
  });

  it("changes nothing when aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await run(provider, twice, { signal: controller.signal })).changed).toBe(
      false,
    );
  });

  it("leaves repeats of a call that cannot be named", async () => {
    for (const id of [undefined, "line\nbreak", "x".repeat(200)]) {
      const unnamed = [
        ...entries({ ...(id === undefined ? {} : { id }), name: "Read", text: source }),
        ...entries({ id: "call_2", name: "Read", text: source }),
      ];
      expect((await run(provider, unnamed)).changed).toBe(false);
    }
    // An unusual tool name is only left out.
    const odd = [
      ...entries({ id: "call_1", name: "a`b\n", text: source }),
      ...entries({ id: "call_2", name: "Read", text: source }),
    ];
    expect((await run(provider, odd)).body).toMatch(
      /earlier tool call `call_1`(?:, content block \d)? above/,
    );
  });

  it("does not call another block of the same call an earlier call", async () => {
    const same = [
      ...entries({ id: "call_1", name: "Read", text: source }),
      ...entries({ id: "call_1", name: "Read", text: source }),
    ];
    expect((await run(provider, same)).changed).toBe(false);
  });

  it("respects the size thresholds", async () => {
    const small = [
      ...entries({ id: "call_1", name: "Read", text: "a".repeat(900) }),
      ...entries({ id: "call_2", name: "Read", text: "a".repeat(900) }),
    ];
    expect((await run(provider, small)).changed).toBe(false);
  });
});

describe("repeats: failed results and dropped history", () => {
  const { entries } = PROVIDERS.anthropic;
  const failed = {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "call_0", is_error: true, content: source },
    ],
  };
  const first = entries({ id: "call_1", name: "Read", text: source });
  const second = entries({ id: "call_2", name: "Read", text: source });

  it("neither replaces nor points to a failed result", async () => {
    expect((await run("anthropic", [failed, ...first])).changed).toBe(false);
    expect((await run("anthropic", [...first, failed])).changed).toBe(false);
  });

  it("stays off when the provider may drop the earlier output", async () => {
    const management = (type: string) => ({ context_management: { edits: [{ type }] } });
    const anthropic = [...first, ...second];
    expect(
      (
        await run("anthropic", anthropic, {
          request: management("clear_tool_uses_20250919"),
        })
      ).changed,
    ).toBe(false);
    expect(
      (
        await run("anthropic", anthropic, {
          request: management("clear_thinking_20251015"),
        })
      ).changed,
    ).toBe(true);

    const openai = [
      ...PROVIDERS["openai functions"].entries({ id: "a", name: "f", text: source }),
      ...PROVIDERS["openai functions"].entries({ id: "b", name: "f", text: source }),
    ];
    for (const request of [
      { truncation: "auto" },
      { context_management: [{ type: "compaction", compact_threshold: 1000 }] },
    ]) {
      expect((await run("openai functions", openai, { request })).changed).toBe(false);
    }
    expect(
      (await run("openai functions", openai, { request: { truncation: "disabled" } }))
        .changed,
    ).toBe(true);
  });

  it("does not point behind a compaction item", async () => {
    const summary = {
      role: "assistant",
      content: [{ type: "compaction", content: "summary" }],
    };
    expect((await run("anthropic", [...first, summary, ...second])).changed).toBe(false);
    const openai = PROVIDERS["openai functions"];
    expect(
      (
        await run("openai functions", [
          ...openai.entries({ id: "a", name: "f", text: source }),
          { type: "compaction", encrypted_content: "x" },
          ...openai.entries({ id: "b", name: "f", text: source }),
        ])
      ).changed,
    ).toBe(false);
  });
});
