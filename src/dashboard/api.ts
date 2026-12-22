/**
 * Typed handlers for the dashboard's local HTTP API (`/api/v1/*`). Pure
 * request -> response-body functions; the HTTP transport (binding, routing,
 * header/origin checks) lives in `server.ts`. No handler here ever returns
 * prompt/response/tool-output content, credentials, or raw file paths beyond
 * the single configured storage directory the user already chose.
 */
import { DurableContentStore } from "../storage/durable-content-store.js";
import type { ContentStore } from "../storage/content-store.js";
import { computeIntegrationStatuses } from "./integrations.js";
import {
  computeOverviewMetrics,
  computeTimeSeries,
  defaultBucketMs,
  filterByRange,
  type DashboardTimeRange,
} from "./metrics.js";
import {
  dashboardEventsPath,
  readDashboardEvents,
  type DashboardEvent,
} from "./events.js";
import { readReferencePage, readStorageSummary } from "./storage-summary.js";

const VALID_RANGES: readonly DashboardTimeRange[] = ["1h", "24h", "7d", "all"];

function isValidRange(value: string): value is DashboardTimeRange {
  return (VALID_RANGES as readonly string[]).includes(value);
}

/** Context shared across dashboard API handlers. */
export interface DashboardApiContext {
  readonly storageDirectory?: string;
  /** Overridable for tests; defaults to a real DurableContentStore when a directory is configured. */
  readonly store?: ContentStore;
  readonly startedAt: number;
}

let cachedEvents:
  { readonly events: DashboardEvent[]; readonly loadedAt: number } | undefined;
const EVENTS_CACHE_MS = 2_000;

async function loadEvents(context: DashboardApiContext): Promise<DashboardEvent[]> {
  if (context.storageDirectory === undefined) {
    return [];
  }
  const now = Date.now();
  if (cachedEvents !== undefined && now - cachedEvents.loadedAt < EVENTS_CACHE_MS) {
    return cachedEvents.events;
  }
  const events = await readDashboardEvents(dashboardEventsPath(context.storageDirectory));
  cachedEvents = { events, loadedAt: now };
  return events;
}

function resolveStore(context: DashboardApiContext): ContentStore | undefined {
  if (context.store !== undefined) {
    return context.store;
  }
  if (context.storageDirectory === undefined) {
    return undefined;
  }
  return new DurableContentStore({ directory: context.storageDirectory });
}

export interface ApiResult {
  readonly status: number;
  readonly body: unknown;
}

function ok(body: unknown): ApiResult {
  return { status: 200, body };
}

function badRequest(message: string): ApiResult {
  return { status: 400, body: { error: { message } } };
}

/** `GET /api/v1/health` */
export function getHealth(context: DashboardApiContext): ApiResult {
  return ok({
    status: "ok",
    uptimeMs: Date.now() - context.startedAt,
    eventsConfigured: context.storageDirectory !== undefined,
  });
}

/** `GET /api/v1/overview?range=1h|24h|7d|all` */
export async function getOverview(
  context: DashboardApiContext,
  query: URLSearchParams,
): Promise<ApiResult> {
  const rangeParam = query.get("range") ?? "24h";
  if (!isValidRange(rangeParam)) {
    return badRequest(`range must be one of ${VALID_RANGES.join(", ")}`);
  }
  const events = await loadEvents(context);
  const scoped = filterByRange(events, rangeParam);
  const metrics = computeOverviewMetrics(scoped);
  const referencePage = await readReferencePage(resolveStore(context), { limit: 1 });
  return ok({
    range: rangeParam,
    metrics,
    eventsConfigured: context.storageDirectory !== undefined,
    retainedReferenceCountKnown:
      referencePage.entries.length > 0 || referencePage.hasMore,
  });
}

/** `GET /api/v1/timeseries?range=1h|24h|7d|all` */
export async function getTimeSeries(
  context: DashboardApiContext,
  query: URLSearchParams,
): Promise<ApiResult> {
  const rangeParam = query.get("range") ?? "24h";
  if (!isValidRange(rangeParam)) {
    return badRequest(`range must be one of ${VALID_RANGES.join(", ")}`);
  }
  const events = await loadEvents(context);
  const scoped = filterByRange(events, rangeParam);
  const buckets = computeTimeSeries(scoped, defaultBucketMs(rangeParam));
  return ok({ range: rangeParam, buckets });
}

const MAX_ACTIVITY_LIMIT = 200;

/** `GET /api/v1/activity?limit=&offset=&provider=&strategy=&outcome=` */
export async function getActivity(
  context: DashboardApiContext,
  query: URLSearchParams,
): Promise<ApiResult> {
  const limitRaw = query.get("limit");
  const offsetRaw = query.get("offset");
  const limit = limitRaw === null ? 50 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ACTIVITY_LIMIT) {
    return badRequest(
      `limit must be an integer between 1 and ${String(MAX_ACTIVITY_LIMIT)}`,
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return badRequest("offset must be a non-negative integer");
  }
  const provider = query.get("provider") ?? undefined;
  const strategy = query.get("strategy") ?? undefined;
  const outcome = query.get("outcome") ?? undefined;

  const events = await loadEvents(context);
  let filtered = events;
  if (provider !== undefined) {
    filtered = filtered.filter((event) => event.provider === provider);
  }
  if (strategy !== undefined) {
    filtered = filtered.filter((event) => event.strategy === strategy);
  }
  if (outcome !== undefined) {
    filtered = filtered.filter((event) => event.outcome === outcome);
  }
  filtered = [...filtered].sort((a, b) => b.ts.localeCompare(a.ts));
  const page = filtered.slice(offset, offset + limit);
  return ok({
    entries: page,
    total: filtered.length,
    hasMore: offset + limit < filtered.length,
  });
}

/** `GET /api/v1/integrations` */
export function getIntegrations(): ApiResult {
  return ok({ integrations: computeIntegrationStatuses() });
}

/** `GET /api/v1/storage` */
export async function getStorage(context: DashboardApiContext): Promise<ApiResult> {
  const summary = await readStorageSummary(
    resolveStore(context),
    "durable-filesystem",
    context.storageDirectory,
  );
  return ok({ storage: summary });
}

const MAX_REFERENCE_LIMIT = 200;

/** `GET /api/v1/storage/references?limit=&offset=` */
export async function getStorageReferences(
  context: DashboardApiContext,
  query: URLSearchParams,
): Promise<ApiResult> {
  const limitRaw = query.get("limit");
  const offsetRaw = query.get("offset");
  const limit = limitRaw === null ? 50 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REFERENCE_LIMIT) {
    return badRequest(
      `limit must be an integer between 1 and ${String(MAX_REFERENCE_LIMIT)}`,
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    return badRequest("offset must be a non-negative integer");
  }
  const page = await readReferencePage(resolveStore(context), { limit, offset });
  return ok(page);
}

/** Resets the in-process events cache. Test-only. */
export function resetDashboardApiCacheForTests(): void {
  cachedEvents = undefined;
}
