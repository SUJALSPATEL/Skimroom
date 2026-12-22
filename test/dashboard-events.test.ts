import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendDashboardEvent,
  dashboardEventsPath,
  MAX_JOURNAL_EVENTS,
  readDashboardEvents,
  toDashboardEvent,
  type DashboardEvent,
} from "../src/dashboard/events.js";
import type { ProxyRequestRecord } from "../src/proxy/types.js";

const directories: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skimroom-dashboard-events-"));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function baseRecord(overrides: Partial<ProxyRequestRecord> = {}): ProxyRequestRecord {
  return {
    requestId: "req_1",
    provider: "anthropic",
    method: "POST",
    endpoint: "/v1/messages",
    supportedEndpoint: true,
    requestStatus: "completed",
    requestBytes: 100,
    responseBytes: 50,
    durationMs: 10,
    streaming: false,
    optimizationMode: "observe-only",
    transformed: false,
    optimizationCandidates: [],
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("toDashboardEvent", () => {
  it("never includes prompt, response, or credential content; only content-free fields", () => {
    const event = toDashboardEvent(baseRecord(), { agentId: "claude", sessionId: "s1" });
    const keys = Object.keys(event);
    expect(keys).not.toContain("content");
    expect(keys).not.toContain("body");
    expect(keys).not.toContain("headers");
    expect(keys).not.toContain("prompt");
  });

  it("classifies a completed request with no transformation as observed", () => {
    const event = toDashboardEvent(baseRecord(), { sessionId: "s1" });
    expect(event.outcome).toBe("observed");
  });

  it("classifies a failed request as failed, never optimized", () => {
    const event = toDashboardEvent(
      baseRecord({ requestStatus: "failed", errorCategory: "upstream-unavailable" }),
      { sessionId: "s1" },
    );
    expect(event.outcome).toBe("failed");
    expect(event.errorCategory).toBe("upstream-unavailable");
  });

  it("only counts an optimized outcome when a transformation actually optimized something", () => {
    const observeOnlyCandidate = toDashboardEvent(
      baseRecord({ optimizationCandidates: ["tool_result"] }),
      { sessionId: "s1" },
    );
    expect(observeOnlyCandidate.outcome).toBe("observed");

    const transformed = toDashboardEvent(
      baseRecord({
        transformed: true,
        transformation: {
          kind: "tool-results",
          examinedToolResults: 1,
          ineligibleToolResults: {
            failed: 0,
            nonStringContent: 0,
            unsupported: 0,
            belowMinInputBytes: 0,
            alreadyOptimized: 0,
          },
          eligibleToolResults: 1,
          optimizedToolResults: 1,
          outcomes: [
            {
              messageIndex: 0,
              blockIndex: 0,
              status: "optimized",
              strategy: "json-compaction",
              originalBytes: 1000,
              bytesSaved: 500,
            },
          ],
          outcomesTruncated: false,
          durationMs: 1,
          bytesSaved: 500,
        },
      }),
      { sessionId: "s1" },
    );
    expect(transformed.outcome).toBe("optimized");
    expect(transformed.strategy).toBe("json-compaction");
    expect(transformed.bytesSaved).toBe(500);
  });

  it("reports a skipped outcome with the skip reason when eligible but not optimized", () => {
    const event = toDashboardEvent(
      baseRecord({
        transformation: {
          kind: "function-outputs",
          examinedFunctionOutputs: 1,
          ineligibleFunctionOutputs: {
            arrayOutput: 0,
            missingOutput: 0,
            nonStringOutput: 0,
            unsupported: 0,
            belowMinInputBytes: 0,
            alreadyOptimized: 0,
          },
          eligibleFunctionOutputs: 1,
          optimizedFunctionOutputs: 0,
          outcomes: [
            {
              itemIndex: 0,
              status: "skipped",
              strategy: "log-compaction",
              originalBytes: 2000,
              skipReason: "storage-unavailable",
            },
          ],
          outcomesTruncated: false,
          durationMs: 1,
        },
      }),
      { sessionId: "s1" },
    );
    expect(event.outcome).toBe("skipped");
    expect(event.skipReason).toBe("storage-unavailable");
  });
});

describe("dashboard event journal persistence", () => {
  it("appends and reads back events", async () => {
    const dir = makeDir();
    const event = toDashboardEvent(baseRecord(), { sessionId: "s1" });
    await appendDashboardEvent(dir, event);
    const read = await readDashboardEvents(dashboardEventsPath(dir));
    expect(read).toHaveLength(1);
    expect(read[0]).toEqual(event);
  });

  it("never throws when the directory cannot be created", async () => {
    // A path with a NUL byte is always invalid.
    await expect(
      appendDashboardEvent(
        "invalid\0path",
        toDashboardEvent(baseRecord(), { sessionId: "s1" }),
      ),
    ).resolves.toBeUndefined();
  });

  it("returns an empty array instead of throwing when the journal file is missing", async () => {
    const dir = makeDir();
    const events = await readDashboardEvents(dashboardEventsPath(dir));
    expect(events).toEqual([]);
  });

  it("skips malformed or truncated lines without failing the whole read", async () => {
    const dir = makeDir();
    const path = dashboardEventsPath(dir);
    const good = toDashboardEvent(baseRecord(), { sessionId: "s1" });
    writeFileSync(
      path,
      [
        JSON.stringify(good),
        "{not valid json",
        JSON.stringify({ missingFields: true }),
        "",
      ].join("\n"),
      "utf8",
    );
    const events = await readDashboardEvents(path);
    expect(events).toEqual([good]);
  });

  it("bounds journal growth by truncating to the newest half past the cap", async () => {
    const dir = makeDir();
    const path = dashboardEventsPath(dir);
    const lines: string[] = [];
    for (let i = 0; i < MAX_JOURNAL_EVENTS + 50; i += 1) {
      const event: DashboardEvent = toDashboardEvent(
        baseRecord({ requestId: `req_${String(i)}` }),
        { sessionId: `s${String(i)}` },
      );
      lines.push(JSON.stringify(event));
    }
    writeFileSync(path, lines.join("\n") + "\n", "utf8");
    await appendDashboardEvent(
      dir,
      toDashboardEvent(baseRecord(), { sessionId: "final" }),
    );
    const events = await readDashboardEvents(path);
    expect(events.length).toBeLessThanOrEqual(MAX_JOURNAL_EVENTS);
    expect(events[events.length - 1]?.sessionId).toBe("final");
  });
});
