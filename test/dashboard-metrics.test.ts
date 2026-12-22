import { describe, expect, it } from "vitest";

import {
  computeOverviewMetrics,
  computeTimeSeries,
  filterByRange,
} from "../src/dashboard/metrics.js";
import type { DashboardEvent } from "../src/dashboard/events.js";

function event(overrides: Partial<DashboardEvent> = {}): DashboardEvent {
  return {
    ts: new Date().toISOString(),
    provider: "anthropic",
    sessionId: "s1",
    endpoint: "/v1/messages",
    method: "POST",
    requestStatus: "completed",
    streaming: false,
    durationMs: 10,
    requestBytes: 1000,
    responseBytes: 500,
    optimizationMode: "observe-only",
    outcome: "observed",
    ...overrides,
  };
}

describe("filterByRange", () => {
  it("keeps only events within the requested window", () => {
    const now = Date.now();
    const events = [
      event({ ts: new Date(now - 30 * 60 * 1000).toISOString() }), // 30 min ago
      event({ ts: new Date(now - 2 * 60 * 60 * 1000).toISOString() }), // 2 hours ago
    ];
    expect(filterByRange(events, "1h", now)).toHaveLength(1);
    expect(filterByRange(events, "24h", now)).toHaveLength(2);
  });

  it("returns every event for 'all'", () => {
    const events = [event(), event()];
    expect(filterByRange(events, "all")).toHaveLength(2);
  });
});

describe("computeOverviewMetrics", () => {
  it("returns zeroed metrics for no events, with no NaN or divide-by-zero", () => {
    const metrics = computeOverviewMetrics([]);
    expect(metrics.totalRequests).toBe(0);
    expect(metrics.savingsRatio).toBeUndefined();
    expect(metrics.activeSessions).toEqual([]);
  });

  it("counts outcomes into the correct buckets without double-counting", () => {
    const events = [
      event({ outcome: "observed" }),
      event({
        outcome: "optimized",
        strategy: "json-compaction",
        bytesSaved: 300,
        requestBytes: 1000,
      }),
      event({ outcome: "skipped", skipReason: "storage-unavailable" }),
      event({ outcome: "failed", errorCategory: "upstream-unavailable" }),
    ];
    const metrics = computeOverviewMetrics(events);
    expect(metrics.totalRequests).toBe(4);
    expect(metrics.observedCount).toBe(1);
    expect(metrics.optimizedCount).toBe(1);
    expect(metrics.skippedCount).toBe(1);
    expect(metrics.failedCount).toBe(1);
    expect(metrics.bytesSaved).toBe(300);
  });

  it("computes savings ratio only from optimized requests' input bytes", () => {
    const events = [
      event({ outcome: "observed", requestBytes: 5000 }),
      event({
        outcome: "optimized",
        requestBytes: 1000,
        bytesSaved: 500,
        strategy: "json-compaction",
      }),
    ];
    const metrics = computeOverviewMetrics(events);
    expect(metrics.savingsRatio).toBeCloseTo(0.5);
  });

  it("tracks distinct active sessions and per-provider counts", () => {
    const events = [
      event({ sessionId: "a", provider: "anthropic" }),
      event({ sessionId: "a", provider: "anthropic" }),
      event({ sessionId: "b", provider: "openai" }),
    ];
    const metrics = computeOverviewMetrics(events);
    expect([...metrics.activeSessions].sort()).toEqual(["a", "b"]);
    expect(metrics.requestsByProvider).toEqual({ anthropic: 2, openai: 1 });
  });

  it("tallies strategy usage only for optimized events", () => {
    const events = [
      event({ outcome: "optimized", strategy: "json-compaction", bytesSaved: 1 }),
      event({ outcome: "optimized", strategy: "log-compaction", bytesSaved: 1 }),
      event({ outcome: "skipped", strategy: "log-compaction" }),
    ];
    const metrics = computeOverviewMetrics(events);
    expect(metrics.strategyUsage).toEqual({ "json-compaction": 1, "log-compaction": 1 });
  });
});

describe("computeTimeSeries", () => {
  it("returns an empty array for no events", () => {
    expect(computeTimeSeries([], 60_000)).toEqual([]);
  });

  it("buckets events by time and aggregates requests/optimized/bytesSaved", () => {
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const events = [
      event({ ts: new Date(base).toISOString(), outcome: "optimized", bytesSaved: 100 }),
      event({ ts: new Date(base + 30_000).toISOString(), outcome: "observed" }),
      event({
        ts: new Date(base + 120_000).toISOString(),
        outcome: "optimized",
        bytesSaved: 50,
      }),
    ];
    const buckets = computeTimeSeries(events, 60_000);
    expect(buckets).toHaveLength(2);
    expect(buckets[0]).toMatchObject({ requests: 2, optimized: 1, bytesSaved: 100 });
    expect(buckets[1]).toMatchObject({ requests: 1, optimized: 1, bytesSaved: 50 });
  });
});
