import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createOpenAiFunctionOutputTransformer } from "../src/providers/openai-transform.js";
import { resolveToolResultConfig } from "../src/proxy/transformation.js";
import { OPENAI_RESPONSES_ROUTE } from "../src/providers/openai.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { SKIMROOM_NOTICE_MARKER } from "../src/proxy/transformation.js";
import type { ContentReference } from "../src/storage/content-store.js";

const stores: InMemoryContentStore[] = [];

afterEach(() => {
  stores.splice(0);
});

function prettyJson(records = 40): string {
  return JSON.stringify(
    {
      items: Array.from({ length: records }, (_, index) => ({
        id: index,
        name: `item-${String(index)}`,
        tags: ["alpha", "beta", "gamma"],
      })),
      total: records,
    },
    null,
    2,
  );
}

function repetitiveLog(lines = 120): string {
  return Array.from(
    { length: lines },
    (_, index) =>
      `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
  ).join("\n");
}

function transformer(options: Parameters<typeof resolveToolResultConfig>[0]) {
  return createOpenAiFunctionOutputTransformer(resolveToolResultConfig(options));
}

function request(signal = new AbortController().signal) {
  return {
    requestId: "req_test",
    requestBytes: 1,
    signal,
  };
}

function responsesRequest(input: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model: "gpt-5",
    input,
    ...extra,
  });
}

function functionCallOutput(
  output: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "function_call_output",
    call_id: "call_01",
    ...(output === undefined ? {} : { output }),
    ...extra,
  };
}

function functionCall(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "function_call",
    call_id: "call_01",
    name: "fetch",
    arguments: "{}",
    ...extra,
  };
}

function userMessage(text: string): Record<string, unknown> {
  return { type: "message", role: "user", content: [{ type: "input_text", text }] };
}

function inputTextBlock(
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: "input_text", text, ...extra };
}

function customToolCallOutput(
  output: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "custom_tool_call_output",
    call_id: "call_custom_01",
    ...(output === undefined ? {} : { output }),
    ...extra,
  };
}

describe("OpenAI function-output transformer: eligibility", () => {
  it("transforms JSON string output on a function_call_output item", async () => {
    const original = prettyJson();
    const raw = responsesRequest([
      userMessage("Please summarize the results."),
      functionCall(),
      functionCallOutput(original),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedFunctionOutputs).toBe(1);
    expect(outcome.record.optimizedFunctionOutputs).toBe(1);
    expect(outcome.record.ineligibleFunctionOutputs).toEqual({
      arrayOutput: 0,
      missingOutput: 0,
      nonStringOutput: 0,
      unsupported: 0,
      belowMinInputBytes: 0,
      alreadyOptimized: 0,
    });
    expect(outcome.record.bytesSaved).toBeGreaterThan(0);
    expect(outcome.record.requestBytesAfter).toBe(outcome.body.length);
    expect(outcome.record.outcomes).toEqual([
      expect.objectContaining({
        itemIndex: 2,
        status: "optimized",
        strategy: "json-compaction",
        originalRetained: false,
        retrievalReferenceAvailable: false,
      }),
    ]);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: { type: string; call_id: string; output?: string }[];
    };
    const delivered = parsed.input[2];
    expect(delivered?.type).toBe("function_call_output");
    expect(delivered?.call_id).toBe("call_01");
    expect(JSON.parse(delivered?.output ?? "")).toEqual(JSON.parse(original));
    // Lossless JSON compaction carries no notice and no reference.
    expect(delivered?.output).not.toContain(SKIMROOM_NOTICE_MARKER);
    expect(delivered?.output).not.toContain("skimroom://");
  });

  it("leaves a string `input` (not an array) completely unchanged", async () => {
    const raw = responsesRequest("Reply with a short greeting.");
    const original = Buffer.from(raw, "utf8");
    const outcome = await transformer({ enabled: true }).transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionOutputs).toBe(0);
  });

  it("never confuses a function_call item (model-issued) with its output", async () => {
    const raw = responsesRequest([functionCall({ arguments: prettyJson() })]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionOutputs).toBe(0);
  });

  it("leaves array-valued, missing, and non-string output untouched", async () => {
    const raw = responsesRequest([
      functionCallOutput([{ type: "output_text", text: prettyJson() }], {
        call_id: "a",
      }),
      functionCallOutput(
        [{ type: "input_image", image_url: "data:image/png;base64,AA==" }],
        {
          call_id: "b",
        },
      ),
      functionCallOutput(undefined, { call_id: "c" }),
      functionCallOutput(42, { call_id: "d" }),
      functionCallOutput(true, { call_id: "e" }),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.examinedFunctionOutputs).toBe(5);
      expect(outcome.record.ineligibleFunctionOutputs.arrayOutput).toBe(2);
      expect(outcome.record.ineligibleFunctionOutputs.missingOutput).toBe(1);
      expect(outcome.record.ineligibleFunctionOutputs.nonStringOutput).toBe(2);
      expect(outcome.record.eligibleFunctionOutputs).toBe(0);
    }
  });

  it("leaves message items, reasoning items, and unknown item types untouched", async () => {
    const raw = responsesRequest([
      userMessage("hello"),
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "..." }] },
      { type: "file_search_call", id: "fs_1", queries: ["x"] },
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionOutputs).toBe(0);
  });

  it("counts short content as below the minimum input size", async () => {
    const raw = responsesRequest([
      functionCallOutput('{\n "a": 1\n}', { call_id: "a" }),
      functionCallOutput(repetitiveLog(3), { call_id: "b" }),
    ]);
    const outcome = await transformer({
      enabled: true,
      minInputBytes: 1024,
    }).transform(Buffer.from(raw, "utf8"), request());
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.ineligibleFunctionOutputs.belowMinInputBytes).toBe(2);
      expect(outcome.record.eligibleFunctionOutputs).toBe(0);
    }
  });

  it("handles multiple function_call_output items interleaved with other item types", async () => {
    const raw = responsesRequest([
      userMessage("run the task"),
      functionCall({ call_id: "a" }),
      functionCallOutput(prettyJson(20), { call_id: "a" }),
      functionCall({ call_id: "b" }),
      functionCallOutput([{ type: "output_text", text: prettyJson(5) }], {
        call_id: "b",
      }),
      functionCall({ call_id: "c" }),
      functionCallOutput(repetitiveLog(80), { call_id: "c" }),
    ]);
    const store = new InMemoryContentStore();
    stores.push(store);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedFunctionOutputs).toBe(3);
    expect(outcome.record.eligibleFunctionOutputs).toBe(2);
    expect(outcome.record.optimizedFunctionOutputs).toBe(2);
    expect(outcome.record.ineligibleFunctionOutputs.arrayOutput).toBe(1);
    expect(
      outcome.record.outcomes.map((entry) => [
        entry.itemIndex,
        entry.strategy,
        entry.status,
      ]),
    ).toEqual([
      [2, "json-compaction", "optimized"],
      [6, "log-compaction", "optimized"],
    ]);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: Record<string, unknown>[];
    };
    expect(parsed.input.map((item) => item["call_id"] ?? item["type"])).toEqual([
      "message",
      "a",
      "a",
      "b",
      "b",
      "c",
      "c",
    ]);
    expect(parsed.input[4]).toEqual(
      (JSON.parse(raw) as { input: Record<string, unknown>[] }).input[4],
    );
    expect(String(parsed.input[6]?.["output"])).toContain(SKIMROOM_NOTICE_MARKER);
  });

  it("skips log compaction when storage is unavailable and preserves the original", async () => {
    const raw = responsesRequest([functionCallOutput(repetitiveLog(120))]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.eligibleFunctionOutputs).toBe(1);
      expect(outcome.record.optimizedFunctionOutputs).toBe(0);
      expect(outcome.record.outcomes[0]).toMatchObject({
        status: "skipped",
        strategy: "log-compaction",
        skipReason: "storage-unavailable",
      });
    }
  });

  it("still compacts JSON when log-compaction is unavailable without storage", async () => {
    const raw = responsesRequest([
      functionCallOutput(prettyJson(), { call_id: "a" }),
      functionCallOutput(repetitiveLog(120), { call_id: "b" }),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.optimizedFunctionOutputs).toBe(1);
    expect(
      outcome.record.outcomes.map((entry) => [entry.itemIndex, entry.status]),
    ).toEqual([
      [0, "optimized"],
      [1, "skipped"],
    ]);
  });

  it("respects the configured strategy allow-list", async () => {
    const raw = responsesRequest([
      functionCallOutput(prettyJson(), { call_id: "a" }),
      functionCallOutput(repetitiveLog(120), { call_id: "b" }),
    ]);
    const outcome = await transformer({
      enabled: true,
      strategies: ["log-compaction"],
    }).transform(Buffer.from(raw, "utf8"), request());
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.outcomes).toEqual([
        expect.objectContaining({
          itemIndex: 0,
          status: "skipped",
          skipReason: "strategy-disabled",
        }),
        expect.objectContaining({
          itemIndex: 1,
          status: "skipped",
          skipReason: "storage-unavailable",
        }),
      ]);
    }
  });
});

describe("OpenAI function-output transformer: integrity and idempotency", () => {
  it("returns the exact original Buffer when nothing is eligible", async () => {
    const raw = responsesRequest([userMessage("hello")]);
    const original = Buffer.from(raw, "utf8");
    const outcome = await transformer({ enabled: true }).transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionOutputs).toBe(0);
    if (outcome.kind === "unchanged") {
      expect(outcome.record.eligibleFunctionOutputs).toBe(0);
    }
  });

  it("preserves malformed JSON, non-object JSON, and a string input", async () => {
    const t = transformer({ enabled: true });
    for (const raw of [
      "{ not json",
      JSON.stringify([1, 2, 3]),
      JSON.stringify({ model: "gpt-5" }),
      JSON.stringify({ model: "gpt-5", input: "a plain string prompt" }),
    ]) {
      const outcome = await t.transform(Buffer.from(raw, "utf8"), request());
      expect(outcome.kind).toBe("unchanged");
      expect(outcome.record.examinedFunctionOutputs).toBe(0);
    }
  });

  it("preserves requests whose numbers cannot be re-serialized exactly", async () => {
    const t = transformer({ enabled: true });
    const output = prettyJson();
    // An unrelated top-level field carries an integer beyond MAX_SAFE_INTEGER,
    // and another carries -0. Rewriting the request through JSON.stringify
    // would silently change those values, so the request stays byte-identical.
    const raw =
      '{"model":"gpt-5","trace_seed":12345678901234567890,"temperature":-0,' +
      `"input":[{"type":"function_call_output","call_id":"call_01","output":${JSON.stringify(output)}}]}`;
    const original = Buffer.from(raw, "utf8");
    const outcome = await t.transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionOutputs).toBe(0);
    expect(outcome.record.optimizedFunctionOutputs).toBe(0);
    // The same request with safe numbers is still transformed.
    const safe = JSON.stringify({
      model: "gpt-5",
      trace_seed: 1234567890,
      temperature: -0.5,
      input: [functionCallOutput(output)],
    });
    const transformed = await t.transform(Buffer.from(safe, "utf8"), request());
    expect(transformed.kind).toBe("transformed");
  });

  it("preserves call_id, id, status, previous_response_id, tools, and unknown fields", async () => {
    const original = prettyJson();
    const raw = JSON.stringify(
      {
        model: "gpt-5",
        previous_response_id: "resp_abc123",
        conversation: "conv_xyz",
        instructions: "Be concise.",
        tools: [{ type: "function", name: "fetch", parameters: { type: "object" } }],
        metadata: { user_id: "user_123" },
        unknown_top_level: { keep: true },
        input: [
          {
            type: "function_call_output",
            id: "fc_output_1",
            call_id: "call_abc",
            output: original,
            status: "completed",
            unknown_provider_field: { nested: [1, 2, 3] },
          },
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "ok" }],
          },
        ],
      },
      null,
      2,
    );
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    const parsed = JSON.parse(outcome.body.toString("utf8")) as Record<string, unknown>;
    const originalParsed = JSON.parse(raw) as Record<string, unknown>;
    for (const key of [
      "model",
      "previous_response_id",
      "conversation",
      "instructions",
      "tools",
      "metadata",
      "unknown_top_level",
    ]) {
      expect(parsed[key]).toEqual(originalParsed[key]);
    }
    const input = parsed["input"] as Record<string, unknown>[];
    const originalInput = originalParsed["input"] as Record<string, unknown>[];
    expect(input[1]).toEqual(originalInput[1]);
    expect(input[0]?.["id"]).toBe("fc_output_1");
    expect(input[0]?.["call_id"]).toBe("call_abc");
    expect(input[0]?.["status"]).toBe("completed");
    expect(input[0]?.["unknown_provider_field"]).toEqual({ nested: [1, 2, 3] });
  });

  it("preserves item ordering when eligible and ineligible items are interleaved", async () => {
    const raw = responsesRequest([
      functionCallOutput(prettyJson(20), { call_id: "a" }),
      userMessage("interleaved user text"),
      functionCallOutput([{ type: "output_text", text: prettyJson(20) }], {
        call_id: "b",
      }),
      functionCallOutput(prettyJson(20), { call_id: "c" }),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    const items = (
      JSON.parse(outcome.body.toString("utf8")) as { input: Record<string, unknown>[] }
    ).input;
    expect(items.map((item) => item["call_id"] ?? item["type"])).toEqual([
      "a",
      "message",
      "b",
      "c",
    ]);
  });

  it("is idempotent: already optimized content is not transformed again", async () => {
    const store = new InMemoryContentStore();
    stores.push(store);
    const t = transformer({ enabled: true, storage: store });
    const log = repetitiveLog(120);
    const raw = responsesRequest([functionCallOutput(log)]);
    const first = await t.transform(Buffer.from(raw, "utf8"), request());
    expect(first.kind).toBe("transformed");
    if (first.kind !== "transformed") return;

    // The same transformed body sent again (as conversation history) yields
    // exactly the same bytes and no further optimization.
    const second = await t.transform(first.body, request());
    expect(second.kind).toBe("unchanged");
    expect(second.record.optimizedFunctionOutputs).toBe(0);
    expect(second.record.ineligibleFunctionOutputs.alreadyOptimized).toBe(1);
    if (second.kind === "unchanged") {
      expect(second.record.eligibleFunctionOutputs).toBe(0);
    }

    // JSON output has no marker by design (lossless, no notice), so verify the
    // idempotency marker path directly for a notice-bearing payload.
    const noticedContent = `${SKIMROOM_NOTICE_MARKER}\nThis tool output was optimized.\n\n${prettyJson()}`;
    const noticedRaw = responsesRequest([functionCallOutput(noticedContent)]);
    const third = await t.transform(Buffer.from(noticedRaw, "utf8"), request());
    expect(third.kind).toBe("unchanged");
    expect(third.record.ineligibleFunctionOutputs.alreadyOptimized).toBe(1);
  });

  it("produces deterministic output and stable references for identical originals", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-openai-det-"));
    try {
      const storeA = new DurableContentStore({ directory });
      await storeA.initialize();
      const tA = transformer({ enabled: true, storage: storeA });
      const log = repetitiveLog(120);
      const raw = responsesRequest([functionCallOutput(log)]);
      const first = await tA.transform(Buffer.from(raw, "utf8"), request());
      const second = await tA.transform(Buffer.from(raw, "utf8"), request());
      expect(first.kind).toBe("transformed");
      expect(second.kind).toBe("transformed");
      if (first.kind !== "transformed" || second.kind !== "transformed") return;
      expect(second.body.equals(first.body)).toBe(true);
      const parsed = JSON.parse(first.body.toString("utf8")) as {
        input: { output: string }[];
      };
      const outputA = parsed.input[0]?.output ?? "";
      const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(outputA)?.[0];
      expect(reference).toBeDefined();
      if (reference === undefined) return;
      const storeB = new DurableContentStore({ directory });
      await storeB.initialize();
      const retrieved = await storeB.get(reference as never);
      expect(retrieved.content).toBe(log);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports only the responses route and fails open on aborted work", async () => {
    const t = transformer({ enabled: true });
    expect(t.id).toBe("openai-function-outputs");
    expect(t.supportsRoute(OPENAI_RESPONSES_ROUTE.id)).toBe(true);
    expect(t.supportsRoute("other")).toBe(false);

    const controller = new AbortController();
    controller.abort();
    const raw = responsesRequest([functionCallOutput(prettyJson())]);
    const outcome = await t.transform(
      Buffer.from(raw, "utf8"),
      request(controller.signal),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.optimizedFunctionOutputs).toBe(0);
  });

  it("emptyRecord reports the function-outputs kind with zero counts", () => {
    const t = transformer({ enabled: true });
    const record = t.emptyRecord(12.5);
    expect(record).toEqual({
      kind: "function-outputs",
      examinedFunctionOutputs: 0,
      ineligibleFunctionOutputs: {
        arrayOutput: 0,
        missingOutput: 0,
        nonStringOutput: 0,
        unsupported: 0,
        belowMinInputBytes: 0,
        alreadyOptimized: 0,
      },
      eligibleFunctionOutputs: 0,
      optimizedFunctionOutputs: 0,
      outcomes: [],
      outcomesTruncated: false,
      durationMs: 12.5,
    });
  });
});

describe("OpenAI custom-tool-call-output transformer: eligibility", () => {
  it("transforms an eligible input_text block in a custom_tool_call_output item", async () => {
    const original = repetitiveLog(80);
    const store = new InMemoryContentStore();
    stores.push(store);
    const raw = responsesRequest([
      userMessage("run the tool"),
      customToolCallOutput([inputTextBlock(original)]),
    ]);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedFunctionOutputs).toBe(0);
    expect(outcome.record.examinedCustomToolOutputs).toBe(1);
    expect(outcome.record.eligibleCustomToolOutputs).toBe(1);
    expect(outcome.record.optimizedCustomToolOutputs).toBe(1);
    expect(outcome.record.outcomes).toEqual([
      expect.objectContaining({
        itemIndex: 1,
        blockIndex: 0,
        status: "optimized",
        strategy: "log-compaction",
      }),
    ]);
    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: {
        type: string;
        call_id: string;
        output?: { type: string; text: string }[];
      }[];
    };
    const delivered = parsed.input[1];
    expect(delivered?.type).toBe("custom_tool_call_output");
    expect(delivered?.call_id).toBe("call_custom_01");
    expect(delivered?.output).toHaveLength(1);
    expect(delivered?.output?.[0]?.type).toBe("input_text");
    expect(delivered?.output?.[0]?.text).toContain(SKIMROOM_NOTICE_MARKER);
  });

  it("processes multiple input_text blocks independently without flattening or reordering", async () => {
    const small = "ok";
    const bigJson = prettyJson(20);
    const bigLog = repetitiveLog(80);
    const store = new InMemoryContentStore();
    stores.push(store);
    const raw = responsesRequest([
      customToolCallOutput([
        inputTextBlock(small),
        inputTextBlock(bigJson),
        inputTextBlock(bigLog),
      ]),
    ]);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.optimizedCustomToolOutputs).toBe(2);
    expect(
      outcome.record.outcomes.map((o) => [
        "blockIndex" in o ? o.blockIndex : undefined,
        o.status,
        o.strategy,
      ]),
    ).toEqual([
      [1, "optimized", "json-compaction"],
      [2, "optimized", "log-compaction"],
    ]);
    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: { output: { type: string; text: string }[] }[];
    };
    const blocks = parsed.input[0]?.output ?? [];
    expect(blocks).toHaveLength(3);
    expect(blocks[0]?.text).toBe(small);
    expect(JSON.parse(blocks[1]?.text ?? "")).toEqual(JSON.parse(bigJson));
    expect(blocks[2]?.text).toContain(SKIMROOM_NOTICE_MARKER);
  });

  it("handles multiple custom_tool_call_output items independently", async () => {
    const store = new InMemoryContentStore();
    stores.push(store);
    const raw = responsesRequest([
      customToolCallOutput([inputTextBlock(repetitiveLog(80))], { call_id: "a" }),
      customToolCallOutput([inputTextBlock(prettyJson(20))], { call_id: "b" }),
    ]);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedCustomToolOutputs).toBe(2);
    expect(outcome.record.optimizedCustomToolOutputs).toBe(2);
  });

  it("counts below-threshold and empty text as ineligible without modifying them", async () => {
    const raw = responsesRequest([
      customToolCallOutput([inputTextBlock("short"), inputTextBlock("")]),
    ]);
    const outcome = await transformer({ enabled: true, minInputBytes: 1024 }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind !== "unchanged") return;
    expect(outcome.record.examinedCustomToolOutputs).toBe(1);
    expect(outcome.record.ineligibleCustomToolOutputs?.belowMinInputBytes).toBe(2);
    expect(outcome.record.eligibleCustomToolOutputs).toBe(0);
  });

  it("leaves missing or non-array output untouched", async () => {
    const raw = responsesRequest([
      customToolCallOutput(undefined, { call_id: "a" }),
      customToolCallOutput("not an array", { call_id: "b" }),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind !== "unchanged") return;
    expect(outcome.record.examinedCustomToolOutputs).toBe(2);
    expect(outcome.record.ineligibleCustomToolOutputs?.missingOutput).toBe(1);
    expect(outcome.record.ineligibleCustomToolOutputs?.nonArrayOutput).toBe(1);
  });

  it("conservatively skips the entire item when any block is malformed or unsupported", async () => {
    const bigLog = repetitiveLog(80);
    const raw = responsesRequest([
      // A multimodal/image-like block mixed with an otherwise-eligible
      // text block: the whole item is left unchanged.
      customToolCallOutput([
        inputTextBlock(bigLog),
        { type: "input_image", image_url: "data:image/png;base64,AA==" },
      ]),
      // A block claiming to be input_text but with non-string text.
      customToolCallOutput([{ type: "input_text", text: 42 }], { call_id: "b" }),
      // An unknown block type entirely.
      customToolCallOutput([{ type: "future_block_kind" }], { call_id: "c" }),
    ]);
    const original = Buffer.from(raw, "utf8");
    const outcome = await transformer({ enabled: true }).transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind !== "unchanged") return;
    expect(outcome.record.examinedCustomToolOutputs).toBe(3);
    expect(outcome.record.ineligibleCustomToolOutputs?.malformedBlocks).toBe(3);
    expect(outcome.record.eligibleCustomToolOutputs).toBe(0);
  });

  it("never confuses custom_tool_call_output with function_call_output or function_call", async () => {
    const raw = responsesRequest([
      functionCall({ call_id: "a" }),
      functionCallOutput(prettyJson(20), { call_id: "a" }),
      customToolCallOutput([inputTextBlock(repetitiveLog(80))], { call_id: "b" }),
    ]);
    const store = new InMemoryContentStore();
    stores.push(store);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedFunctionOutputs).toBe(1);
    expect(outcome.record.optimizedFunctionOutputs).toBe(1);
    expect(outcome.record.examinedCustomToolOutputs).toBe(1);
    expect(outcome.record.optimizedCustomToolOutputs).toBe(1);
  });

  it("is idempotent: a block already carrying the Skimroom marker is left unchanged", async () => {
    const already = `${SKIMROOM_NOTICE_MARKER}\nskimroom://v1/${"a".repeat(64)}`;
    const raw = responsesRequest([
      customToolCallOutput([
        inputTextBlock(already.repeat(50)),
        inputTextBlock(repetitiveLog(80)),
      ]),
    ]);
    const store = new InMemoryContentStore();
    stores.push(store);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    // Only the second (unmarked) block was optimized; the already-marked
    // block was left untouched and not re-wrapped or double-referenced.
    expect(outcome.record.optimizedCustomToolOutputs).toBe(1);
    expect(outcome.record.ineligibleCustomToolOutputs?.alreadyOptimized).toBe(1);
    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: { output: { text: string }[] }[];
    };
    expect(parsed.input[0]?.output[0]?.text).toBe(already.repeat(50));
  });

  it("skips log compaction when storage is unavailable, preserving the original block", async () => {
    const raw = responsesRequest([
      customToolCallOutput([inputTextBlock(repetitiveLog(120))]),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind !== "unchanged") return;
    expect(outcome.record.eligibleCustomToolOutputs).toBe(1);
    expect(outcome.record.optimizedCustomToolOutputs).toBe(0);
    expect(outcome.record.outcomes[0]).toMatchObject({
      status: "skipped",
      strategy: "log-compaction",
      skipReason: "storage-unavailable",
    });
  });
});

describe("OpenAI custom-tool-call-output transformer: preservation and reversibility", () => {
  it("preserves call_id, id, status, extra block properties, and unrelated items", async () => {
    const raw = JSON.stringify({
      model: "gpt-5",
      previous_response_id: "resp_abc",
      input: [
        userMessage("run the tool"),
        {
          type: "custom_tool_call_output",
          id: "ctc_1",
          call_id: "call_custom_01",
          status: "completed",
          unknown_field: { keep: true },
          output: [
            inputTextBlock(repetitiveLog(80), { annotations: ["kept"] }),
            inputTextBlock("short, stays untouched"),
          ],
        },
      ],
    });
    const store = new InMemoryContentStore();
    stores.push(store);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    const parsed = JSON.parse(outcome.body.toString("utf8")) as Record<string, unknown>;
    const originalParsed = JSON.parse(raw) as { input: Record<string, unknown>[] };
    const input = parsed["input"] as Record<string, unknown>[];
    expect(input[0]).toEqual(originalParsed.input[0]);
    const item = input[1] as Record<string, unknown>;
    expect(item["id"]).toBe("ctc_1");
    expect(item["call_id"]).toBe("call_custom_01");
    expect(item["status"]).toBe("completed");
    expect(item["unknown_field"]).toEqual({ keep: true });
    const blocks = item["output"] as Record<string, unknown>[];
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.["annotations"]).toEqual(["kept"]);
    expect(blocks[1]).toEqual(inputTextBlock("short, stays untouched"));
  });

  it("retains the exact original block via durable storage and retrieves it unchanged", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-openai-custom-"));
    try {
      const store = new DurableContentStore({ directory });
      const original = repetitiveLog(100);
      const raw = responsesRequest([customToolCallOutput([inputTextBlock(original)])]);
      const outcome = await transformer({ enabled: true, storage: store }).transform(
        Buffer.from(raw, "utf8"),
        request(),
      );
      expect(outcome.kind).toBe("transformed");
      if (outcome.kind !== "transformed") return;
      const parsed = JSON.parse(outcome.body.toString("utf8")) as {
        input: { output: { text: string }[] }[];
      };
      const deliveredText = parsed.input[0]?.output[0]?.text ?? "";
      const match = /skimroom:\/\/v1\/[a-f0-9]{64}/.exec(deliveredText);
      expect(match).not.toBeNull();
      if (match === null) return;
      const reference = match[0] as ContentReference;
      const retrieved = await store.get(reference);
      expect(retrieved.content).toBe(original);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("leaves requests with unsafe JSON numbers byte-identical", async () => {
    const t = transformer({ enabled: true });
    const raw =
      '{"model":"gpt-5","trace_seed":12345678901234567890,' +
      `"input":[{"type":"custom_tool_call_output","call_id":"c1","output":[{"type":"input_text","text":${JSON.stringify(repetitiveLog(80))}}]}]}`;
    const outcome = await t.transform(Buffer.from(raw, "utf8"), request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedCustomToolOutputs).toBeUndefined();
  });

  it("leaves existing function_call_output optimization unchanged when custom items are also present", async () => {
    const fnOutput = prettyJson(20);
    const raw = responsesRequest([
      functionCallOutput(fnOutput, { call_id: "a" }),
      customToolCallOutput([{ type: "input_image", image_url: "x" }], { call_id: "b" }),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.optimizedFunctionOutputs).toBe(1);
    expect(outcome.record.ineligibleCustomToolOutputs?.malformedBlocks).toBe(1);
    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: Record<string, unknown>[];
    };
    expect(JSON.parse(parsed.input[0]?.["output"] as string)).toEqual(
      JSON.parse(fnOutput),
    );
    expect(parsed.input[1]?.["output"]).toEqual([
      { type: "input_image", image_url: "x" },
    ]);
  });

  it("optimizes only the result block of a Codex 0.172.0 Code-Mode request", async () => {
    // Sanitized from a real capture (ADR 0013): the tool declaration is an
    // input item, and Code Mode prefixes the result with a short status block.
    const log = repetitiveLog(80);
    const body = {
      model: "gpt-5.6-luna",
      stream: true,
      input: [
        {
          type: "additional_tools",
          id: "at_00000000-0000-7000-8000-000000000000",
          role: "developer",
          tools: [
            {
              type: "namespace",
              name: "functions",
              description: "",
              tools: [
                {
                  type: "custom",
                  name: "exec",
                  description: "Run JavaScript.",
                  format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
                },
              ],
            },
          ],
        },
        userMessage("Run the test tool."),
        {
          type: "custom_tool_call",
          id: "ctc_1",
          status: "completed",
          call_id: "call_1",
          name: "exec",
          namespace: "functions",
          input: "text((await tools.mcp__probe__repeat_log({})).content[0].text);",
        },
        {
          type: "custom_tool_call_output",
          id: "ctco_1",
          call_id: "call_1",
          output: [
            inputTextBlock("Script completed\nWall time 0.0 seconds\nOutput:\n"),
            inputTextBlock(log),
          ],
        },
      ],
    };
    const outcome = await transformer({
      enabled: true,
      storage: new InMemoryContentStore(),
    }).transform(Buffer.from(JSON.stringify(body), "utf8"), request());
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.optimizedCustomToolOutputs).toBe(1);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      input: Record<string, unknown>[];
    };
    const blocks = parsed.input[3]?.["output"] as { text: string }[];
    expect(blocks[1]?.text).toContain("skimroom://v1/");
    // Restoring that one block must reproduce the request exactly.
    blocks[1] = { ...blocks[1], text: log };
    expect(parsed).toEqual(body);
  });
});
