/**
 * Content-free dashboard event journal.
 *
 * Multiple independently started processes (`skimroom wrap claude/codex/gemini`,
 * `skimroom proxy start`) may each emit events into one append-only JSONL file
 * so a separately started `skimroom dashboard` can observe activity across all
 * of them. The journal is deliberately a sibling of the existing durable
 * content store directory (`SKIMROOM_STORAGE_DIR`/`--storage-dir`) rather than
 * a new, separately configured default location: Skimroom has exactly one
 * existing "explicit, user-chosen persistent directory" concept, and this
 * reuses it instead of inventing a second one.
 *
 * Every field here is derived only from the proxy's existing content-free
 * `ProxyRequestRecord` (see `proxy/types.ts`): no prompt, response, tool
 * output, function argument, header, or credential ever reaches this module.
 * Writers never block or throw into the request path; failures are swallowed
 * and degrade silently, exactly like the rest of Skimroom's observability.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  ProxyRequestRecord,
  ProxyTransformationRecord,
  ToolResultTransformationStrategy,
} from "../proxy/types.js";

/** Journal file name, written as a sibling of the durable store's index.json. */
export const DASHBOARD_EVENTS_FILE = "dashboard-events.jsonl";

/** Maximum retained events; the journal is truncated to the newest half past this. */
export const MAX_JOURNAL_EVENTS = 5_000;

/** Supported agent identities an event can be attributed to. */
export type DashboardAgentId = "claude" | "codex" | "gemini" | undefined;

/** High-level outcome of one proxied request, content-free by construction. */
export type DashboardEventOutcome = "observed" | "optimized" | "skipped" | "failed";

/** One content-free activity record persisted to the journal. */
export interface DashboardEvent {
  readonly ts: string;
  readonly provider: string;
  readonly agentId?: DashboardAgentId;
  readonly sessionId: string;
  readonly endpoint: string;
  readonly method: string;
  readonly requestStatus: ProxyRequestRecord["requestStatus"];
  readonly responseStatus?: number;
  readonly streaming: boolean;
  readonly durationMs: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly optimizationMode: ProxyRequestRecord["optimizationMode"];
  readonly outcome: DashboardEventOutcome;
  readonly strategy?: ToolResultTransformationStrategy;
  readonly bytesSaved?: number;
  readonly skipReason?: string;
  readonly errorCategory?: string;
}

interface TransformationSummary {
  readonly optimized: number;
  readonly skipped: number;
  readonly bytesSaved: number;
  readonly strategy: ToolResultTransformationStrategy | undefined;
  readonly skipReason: string | undefined;
}

function summarizeTransformation(
  record: ProxyTransformationRecord | undefined,
): TransformationSummary {
  if (record === undefined) {
    return {
      optimized: 0,
      skipped: 0,
      bytesSaved: 0,
      strategy: undefined,
      skipReason: undefined,
    };
  }
  const optimized =
    record.kind === "tool-results"
      ? record.optimizedToolResults
      : record.kind === "function-outputs"
        ? record.optimizedFunctionOutputs + (record.optimizedCustomToolOutputs ?? 0)
        : record.optimizedFunctionResponses;
  let strategy: ToolResultTransformationStrategy | undefined;
  let skipReason: string | undefined;
  let skipped = 0;
  for (const outcome of record.outcomes) {
    if (outcome.status === "optimized" && strategy === undefined) {
      strategy = outcome.strategy;
    }
    if (outcome.status === "skipped") {
      skipped += 1;
      skipReason ??= outcome.skipReason;
    }
  }
  return {
    optimized,
    skipped,
    bytesSaved: record.bytesSaved ?? 0,
    strategy,
    skipReason,
  };
}

/** Builds a content-free {@link DashboardEvent} from a proxy observability record. */
export function toDashboardEvent(
  record: ProxyRequestRecord,
  context: { readonly agentId?: DashboardAgentId; readonly sessionId: string },
): DashboardEvent {
  const summary = summarizeTransformation(record.transformation);
  const outcome: DashboardEventOutcome =
    record.requestStatus !== "completed"
      ? "failed"
      : summary.optimized > 0
        ? "optimized"
        : summary.skipped > 0
          ? "skipped"
          : "observed";
  return {
    ts: record.startedAt,
    provider: record.provider,
    agentId: context.agentId,
    sessionId: context.sessionId,
    endpoint: record.endpoint,
    method: record.method,
    requestStatus: record.requestStatus,
    streaming: record.streaming,
    durationMs: record.durationMs,
    requestBytes: record.requestBytes,
    responseBytes: record.responseBytes,
    optimizationMode: record.optimizationMode,
    outcome,
    ...(record.responseStatus === undefined
      ? {}
      : { responseStatus: record.responseStatus }),
    ...(summary.strategy === undefined ? {} : { strategy: summary.strategy }),
    ...(summary.optimized > 0 ? { bytesSaved: summary.bytesSaved } : {}),
    ...(summary.skipReason === undefined ? {} : { skipReason: summary.skipReason }),
    ...(record.errorCategory === undefined
      ? {}
      : { errorCategory: record.errorCategory }),
  };
}

function isDashboardEvent(value: unknown): value is DashboardEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["ts"] === "string" &&
    typeof record["provider"] === "string" &&
    typeof record["sessionId"] === "string" &&
    typeof record["endpoint"] === "string" &&
    typeof record["method"] === "string" &&
    typeof record["requestStatus"] === "string" &&
    typeof record["streaming"] === "boolean" &&
    typeof record["durationMs"] === "number" &&
    typeof record["requestBytes"] === "number" &&
    typeof record["responseBytes"] === "number" &&
    typeof record["optimizationMode"] === "string" &&
    typeof record["outcome"] === "string"
  );
}

/**
 * Appends one event to the journal at `directory`/`dashboard-events.jsonl`,
 * creating the directory if needed. Never throws: callers must not let
 * telemetry persistence affect request forwarding. Periodically (every write
 * past the cap) truncates to the newest half of {@link MAX_JOURNAL_EVENTS} so
 * the journal never grows unbounded.
 */
export async function appendDashboardEvent(
  directory: string,
  event: DashboardEvent,
): Promise<void> {
  try {
    await mkdir(directory, { recursive: true });
    const path = join(directory, DASHBOARD_EVENTS_FILE);
    await appendFile(path, `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await maybeRotate(path);
  } catch {
    // Telemetry persistence must never affect request forwarding.
  }
}

let rotationInFlight = false;

/**
 * Known limitation: `rotationInFlight` only guards against two rotations
 * racing inside this one process. Rotation itself is read-all -> write-tmp
 * -> rename, with no cross-process lock, so two separate `wrap` sessions
 * rotating at nearly the same moment -- or one rotating while another
 * appends a new line -- can have the later rename silently overwrite the
 * other's work, losing one or more recent events. This never corrupts the
 * file (each line is still well-formed JSON) and is bounded to roughly the
 * cap boundary, so it was accepted rather than adding real cross-process
 * locking to a best-effort telemetry journal.
 */
async function maybeRotate(path: string): Promise<void> {
  if (rotationInFlight) {
    return;
  }
  rotationInFlight = true;
  try {
    const events = await readDashboardEvents(path);
    if (events.length <= MAX_JOURNAL_EVENTS) {
      return;
    }
    const kept = events.slice(-Math.floor(MAX_JOURNAL_EVENTS / 2));
    const tmpPath = `${path}.tmp-${String(process.pid)}`;
    await writeFile(tmpPath, kept.map((event) => `${JSON.stringify(event)}\n`).join(""), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tmpPath, path);
  } catch {
    // Best effort; an oversized journal is a size concern, not a correctness one.
  } finally {
    rotationInFlight = false;
  }
}

/**
 * Reads every well-formed event from the journal file at `path` (a full file
 * path, not a directory). Malformed or truncated lines (for example a
 * partially written final line from a process killed mid-write) are skipped
 * rather than failing the whole read.
 */
export async function readDashboardEvents(path: string): Promise<DashboardEvent[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const events: DashboardEvent[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (isDashboardEvent(parsed)) {
      events.push(parsed);
    }
  }
  return events;
}

/** Resolves the full journal file path for a configured storage directory. */
export function dashboardEventsPath(storageDirectory: string): string {
  return join(storageDirectory, DASHBOARD_EVENTS_FILE);
}
