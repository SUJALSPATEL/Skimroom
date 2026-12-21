import { afterEach, describe, expect, it } from "vitest";

import { createGeminiFunctionResponseTransformer } from "../src/providers/gemini-transform.js";
import {
  resolveToolResultConfig,
  SKIMROOM_NOTICE_MARKER,
} from "../src/proxy/transformation.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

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
  return createGeminiFunctionResponseTransformer(resolveToolResultConfig(options));
}

function request(signal = new AbortController().signal) {
  return { requestId: "req_test", requestBytes: 1, signal };
}

function geminiRequest(contents: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ contents, ...extra });
}

function functionResponsePart(
  output: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    functionResponse: {
      name: "lookup",
      id: "call_01",
      response: output === undefined ? {} : { output, ...extra },
    },
  };
}

function functionCallPart(): Record<string, unknown> {
  return { functionCall: { name: "lookup", args: {} } };
}

function userText(text: string): Record<string, unknown> {
  return { role: "user", parts: [{ text }] };
}

describe("Gemini function-response transformer: eligibility", () => {
  it("transforms a JSON string output on a functionResponse part", async () => {
    const original = prettyJson();
    const raw = geminiRequest([
      userText("Please summarize the results."),
      { role: "model", parts: [functionCallPart()] },
      { role: "user", parts: [functionResponsePart(original)] },
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedFunctionResponses).toBe(1);
    expect(outcome.record.optimizedFunctionResponses).toBe(1);
    expect(outcome.record.ineligibleFunctionResponses).toEqual({
      missingOutput: 0,
      nonStringOutput: 0,
      unsupported: 0,
      belowMinInputBytes: 0,
      alreadyOptimized: 0,
    });
    expect(outcome.record.outcomes).toEqual([
      expect.objectContaining({
        contentIndex: 2,
        partIndex: 0,
        status: "optimized",
        strategy: "json-compaction",
      }),
    ]);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      contents: {
        parts: {
          functionResponse: { name: string; id: string; response: { output?: string } };
        }[];
      }[];
    };
    const delivered = parsed.contents[2]?.parts[0]?.functionResponse;
    expect(delivered?.name).toBe("lookup");
    expect(delivered?.id).toBe("call_01");
    expect(JSON.parse(delivered?.response.output ?? "")).toEqual(JSON.parse(original));
    expect(delivered?.response.output).not.toContain(SKIMROOM_NOTICE_MARKER);
  });

  it("leaves a non-array `contents` completely unchanged", async () => {
    const raw = JSON.stringify({ contents: "hi" });
    const original = Buffer.from(raw, "utf8");
    const outcome = await transformer({ enabled: true }).transform(original, request());
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionResponses).toBe(0);
  });

  it("never confuses a functionCall part with a functionResponse", async () => {
    const raw = geminiRequest([{ role: "model", parts: [functionCallPart()] }]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionResponses).toBe(0);
  });

  it("leaves missing, non-string, and structured output untouched", async () => {
    const raw = geminiRequest([
      { role: "user", parts: [functionResponsePart(undefined)] },
      { role: "user", parts: [functionResponsePart({ rows: [1, 2, 3] })] },
      { role: "user", parts: [functionResponsePart(42)] },
      { role: "user", parts: [functionResponsePart(true)] },
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.examinedFunctionResponses).toBe(4);
      expect(outcome.record.ineligibleFunctionResponses.missingOutput).toBe(1);
      expect(outcome.record.ineligibleFunctionResponses.nonStringOutput).toBe(3);
      expect(outcome.record.eligibleFunctionResponses).toBe(0);
    }
  });

  it("preserves thought, thoughtSignature, text, and inlineData parts untouched", async () => {
    const raw = geminiRequest([
      {
        role: "model",
        parts: [
          { text: "thinking...", thought: true, thoughtSignature: "opaque-sig" },
          { inlineData: { mimeType: "image/png", data: "AA==" } },
        ],
      },
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    expect(outcome.record.examinedFunctionResponses).toBe(0);
  });

  it("counts short content as below the minimum input size", async () => {
    const raw = geminiRequest([
      { role: "user", parts: [functionResponsePart('{"a":1}')] },
      { role: "user", parts: [functionResponsePart(repetitiveLog(3))] },
    ]);
    const outcome = await transformer({ enabled: true, minInputBytes: 1024 }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.ineligibleFunctionResponses.belowMinInputBytes).toBe(2);
      expect(outcome.record.eligibleFunctionResponses).toBe(0);
    }
  });

  it("handles multiple functionResponse parts interleaved with other content", async () => {
    const raw = geminiRequest([
      userText("run the task"),
      { role: "model", parts: [functionCallPart()] },
      { role: "user", parts: [functionResponsePart(prettyJson(20))] },
      { role: "model", parts: [functionCallPart()] },
      { role: "user", parts: [functionResponsePart({ rows: [1, 2] })] },
      { role: "model", parts: [functionCallPart()] },
      { role: "user", parts: [functionResponsePart(repetitiveLog(80))] },
    ]);
    const store = new InMemoryContentStore();
    stores.push(store);
    const outcome = await transformer({ enabled: true, storage: store }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("transformed");
    if (outcome.kind !== "transformed") return;
    expect(outcome.record.examinedFunctionResponses).toBe(3);
    expect(outcome.record.eligibleFunctionResponses).toBe(2);
    expect(outcome.record.optimizedFunctionResponses).toBe(2);
    expect(outcome.record.ineligibleFunctionResponses.nonStringOutput).toBe(1);
    expect(
      outcome.record.outcomes.map((entry) => [
        entry.contentIndex,
        entry.strategy,
        entry.status,
      ]),
    ).toEqual([
      [2, "json-compaction", "optimized"],
      [6, "log-compaction", "optimized"],
    ]);

    const parsed = JSON.parse(outcome.body.toString("utf8")) as {
      contents: Record<string, unknown>[];
    };
    expect(parsed.contents[4]).toEqual(
      (JSON.parse(raw) as { contents: Record<string, unknown>[] }).contents[4],
    );
    const lastPart = (
      parsed.contents[6] as {
        parts: { functionResponse: { response: { output: string } } }[];
      }
    ).parts[0]?.functionResponse.response.output;
    expect(lastPart).toContain(SKIMROOM_NOTICE_MARKER);
  });

  it("skips log compaction when storage is unavailable and preserves the original", async () => {
    const raw = geminiRequest([
      { role: "user", parts: [functionResponsePart(repetitiveLog(120))] },
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.eligibleFunctionResponses).toBe(1);
      expect(outcome.record.optimizedFunctionResponses).toBe(0);
      expect(outcome.record.outcomes[0]).toMatchObject({
        status: "skipped",
        strategy: "log-compaction",
        skipReason: "storage-unavailable",
      });
    }
  });

  it("leaves already-optimized output (containing the Skimroom marker) untouched", async () => {
    const already = `${SKIMROOM_NOTICE_MARKER}\nsomething short`;
    const raw = geminiRequest([
      { role: "user", parts: [functionResponsePart(already.repeat(50))] },
    ]);
    const outcome = await transformer({ enabled: true }).transform(
      Buffer.from(raw, "utf8"),
      request(),
    );
    expect(outcome.kind).toBe("unchanged");
    if (outcome.kind === "unchanged") {
      expect(outcome.record.ineligibleFunctionResponses.alreadyOptimized).toBe(1);
    }
  });

  it("does not support unrelated route ids", () => {
    const instance = transformer({ enabled: true });
    expect(instance.supportsRoute("generateContent")).toBe(true);
    expect(instance.supportsRoute("streamGenerateContent")).toBe(true);
    expect(instance.supportsRoute("responses")).toBe(false);
    expect(instance.supportsRoute("messages")).toBe(false);
  });
});
