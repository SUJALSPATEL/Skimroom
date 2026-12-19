import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { resolveToolResultConfig } from "../src/proxy/transformation.js";
import { ANTHROPIC_MESSAGES_ROUTE } from "../src/providers/anthropic.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { SKIMROOM_NOTICE_MARKER } from "../src/proxy/transformation.js";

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
  return createAnthropicToolResultTransformer(resolveToolResultConfig(options));
}

function request(signal = new AbortController().signal) {
  return {
    requestId: "req_test",
    requestBytes: 1,
    signal,
  };
}

function messagesRequest(
  messages: readonly unknown[],
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    model: "claude-sonnet-5",
    max_tokens: 512,
    messages,
    ...extra,
  });
}

function toolResult(
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "tool_result",
    tool_use_id: "toolu_01",
    ...(content === undefined ? {} : { content }),
    ...extra,
  };
}

function userMessage(...content: unknown[]): Record<string, unknown> {
  return { role: "user", content };
}

function assistantMessage(content: unknown): Record<string, unknown> {
  return { role: "assistant", content };
}

describe("Anthropic tool-result transformer: eligibility", () => {
  it("transforms JSON string content in a successful user tool_result", async () => {
    const original = prettyJson();
    const raw = messagesRequest([
      userMessage("Please summarize the results."),
      assistantMessage([
        { type: "text", text: "Calling the tool" },
        { type: "tool_use", id: "toolu_01", name: "fetch", input: { q: "x" } },
      ]),
      userMessage(toolResult(original)),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedToolResults).toBe(1);
    expect(outcome.record.optimizedToolResults).toBe(1);
    expect(outcome.record.ineligibleToolResults).toEqual({
      failed: 0,
      nonStringContent: 0,
      unsupported: 0,
      belowMinInputBytes: 0,
      alreadyOptimized: 0,
    });
    expect(outcome.record.bytesSaved).toBeGreaterThan(0);
    expect(outcome.record.requestBytesAfter).toBe(outcome.body.length);
    expect(outcome.record.outcomes).toEqual([
      expect.objectContaining({
        messageIndex: 2,
        blockIndex: 0,
        status: "optimized",
        strategy: "json-compaction",
        originalRetained: false,
        retrievalReferenceAvailable: false,
      }),
    ]);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      messages: { content: { content?: string; tool_use_id: string; type: string }[] }[];
    };
    const delivered = parsed.messages[2]?.content[0];
    expect(delivered?.type).toBe("tool_result");
    expect(delivered?.tool_use_id).toBe("toolu_01");
    expect(JSON.parse(delivered?.content ?? "")).toEqual(JSON.parse(original));
    // Lossless JSON compaction carries no notice and no reference.
    expect(delivered?.content).not.toContain(SKIMROOM_NOTICE_MARKER);
    expect(delivered?.content).not.toContain("skimroom://");
  });

  it("leaves failed tool results (is_error: true) untouched", async () => {
    const raw = messagesRequest([
      userMessage(toolResult(prettyJson(), { is_error: true })),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedToolResults).toBe(1);
    expect(outcome.record.ineligibleToolResults.failed).toBe(1);
    expect(outcome.record.optimizedToolResults).toBe(0);
    if (outcome.kind === "unchanged") {
      expect(outcome.record.outcomes).toEqual([]);
    }
  });

  it("leaves an is_error: false result eligible and preserves the field", async () => {
    const raw = messagesRequest([
      userMessage(
        toolResult(prettyJson(), { is_error: false, extra_field: { keep: 1 } }),
      ),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      messages: { content: Record<string, unknown>[] }[];
    };
    expect(parsed.messages[0]?.content[0]?.is_error).toBe(false);
    expect(parsed.messages[0]?.content[0]?.extra_field).toEqual({ keep: 1 });
  });

  it("does not modify user-authored text blocks, assistant messages, tool_use, or system/tools", async () => {
    const content = prettyJson();
    const raw = messagesRequest(
      [
        {
          role: "user",
          content: [{ type: "text", text: content }],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: content },
            {
              type: "tool_use",
              id: "toolu_01",
              name: "fetch",
              input: { stream: content },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_01", content }],
        },
      ],
      {
        system: [{ type: "text", text: content }],
        tools: [
          { name: "fetch", description: content, input_schema: { type: "object" } },
        ],
      },
    );
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      system: unknown;
      tools: unknown;
      messages: {
        content: { text?: string; input?: { stream?: string }; content?: string }[];
      }[];
    };
    const originalParsed = JSON.parse(raw) as typeof parsed;
    expect(parsed.system).toEqual(originalParsed.system);
    expect(parsed.tools).toEqual(originalParsed.tools);
    expect(parsed.messages[0]).toEqual(originalParsed.messages[0]);
    expect(parsed.messages[1]).toEqual(originalParsed.messages[1]);
    // Only the tool_result content changed.
    expect(parsed.messages[2]?.content[0]?.content).not.toBe(content);
  });

  it("leaves array-based, multimodal, missing, and unknown content untouched", async () => {
    const content = prettyJson();
    const raw = messagesRequest([
      userMessage(
        toolResult([{ type: "text", text: content }]),
        toolResult([
          { type: "text", text: "mixed" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "AA==" },
          },
        ]),
        toolResult([
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "AA==" },
          },
        ]),
        toolResult(undefined),
        toolResult({ unexpected: content }),
      ),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.examinedToolResults).toBe(5);
      expect(outcome.record.ineligibleToolResults.nonStringContent).toBe(4);
      expect(outcome.record.ineligibleToolResults.unsupported).toBe(1);
      expect(outcome.record.eligibleToolResults).toBe(0);
    }
  });

  it("counts short content as below the minimum input size", async () => {
    const raw = messagesRequest([
      userMessage(toolResult('{\n "a": 1\n}')),
      userMessage(toolResult(repetitiveLog(3))),
    ]);
    const outcome = await transformer({
      enabled: true,
      minInputBytes: 1024,
    }).transform(Buffer.from(raw, "utf8"), request());
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.ineligibleToolResults.belowMinInputBytes).toBe(2);
      expect(outcome.record.eligibleToolResults).toBe(0);
    }
  });

  it("handles multiple tool results per message and multiple user messages", async () => {
    const raw = messagesRequest([
      assistantMessage([
        { type: "tool_use", id: "toolu_1", name: "a", input: {} },
        { type: "tool_use", id: "toolu_2", name: "b", input: {} },
        { type: "tool_use", id: "toolu_3", name: "c", input: {} },
        { type: "tool_use", id: "toolu_4", name: "d", input: {} },
      ]),
      userMessage(
        toolResult(prettyJson(20), { tool_use_id: "toolu_1" }),
        toolResult(prettyJson(20), { tool_use_id: "toolu_2", is_error: true }),
        toolResult([{ type: "text", text: prettyJson(5) }], { tool_use_id: "toolu_3" }),
        toolResult(repetitiveLog(80), { tool_use_id: "toolu_4" }),
      ),
      assistantMessage([{ type: "tool_use", id: "toolu_5", name: "e", input: {} }]),
      userMessage(toolResult(prettyJson(20), { tool_use_id: "toolu_5" })),
    ]);
    const store = new InMemoryContentStore();
    stores.push(store);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedToolResults).toBe(5);
    expect(outcome.record.eligibleToolResults).toBe(3);
    expect(outcome.record.optimizedToolResults).toBe(3);
    expect(outcome.record.ineligibleToolResults.failed).toBe(1);
    expect(outcome.record.ineligibleToolResults.nonStringContent).toBe(1);
    expect(
      outcome.record.outcomes.map((entry) => [
        entry.messageIndex,
        entry.blockIndex,
        entry.strategy,
        entry.status,
      ]),
    ).toEqual([
      [1, 0, "json-compaction", "optimized"],
      [1, 3, "log-compaction", "optimized"],
      [3, 0, "json-compaction", "optimized"],
    ]);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      messages: { content: unknown }[];
    };
    const firstMessageContent = parsed.messages[1]?.content as Record<string, unknown>[];
    expect(firstMessageContent.map((block) => block.tool_use_id)).toEqual([
      "toolu_1",
      "toolu_2",
      "toolu_3",
      "toolu_4",
    ]);
    const originalParsed = JSON.parse(raw) as {
      messages: { content: Record<string, unknown>[] }[];
    };
    expect(firstMessageContent[1]).toEqual(originalParsed.messages[1]?.content[1]);
    expect(firstMessageContent[2]).toEqual(originalParsed.messages[1]?.content[2]);
    expect(String(firstMessageContent[3]?.content)).toContain(SKIMROOM_NOTICE_MARKER);
  });

  it("skips log compaction when storage is unavailable and preserves the original", async () => {
    const raw = messagesRequest([userMessage(toolResult(repetitiveLog(120)))]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.eligibleToolResults).toBe(1);
      expect(outcome.record.optimizedToolResults).toBe(0);
      expect(outcome.record.outcomes[0]).toMatchObject({
        status: "skipped",
        strategy: "log-compaction",
        skipReason: "storage-unavailable",
      });
    }
  });

  it("still compacts JSON when log-compaction is unavailable without storage", async () => {
    const raw = messagesRequest([
      userMessage(toolResult(prettyJson()), toolResult(repetitiveLog(120))),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.optimizedToolResults).toBe(1);
    expect(
      outcome.record.outcomes.map((entry) => [entry.blockIndex, entry.status]),
    ).toEqual([
      [0, "optimized"],
      [1, "skipped"],
    ]);
  });

  it("respects the configured strategy allow-list", async () => {
    const raw = messagesRequest([
      userMessage(toolResult(prettyJson()), toolResult(repetitiveLog(120))),
    ]);
    const outcome = await transformer({
      enabled: true,
      strategies: ["log-compaction"],
    }).transform(Buffer.from(raw, "utf8"), request());
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.outcomes).toEqual([
        expect.objectContaining({
          blockIndex: 0,
          status: "skipped",
          skipReason: "strategy-disabled",
        }),
        expect.objectContaining({
          blockIndex: 1,
          status: "skipped",
          skipReason: "storage-unavailable",
        }),
      ]);
    }
  });
});

describe("Anthropic tool-result transformer: integrity and idempotency", () => {
  it("returns the exact original Buffer when nothing is eligible", async () => {
    const raw = messagesRequest([userMessage("hello"), assistantMessage("hi")]);
    const original = Buffer.from(raw, "utf8");
    const outcome = await transformer({ enabled: true }).transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedToolResults).toBe(0);
    // No bytes were rewritten; no transformation outcome is reported.
    if (outcome.kind === "unchanged") {
      expect(outcome.record.eligibleToolResults).toBe(0);
    }
  });

  it("preserves malformed JSON, non-object JSON, and missing messages arrays", async () => {
    const t = transformer({ enabled: true });
    for (const raw of [
      "{ not json",
      JSON.stringify([1, 2, 3]),
      JSON.stringify({ model: "claude-sonnet-5" }),
      JSON.stringify({ model: "claude-sonnet-5", messages: "not an array" }),
    ]) {
      const outcome = await t.transform(Buffer.from(raw, "utf8"), request());
      expect(outcome.kind).toBe("unchanged");
      expect(outcome.record.examinedToolResults).toBe(0);
    }
  });

  it("preserves requests whose numbers cannot be re-serialized exactly", async () => {
    const t = transformer({ enabled: true });
    const toolResultJson = prettyJson();
    // An unrelated top-level field carries an integer beyond MAX_SAFE_INTEGER,
    // and another carries -0. Rewriting the request through JSON.stringify
    // would silently change those values, so the request stays byte-identical.
    const raw =
      '{"model":"claude-sonnet-5","max_tokens":512,"trace_seed":12345678901234567890,' +
      '"temperature":-0,"messages":[{"role":"user","content":[{"type":"tool_result",' +
      `"tool_use_id":"toolu_01","content":${JSON.stringify(toolResultJson)}}]}]}`;
    const original = Buffer.from(raw, "utf8");
    const outcome = await t.transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedToolResults).toBe(0);
    expect(outcome.record.optimizedToolResults).toBe(0);
    // The same request with safe numbers is still transformed.
    const safe = JSON.stringify({
      model: "claude-sonnet-5",
      trace_seed: 1234567890,
      temperature: -0.5,
      messages: [userMessage(toolResult(toolResultJson))],
    });
    const transformed = await t.transform(Buffer.from(safe, "utf8"), request());
    expect(transformed.kind).toBe("transformed");
  });

  it("preserves message roles, ordering, tool_use_id, cache_control, and unknown fields", async () => {
    const original = prettyJson();
    const raw = JSON.stringify(
      {
        model: "claude-sonnet-5",
        max_tokens: 1024,
        stream: false,
        temperature: 0.2,
        metadata: { user_id: "user_123" },
        service_tier: "auto",
        thinking: { type: "enabled", budget_tokens: 1024 },
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_abc",
                content: original,
                is_error: false,
                cache_control: { type: "ephemeral" },
                status: "success",
                toolset_name: "default",
                unknown_provider_field: { nested: [1, 2, 3] },
              },
              {
                type: "text",
                text: "follow-up question",
                cache_control: { type: "ephemeral" },
              },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "hidden reasoning", signature: "sig" },
              { type: "redacted_thinking", data: "opaque" },
              { type: "text", text: "answer" },
            ],
          },
        ],
        unknown_top_level: { keep: true },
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
      "max_tokens",
      "stream",
      "temperature",
      "metadata",
      "service_tier",
      "thinking",
      "unknown_top_level",
    ]) {
      expect(parsed[key]).toEqual(originalParsed[key]);
    }
    const messages = parsed.messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    const originalMessages = originalParsed.messages as typeof messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[1]).toEqual(originalMessages[1]);
    expect(messages[0]?.content).toHaveLength(2);
    const block = messages[0]?.content[0];
    expect(block?.tool_use_id).toBe("toolu_abc");
    expect(block?.is_error).toBe(false);
    expect(block?.cache_control).toEqual({ type: "ephemeral" });
    expect(block?.status).toBe("success");
    expect(block?.toolset_name).toBe("default");
    expect(block?.unknown_provider_field).toEqual({ nested: [1, 2, 3] });
    expect(messages[0]?.content[1]).toEqual(originalMessages[0]?.content[1]);
  });

  it("preserves content-block ordering when eligible and ineligible results are interleaved", async () => {
    const raw = messagesRequest([
      userMessage(
        toolResult(prettyJson(20), { tool_use_id: "a" }),
        { type: "text", text: "interleaved user text" },
        toolResult(prettyJson(20), { tool_use_id: "b", is_error: true }),
        toolResult(prettyJson(20), { tool_use_id: "c" }),
      ),
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    const blocks = (
      JSON.parse(outcome.body.toString("utf8")) as {
        messages: { content: Record<string, unknown>[] }[];
      }
    ).messages[0]?.content;
    expect(blocks?.map((block) => block.tool_use_id ?? block.type)).toEqual([
      "a",
      "text",
      "b",
      "c",
    ]);
  });

  it("is idempotent: already optimized content is not transformed again", async () => {
    const store = new InMemoryContentStore();
    stores.push(store);
    const t = transformer({ enabled: true, storage: store });
    const log = repetitiveLog(120);
    const raw = messagesRequest([userMessage(toolResult(log))]);
    const first = await t.transform(Buffer.from(raw, "utf8"), request());
    expect(first.kind).toBe("transformed");
    if (first.kind !== "transformed") return;

    // The same transformed body sent again (as conversation history) yields
    // exactly the same bytes and no further optimization.
    const second = await t.transform(first.body, request());
    expect(second.kind).toBe("unchanged");
    expect(second.record.optimizedToolResults).toBe(0);
    expect(second.record.ineligibleToolResults.alreadyOptimized).toBe(1);
    if (second.kind === "unchanged") {
      expect(second.record.eligibleToolResults).toBe(0);
    }

    // JSON output has no marker by design (lossless, no notice), so verify the
    // idempotency marker path directly for a notice-bearing payload.
    const noticedContent = `${SKIMROOM_NOTICE_MARKER}\nThis tool output was optimized.\n\n${prettyJson()}`;
    const noticedRaw = messagesRequest([userMessage(toolResult(noticedContent))]);
    const third = await t.transform(Buffer.from(noticedRaw, "utf8"), request());
    expect(third.kind).toBe("unchanged");
    expect(third.record.ineligibleToolResults.alreadyOptimized).toBe(1);
  });

  it("produces deterministic output and stable references for identical originals", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-det-"));
    try {
      const storeA = new DurableContentStore({ directory });
      await storeA.initialize();
      const tA = transformer({ enabled: true, storage: storeA });
      const log = repetitiveLog(120);
      const raw = messagesRequest([userMessage(toolResult(log))]);
      const first = await tA.transform(Buffer.from(raw, "utf8"), request());
      const second = await tA.transform(Buffer.from(raw, "utf8"), request());
      expect(first.kind).toBe("transformed");
      expect(second.kind).toBe("transformed");
      if (first.kind !== "transformed" || second.kind !== "transformed") return;
      expect(second.body.equals(first.body)).toBe(true);
      const parsed = JSON.parse(first.body.toString("utf8")) as {
        messages: { content: { content: string }[] }[];
      };
      const contentA = parsed.messages[0]?.content[0]?.content ?? "";
      const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(contentA)?.[0];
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

  it("reports only supported routes and fails open on aborted work", async () => {
    const t = transformer({ enabled: true });
    expect(t.id).toBe("anthropic-tool-results");
    expect(t.supportsRoute(ANTHROPIC_MESSAGES_ROUTE.id)).toBe(true);
    expect(t.supportsRoute("count-tokens")).toBe(true);
    expect(t.supportsRoute("other")).toBe(false);

    const controller = new AbortController();
    controller.abort();
    const raw = messagesRequest([userMessage(toolResult(prettyJson()))]);
    const outcome = await t.transform(
      Buffer.from(raw, "utf8"),
      request(controller.signal),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.optimizedToolResults).toBe(0);
  });
});
