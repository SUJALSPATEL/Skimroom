import { createOptimizer } from "../src/engine/engine.js";
import { logCompactionStrategy } from "../src/strategies/log-compaction.js";
import { describe, expect, it } from "vitest";

import {
  classifyToolResult,
  composeOptimizedContent,
  containsSkimroomMarker,
  DEFAULT_MIN_TOOL_RESULT_INPUT_BYTES,
  DEFAULT_MIN_TOOL_RESULT_SAVINGS_BYTES,
  DEFAULT_MIN_TOOL_RESULT_SAVINGS_RATIO,
  evaluateToolResult,
  formatContextNotice,
  RETRIEVAL_TOOL_NAME,
  resolveToolResultConfig,
  resolveTransformationMiddleware,
  resolveTransformationOptions,
  SKIMROOM_NOTICE_MARKER,
  transformationStrategyLabel,
} from "../src/proxy/transformation.js";
import {
  DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
  type ProxyTransformationMiddleware,
} from "../src/proxy/transformation-types.js";
import { ProxyConfigurationError } from "../src/proxy/errors.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import {
  CONTENT_REFERENCE_PREFIX,
  parseContentReference,
  type ContentReference,
  type ContentStore,
} from "../src/storage/content-store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function defaultConfig(
  overrides: Partial<Parameters<typeof resolveToolResultConfig>[0]> = {},
) {
  return resolveToolResultConfig({ enabled: true, ...overrides });
}

describe("transformation configuration", () => {
  it("uses safe defaults and stays disabled without explicit opt-in", () => {
    expect(resolveTransformationOptions(undefined)).toEqual({ mode: "disabled" });
    expect(resolveTransformationOptions({})).toEqual({ mode: "disabled" });
    expect(resolveTransformationOptions({ mode: "disabled" })).toEqual({
      mode: "disabled",
    });
    // `mode: "enabled"` alone never enables any transformation family.
    expect(resolveTransformationOptions({ mode: "enabled" })).toEqual({
      mode: "disabled",
    });
    expect(
      resolveTransformationOptions({
        mode: "enabled",
        toolResults: { enabled: false },
      }),
    ).toEqual({ mode: "disabled" });
  });

  it("enables tool results only when explicitly requested", () => {
    const resolved = resolveTransformationOptions({
      mode: "enabled",
      toolResults: { enabled: true },
    });
    expect(resolved.mode).toBe("enabled");
    if (resolved.mode !== "enabled") return;
    expect(resolved.recordMode).toBe("tool-results");
    expect(resolved.toolResults.strategies).toEqual([
      ...DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
    ]);
    expect(resolved.toolResults.minInputBytes).toBe(DEFAULT_MIN_TOOL_RESULT_INPUT_BYTES);
    expect(resolved.toolResults.minSavingsBytes).toBe(
      DEFAULT_MIN_TOOL_RESULT_SAVINGS_BYTES,
    );
    expect(resolved.toolResults.minSavingsRatio).toBe(
      DEFAULT_MIN_TOOL_RESULT_SAVINGS_RATIO,
    );
    // No implicit store: lossy strategies are skipped until one is supplied.
    expect(resolved.toolResults.storage).toBeUndefined();
  });

  it("validates options and rejects unknown strategy names", () => {
    const bad = (options: unknown): ProxyConfigurationError => {
      try {
        resolveToolResultConfig(options as never);
      } catch (error) {
        expect(error).toBeInstanceOf(ProxyConfigurationError);
        return error as ProxyConfigurationError;
      }
      throw new Error("expected configuration error");
    };
    expect(bad({ enabled: "yes" }).code).toBe("invalid-transformation");
    expect(bad({ enabled: true, strategies: "json-compaction" }).message).toContain(
      "strategies",
    );
    expect(bad({ enabled: true, strategies: ["bogus"] }).message).toContain(
      "Unknown tool-result strategy",
    );
    expect(bad({ enabled: true, minInputBytes: 0 }).message).toContain("minInputBytes");
    expect(bad({ enabled: true, minInputBytes: 1.5 }).message).toContain("minInputBytes");
    expect(bad({ enabled: true, minSavingsBytes: -1 }).message).toContain(
      "minSavingsBytes",
    );
    expect(bad({ enabled: true, minSavingsRatio: 1 }).message).toContain(
      "minSavingsRatio",
    );
    expect(bad({ enabled: true, minSavingsRatio: Number.NaN }).message).toContain(
      "minSavingsRatio",
    );
    expect(bad({ enabled: true, storage: {} }).message).toContain("ContentStore");
    try {
      resolveTransformationOptions({ mode: "other" as never });
    } catch (error) {
      expect(error).toBeInstanceOf(ProxyConfigurationError);
    }
  });

  it("accepts a durable content store and strategy subsets", () => {
    const store = new DurableContentStore({
      directory: join(tmpdir(), "skimroom-unused"),
    });
    const resolved = resolveToolResultConfig({
      enabled: true,
      strategies: ["log-compaction"],
      minInputBytes: 2048,
      minSavingsBytes: 64,
      minSavingsRatio: 0.1,
      storage: store,
    });
    expect(resolved.strategies).toEqual(["log-compaction"]);
    expect(resolved.minInputBytes).toBe(2048);
    expect(resolved.minSavingsBytes).toBe(64);
    expect(resolved.minSavingsRatio).toBe(0.1);
    expect(resolved.storage).toBe(store);
    // Deduplicates repeated strategy names.
    expect(
      resolveToolResultConfig({ strategies: ["json-compaction", "json-compaction"] })
        .strategies,
    ).toEqual(["json-compaction"]);
  });

  it("resolves the legacy live-transformation middleware contract", () => {
    const viaMiddleware = resolveTransformationMiddleware({
      name: "legacy",
      mode: "tool-results",
      toolResults: resolveToolResultConfig({ enabled: true }),
      observe: () => {
        throw new Error("never observed");
      },
    } as unknown as ProxyTransformationMiddleware);
    expect(viaMiddleware?.mode).toBe("enabled");
    expect(
      resolveTransformationMiddleware({
        name: "observer",
        mode: "observe-only",
        observe: () => ({
          mode: "observe-only",
          transformed: false,
          candidates: [],
          requestBytes: 0,
          engineConfigured: false,
        }),
      }),
    ).toBeUndefined();
    expect(resolveTransformationMiddleware(undefined)).toBeUndefined();
  });

  it("describes the active transformation mode", () => {
    expect(transformationStrategyLabel(defaultConfig())).toContain("not configured");
    const store = new InMemoryContentStore();
    expect(transformationStrategyLabel(defaultConfig({ storage: store }))).toContain(
      "configured",
    );
    expect(transformationStrategyLabel(defaultConfig({ strategies: [] }))).toBe("none");
  });
});

describe("tool-result classification and marker detection", () => {
  it("classifies JSON, logs, and unsupported text", () => {
    expect(classifyToolResult(prettyJson())).toEqual({
      contentType: "json",
      strategy: "json-compaction",
    });
    expect(classifyToolResult(repetitiveLog())).toEqual({
      contentType: "log",
      strategy: "log-compaction",
    });
    expect(classifyToolResult("a single line of prose without breaks")).toEqual({
      kind: "unsupported",
    });
    const esc = String.fromCharCode(27);
    expect(classifyToolResult(`${esc}[1;32mok${esc}[0m\nnext`)).toMatchObject({
      contentType: "log",
    });
    for (const sequence of ["[2K", "[1A", "]0;title", "", "[32"]) {
      expect(classifyToolResult(`${esc}[32mok${esc}[0m ${esc}${sequence}\nnext`)).toEqual(
        {
          kind: "unsupported",
        },
      );
    }
    expect(classifyToolResult(`binary${String.fromCharCode(0)}content\nnext`)).toEqual({
      kind: "unsupported",
    });
    // Invalid JSON with line breaks still reaches the log strategy, which
    // decides whether anything is collapsible.
    expect(classifyToolResult("{\n this is not json\n}")).toEqual({
      contentType: "log",
      strategy: "log-compaction",
    });
    expect(classifyToolResult("   ")).toEqual({ kind: "unsupported" });
  });

  it("detects existing Skimroom markers only in the notice and footer windows", () => {
    expect(containsSkimroomMarker(`${SKIMROOM_NOTICE_MARKER}\noptimized`)).toBe(true);
    expect(containsSkimroomMarker(`some log\n[skimroom: 5 of 9 identical lines]`)).toBe(
      true,
    );
    expect(
      containsSkimroomMarker(
        `x\n[skimroom: full original retained at ${CONTENT_REFERENCE_PREFIX}${"a".repeat(64)}]`,
      ),
    ).toBe(true);
    expect(containsSkimroomMarker(`${CONTENT_REFERENCE_PREFIX}${"b".repeat(64)}`)).toBe(
      true,
    );
    expect(containsSkimroomMarker("ordinary tool output\nwith no marker")).toBe(false);
    // Markers far outside the scanned head/tail windows are not treated as
    // already-optimized; scanning is bounded.
    const huge = "a".repeat(10_000) + SKIMROOM_NOTICE_MARKER + "b".repeat(10_000);
    expect(containsSkimroomMarker(huge)).toBe(false);
  });
});

describe("context notice formatting", () => {
  const reference = `${CONTENT_REFERENCE_PREFIX}${"c".repeat(64)}` as ContentReference;

  it("includes the marker, exact reference, and MCP tool guidance when not embedded", () => {
    const notice = formatContextNotice({ reference, referenceEmbedded: false });
    expect(notice).toContain(SKIMROOM_NOTICE_MARKER);
    expect(notice).toContain(reference);
    expect(notice).toContain(`\`${RETRIEVAL_TOOL_NAME}\``);
    expect(notice).toContain("original is preserved");
    expect(notice).not.toContain("\n");
    expect(parseContentReference(reference)).toBeDefined();
    expect(composeOptimizedContent(notice, "optimized")).toBe(`${notice}\n\noptimized`);
  });

  it("does not duplicate a reference already embedded in the optimized content", () => {
    const notice = formatContextNotice({ reference, referenceEmbedded: true });
    expect(notice).toContain(SKIMROOM_NOTICE_MARKER);
    expect(notice).not.toContain(reference);
    expect(notice).toContain(`\`${RETRIEVAL_TOOL_NAME}\``);
    expect(notice).toContain("embedded below");
  });
});

describe("tool-result evaluation", () => {
  it("compacts valid JSON losslessly without requiring storage", async () => {
    const content = prettyJson();
    const evaluation = await evaluateToolResult(
      content,
      { contentType: "json", strategy: "json-compaction" },
      defaultConfig(),
    );
    expect(evaluation.status).toBe("optimized");
    if (evaluation.status !== "optimized") return;
    expect(evaluation.strategy).toBe("json-compaction");
    expect(evaluation.originalRetained).toBe(false);
    expect(evaluation.retrievalReferenceAvailable).toBe(false);
    expect(evaluation.reference).toBeUndefined();
    expect(evaluation.deliveredContent).not.toContain(SKIMROOM_NOTICE_MARKER);
    expect(JSON.parse(evaluation.deliveredContent)).toEqual(JSON.parse(content));
    expect(evaluation.deliveredBytes).toBeLessThan(evaluation.originalBytes);
    expect(evaluation.bytesSaved).toBe(
      evaluation.originalBytes - evaluation.deliveredBytes,
    );
  });

  it("compacts logs reversibly with a durable store and embeds one reference", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-transform-"));
    try {
      const store = new DurableContentStore({ directory });
      await store.initialize();
      const content = repetitiveLog();
      const evaluation = await evaluateToolResult(
        content,
        { contentType: "log", strategy: "log-compaction" },
        defaultConfig({ storage: store }),
      );
      expect(evaluation.status).toBe("optimized");
      if (evaluation.status !== "optimized") return;
      expect(evaluation.strategy).toBe("log-compaction");
      expect(evaluation.originalRetained).toBe(true);
      expect(evaluation.retrievalReferenceAvailable).toBe(true);
      const reference = evaluation.reference;
      expect(reference).toBeDefined();
      if (reference === undefined) return;
      // The notice carries the marker and tool guidance but not a duplicate
      // reference, because log compaction already embeds it in its footer.
      expect(evaluation.deliveredContent.startsWith(SKIMROOM_NOTICE_MARKER)).toBe(true);
      expect(evaluation.deliveredContent.split(reference)).toHaveLength(2);
      expect(evaluation.deliveredContent).toContain(RETRIEVAL_TOOL_NAME);
      expect(await store.has(reference)).toBe(true);
      const stored = await store.get(reference);
      expect(stored.content).toBe(content);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("skips lossy log compaction when no storage is configured", async () => {
    const evaluation = await evaluateToolResult(
      repetitiveLog(),
      { contentType: "log", strategy: "log-compaction" },
      defaultConfig(),
    );
    expect(evaluation.status).toBe("skipped");
    if (evaluation.status !== "skipped") return;
    expect(evaluation.skipReason).toBe("storage-unavailable");
  });

  it("skips a strategy disabled by configuration", async () => {
    const evaluation = await evaluateToolResult(
      prettyJson(),
      { contentType: "json", strategy: "json-compaction" },
      defaultConfig({ strategies: ["log-compaction"] }),
    );
    expect(evaluation.status).toBe("skipped");
    if (evaluation.status !== "skipped") return;
    expect(evaluation.skipReason).toBe("strategy-disabled");
  });

  it("reports no benefit when content is already compact or not collapsible", async () => {
    const compact = JSON.stringify(JSON.parse(prettyJson(5)));
    const json = await evaluateToolResult(
      compact,
      { contentType: "json", strategy: "json-compaction" },
      defaultConfig(),
    );
    expect(json.status).toBe("skipped");
    if (json.status === "skipped") {
      expect(json.skipReason).toBe("no-optimization-benefit");
    }

    const store = new InMemoryContentStore();
    const plainText = Array.from(
      { length: 80 },
      (_, index) => `line ${String(index)}: distinct value ${String(index * 7)}`,
    ).join("\n");
    const log = await evaluateToolResult(
      plainText,
      { contentType: "log", strategy: "log-compaction" },
      defaultConfig({ storage: store }),
    );
    expect(log.status).toBe("skipped");
    if (log.status === "skipped") {
      expect(log.skipReason).toBe("no-optimization-benefit");
    }
  });

  it("skips when retention fails instead of returning an inaccessible result", async () => {
    const failing: ContentStore = {
      put: () => Promise.reject(new Error("disk full")),
      get: () => Promise.reject(new Error("disk full")),
      has: () => Promise.resolve(false),
      delete: () => Promise.resolve(false),
      clear: () => Promise.resolve(),
    };
    const evaluation = await evaluateToolResult(
      repetitiveLog(),
      { contentType: "log", strategy: "log-compaction" },
      defaultConfig({ storage: failing }),
    );
    expect(evaluation.status).toBe("skipped");
    if (evaluation.status !== "skipped") return;
    expect(evaluation.skipReason).toBe("retention-failed");
  });

  it("skips when a store reports success but the original is not retrievable", async () => {
    const disappearing: ContentStore = {
      put: (content) =>
        Promise.resolve({
          reference: `${CONTENT_REFERENCE_PREFIX}${"e".repeat(64)}` as ContentReference,
          bytes: Buffer.byteLength(content),
          digest: "e".repeat(64),
          deduplicated: false,
        }),
      get: () => Promise.reject(new Error("gone")),
      has: () => Promise.resolve(false),
      delete: () => Promise.resolve(false),
      clear: () => Promise.resolve(),
    };
    const evaluation = await evaluateToolResult(
      repetitiveLog(),
      { contentType: "log", strategy: "log-compaction" },
      defaultConfig({ storage: disappearing }),
    );
    expect(evaluation.status).toBe("skipped");
    if (evaluation.status === "skipped") {
      expect(evaluation.skipReason).toBe("retention-failed");
    }
  });

  it("skips when the delivered savings are below the configured thresholds", async () => {
    const content = prettyJson(40);
    const compact = JSON.stringify(JSON.parse(content));
    const totalSavings = Buffer.byteLength(content) - Buffer.byteLength(compact);
    expect(totalSavings).toBeGreaterThan(0);
    const tooLarge = await evaluateToolResult(
      content,
      { contentType: "json", strategy: "json-compaction" },
      defaultConfig({ minSavingsBytes: totalSavings + 1 }),
    );
    expect(tooLarge.status).toBe("skipped");
    if (tooLarge.status === "skipped") {
      expect(tooLarge.skipReason).toBe("below-savings-threshold");
    }
    const tooHighRatio = await evaluateToolResult(
      content,
      { contentType: "json", strategy: "json-compaction" },
      defaultConfig({ minSavingsRatio: 0.999 }),
    );
    expect(tooHighRatio.status).toBe("skipped");
    if (tooHighRatio.status === "skipped") {
      expect(tooHighRatio.skipReason).toBe("below-savings-threshold");
    }
  });

  it("counts the notice against savings for lossy strategies", async () => {
    const store = new InMemoryContentStore();
    // A short repetitive log whose raw compaction savings are positive but
    // smaller than the notice overhead once it is delivered.
    const smallLog = repetitiveLog(14);
    const raw = await createOptimizer([logCompactionStrategy], { storage: store })({
      content: smallLog,
      contentType: "log",
    });
    expect(raw.changed).toBe(true);
    const rawSavings =
      Buffer.byteLength(smallLog, "utf8") -
      Buffer.byteLength(raw.optimizedContent, "utf8");
    expect(rawSavings).toBeGreaterThan(0);

    const optimized = await evaluateToolResult(
      smallLog,
      { contentType: "log", strategy: "log-compaction" },
      defaultConfig({ storage: store, minSavingsBytes: 0 }),
    );
    expect(optimized.status).toBe("optimized");
    if (optimized.status === "optimized") {
      expect(optimized.deliveredBytes).toBeGreaterThan(
        Buffer.byteLength(optimized.optimizedContent, "utf8"),
      );
      expect(optimized.bytesSaved).toBeLessThan(rawSavings);
    }

    // A threshold satisfied by the strategy output alone must not be accepted
    // when the notice pushes the delivered result below it.
    const rejected = await evaluateToolResult(
      smallLog,
      { contentType: "log", strategy: "log-compaction" },
      defaultConfig({ storage: store, minSavingsBytes: rawSavings }),
    );
    expect(rejected.status).toBe("skipped");
    if (rejected.status === "skipped") {
      expect(rejected.skipReason).toBe("below-savings-threshold");
    }
  });

  it("skips without work when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const evaluation = await evaluateToolResult(
      prettyJson(),
      { contentType: "json", strategy: "json-compaction" },
      defaultConfig(),
      controller.signal,
    );
    expect(evaluation.status).toBe("skipped");
    if (evaluation.status === "skipped") {
      expect(evaluation.skipReason).toBe("cancelled");
    }
  });
});
