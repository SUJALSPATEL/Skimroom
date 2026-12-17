/**
 * Content-free, in-memory request observability.
 *
 * Nothing here inspects or retains request bodies, response bodies, headers,
 * or credentials. Callers decide whether to enable collection and may attach a
 * callback to forward records into their own logging pipeline.
 */
import { ProxyConfigurationError } from "./errors.js";
import type { ProxyObservabilityOptions, ProxyRequestRecord } from "./types.js";

export interface ProxyObservability {
  readonly enabled: boolean;
  readonly maxRecords: number;
  record(record: ProxyRequestRecord): void;
  records(): readonly ProxyRequestRecord[];
  clear(): void;
}

const DEFAULT_MAX_RECORDS = 1000;

function resolveObservabilityOptions(options: ProxyObservabilityOptions): {
  readonly enabled: boolean;
  readonly maxRecords: number;
  readonly onRecord?: (record: ProxyRequestRecord) => void;
} {
  const enabled = options.enabled ?? true;
  if (typeof enabled !== "boolean") {
    throw new ProxyConfigurationError(
      "invalid-observability",
      "observability.enabled must be a boolean",
    );
  }
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
  if (!Number.isSafeInteger(maxRecords) || maxRecords <= 0) {
    throw new ProxyConfigurationError(
      "invalid-observability",
      "observability.maxRecords must be a positive integer",
    );
  }
  if (options.onRecord !== undefined && typeof options.onRecord !== "function") {
    throw new ProxyConfigurationError(
      "invalid-observability",
      "observability.onRecord must be a function",
    );
  }
  return {
    enabled,
    maxRecords,
    ...(options.onRecord === undefined ? {} : { onRecord: options.onRecord }),
  };
}

/** Creates a bounded in-memory observability collector. */
export function createProxyObservability(
  options: ProxyObservabilityOptions = {},
): ProxyObservability {
  const resolved = resolveObservabilityOptions(options);
  const buffer: ProxyRequestRecord[] = [];

  return {
    enabled: resolved.enabled,
    maxRecords: resolved.maxRecords,
    record(record) {
      if (!resolved.enabled) {
        return;
      }
      const stored: ProxyRequestRecord = Object.freeze({
        ...record,
        optimizationCandidates: Object.freeze([...record.optimizationCandidates]),
      });
      buffer.push(stored);
      if (buffer.length > resolved.maxRecords) {
        buffer.shift();
      }
      if (resolved.onRecord !== undefined) {
        try {
          resolved.onRecord(stored);
        } catch {
          // Observer failures must never affect request forwarding.
        }
      }
    },
    records() {
      return [...buffer];
    },
    clear() {
      buffer.length = 0;
    },
  };
}
