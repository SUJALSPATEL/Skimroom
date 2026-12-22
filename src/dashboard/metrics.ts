/**
 * Aggregates content-free dashboard events into the metrics the dashboard
 * UI renders. Pure functions over already-loaded event arrays; no I/O here.
 */
import type { DashboardEvent } from "./events.js";

/** Supported overview time ranges. */
export type DashboardTimeRange = "1h" | "24h" | "7d" | "all";

const RANGE_MS: Record<Exclude<DashboardTimeRange, "all">, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

/** Filters events to those within `range` of `now`. */
export function filterByRange(
  events: readonly DashboardEvent[],
  range: DashboardTimeRange,
  now: number = Date.now(),
): DashboardEvent[] {
  if (range === "all") {
    return [...events];
  }
  const cutoff = now - RANGE_MS[range];
  return events.filter((event) => new Date(event.ts).getTime() >= cutoff);
}

/** Overview summary metrics derived from a set of events. */
export interface OverviewMetrics {
  readonly totalRequests: number;
  readonly requestsByProvider: Readonly<Record<string, number>>;
  readonly optimizedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly observedCount: number;
  readonly inputBytes: number;
  readonly outputBytes: number;
  readonly bytesSaved: number;
  /** `bytesSaved / inputBytes` across optimized requests only, or `undefined` if none. */
  readonly savingsRatio: number | undefined;
  readonly strategyUsage: Readonly<Record<string, number>>;
  readonly activeSessions: readonly string[];
}

/** Computes {@link OverviewMetrics} from a bounded event set. */
export function computeOverviewMetrics(
  events: readonly DashboardEvent[],
): OverviewMetrics {
  const requestsByProvider: Record<string, number> = {};
  const strategyUsage: Record<string, number> = {};
  const sessions = new Set<string>();
  let optimizedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let observedCount = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  let bytesSaved = 0;
  let optimizedInputBytes = 0;

  for (const event of events) {
    requestsByProvider[event.provider] = (requestsByProvider[event.provider] ?? 0) + 1;
    sessions.add(event.sessionId);
    inputBytes += event.requestBytes;
    outputBytes += event.responseBytes;
    switch (event.outcome) {
      case "optimized":
        optimizedCount += 1;
        bytesSaved += event.bytesSaved ?? 0;
        optimizedInputBytes += event.requestBytes;
        if (event.strategy !== undefined) {
          strategyUsage[event.strategy] = (strategyUsage[event.strategy] ?? 0) + 1;
        }
        break;
      case "skipped":
        skippedCount += 1;
        break;
      case "failed":
        failedCount += 1;
        break;
      case "observed":
        observedCount += 1;
        break;
    }
  }

  return {
    totalRequests: events.length,
    requestsByProvider,
    optimizedCount,
    skippedCount,
    failedCount,
    observedCount,
    inputBytes,
    outputBytes,
    bytesSaved,
    savingsRatio: optimizedInputBytes > 0 ? bytesSaved / optimizedInputBytes : undefined,
    strategyUsage,
    activeSessions: [...sessions],
  };
}

/** One bucket of a time-series. */
export interface TimeSeriesBucket {
  readonly bucketStart: string;
  readonly requests: number;
  readonly optimized: number;
  readonly bytesSaved: number;
}

/**
 * Buckets events into fixed-width time windows for charting. `bucketMs`
 * defaults to a width that yields roughly 24-48 buckets across `range`.
 */
export function computeTimeSeries(
  events: readonly DashboardEvent[],
  bucketMs: number,
): TimeSeriesBucket[] {
  if (events.length === 0) {
    return [];
  }
  const buckets = new Map<number, TimeSeriesBucket>();
  for (const event of events) {
    const t = new Date(event.ts).getTime();
    if (!Number.isFinite(t)) {
      continue;
    }
    const bucketKey = Math.floor(t / bucketMs) * bucketMs;
    const existing = buckets.get(bucketKey);
    const optimized = event.outcome === "optimized" ? 1 : 0;
    const saved = event.bytesSaved ?? 0;
    if (existing === undefined) {
      buckets.set(bucketKey, {
        bucketStart: new Date(bucketKey).toISOString(),
        requests: 1,
        optimized,
        bytesSaved: saved,
      });
    } else {
      buckets.set(bucketKey, {
        bucketStart: existing.bucketStart,
        requests: existing.requests + 1,
        optimized: existing.optimized + optimized,
        bytesSaved: existing.bytesSaved + saved,
      });
    }
  }
  return [...buckets.values()].sort((a, b) => a.bucketStart.localeCompare(b.bucketStart));
}

/** Default bucket width (ms) for a given time range, tuned for a readable chart. */
export function defaultBucketMs(range: DashboardTimeRange): number {
  switch (range) {
    case "1h":
      return 5 * 60 * 1000;
    case "24h":
      return 60 * 60 * 1000;
    case "7d":
      return 6 * 60 * 60 * 1000;
    case "all":
      return 24 * 60 * 60 * 1000;
  }
}
