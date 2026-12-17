import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyContext,
  type StrategyOutcome,
} from "./strategy.js";

/**
 * Collapses runs of structurally identical log lines while keeping the
 * information that matters for debugging, and retains the untouched original
 * so every omitted line stays retrievable.
 *
 * Behaviour:
 * - Only *consecutive* lines are considered, so ordering is never rearranged.
 * - Lines are compared after a conservative, format-aware normalization that
 *   masks only tokens in explicitly volatile fields: log timestamps, timing
 *   fields (`latency`, `took`, `duration`, ...), explicitly ephemeral
 *   correlation identifiers (`trace_id`, `request_id`, ...), and memory
 *   addresses in address fields. Semantically important values such as HTTP
 *   statuses, exit codes, severity values, counters, and diagnostic identifiers
 *   are never masked, so lines that differ in those values are never treated
 *   as equivalent. When equivalence cannot be established safely, the original
 *   line is retained.
 * - A run of at least `minRun` (default 3) matching lines is replaced by its
 *   first line, a one-line marker carrying the repetition count, and its last
 *   line. Keeping the first and last preserves the temporal extent of the run
 *   and its boundary values.
 * - Lines that signal diagnostics — errors, warnings, panics, tracebacks,
 *   stack frames, named exception classes, failure statuses or non-zero exit
 *   codes — are never collapsed, and break runs around them.
 * - The emitted text is lossy, so the strategy declares `requiresStorage` and
 *   retains the exact input before returning. The output ends with a line
 *   naming the retained reference; nothing is silently lost.
 * - If collapsing would not make the content smaller (common for short logs
 *   where the marker and reference cost more than they save), the content is
 *   left unchanged and nothing is retained.
 */

const MARKER_PREFIX = "[skimroom:";

/** Lines carrying diagnostic weight are preserved verbatim. */
const DIAGNOSTIC =
  /\b(?:error|errors|fatal|panic|critical|emerg|alert|traceback|exception|failed|failure|warn|warning|assert)\b/i;
/**
 * Named exception classes such as `TypeError:`, `AssertionError:`, or
 * `NullPointerException`, which are diagnostic even when the message itself
 * contains none of the diagnostic words above.
 */
const EXCEPTION_CLASS = /\b[A-Z][A-Za-z0-9_]*(?:Error|Exception)\b/;
/**
 * Stack frame lines across common runtimes: JavaScript/Java/C# `at ...`,
 * Python `File "...`, continued frames `...`, `Caused by:`, Ruby
 * `from path:line:in`, and Go `goroutine N [` headers and `path:line +0x...`
 * frames.
 */
const STACK_FRAME =
  /^\s*(?:at\s|File\s+"|\.\.\.|Caused by:|from\s+\S+:\d+:in\s|\S+:\d+\s+\+0x[0-9a-f]+$)|\bgoroutine\s+\d+\s*\[/i;
/**
 * Failure status in key/value form, including quoted JSON keys and values
 * (`"status":500`, `"status":"503"`).
 */
const FAILURE_STATUS =
  /\b(?:status|status[_-]?code|http[_-]?status)\b["']?\s*[:=]\s*["']?[45]\d{2}\b/i;
const FAILURE_HTTP_LINE = /\bHTTP\/\d(?:\.\d)?\s+[45]\d{2}\b/i;
/**
 * Non-zero exit code. `exit`, an optional `code`/`status` word (possibly with
 * a `_`/`-`/whitespace separator), a separator, and a code starting with 1-9.
 * Quoted JSON keys and values (`"exit_code":1`) are handled as well. A zero
 * exit code is not a failure; a code starting with `0` (`04`) is not matched.
 */
const FAILURE_EXIT =
  /\bexit(?:(?:\s+|[_-])?(?:code|status))?["']?(?:\s+(?:[:=]\s*)?|[:=]\s*)["']?[1-9]\d*\b/i;

/** Timestamp forms that occur as log prefixes or in timestamp fields. */
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const TIME_ONLY = /^\d{2}:\d{2}:\d{2}(?:[.,]\d+)?$/;
/** Epoch seconds (10 digits) or epoch milliseconds (13 digits). */
const EPOCH = /^(?:\d{10}|\d{13})$/;

/** Standard log prefix timestamp, optionally wrapped in brackets. */
const LEADING_TIMESTAMP =
  /^(\s*\[?)(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)(\]?)/;
const LEADING_TIME_ONLY = /^(\s*\[?)(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)(\]?)/;

/**
 * Field assignment in common log formats: `key=value`, `key: value`,
 * `"key":"value"`, and quoted values. Group 1 is the boundary, group 2 the
 * key quote, group 3 the key, group 4 the separator, group 5 the value quote,
 * group 6 the raw value, and group 7 the closing value quote. Closing brackets
 * are not boundaries, so brackets inside a message value cannot start a field
 * match. Opening braces are excluded from value captures so fields in nested
 * JSON objects are still reached; other brackets stay in the value so the
 * complete token is validated before masking.
 */
const FIELD =
  /(^|[\s,;{[(])(["']?)(@?[A-Za-z_][A-Za-z0-9_.-]*)\2(\s*[:=]\s*)(["']?)([^\s,;'"{}]+)(\5)/g;

/** Keys whose value is a timestamp, not payload data. */
const TIMESTAMP_KEYS = new Set([
  "ts",
  "time",
  "timestamp",
  "datetime",
  "date",
  "event_time",
  "logged_at",
  "created_at",
  "@timestamp",
]);

/** Keys whose value is a measured duration and varies between equivalent events. */
const TIMING_KEYS = new Set([
  "latency",
  "latency_ms",
  "duration",
  "duration_ms",
  "elapsed",
  "elapsed_ms",
  "took",
  "took_ms",
  "time_ms",
  "response_time",
  "response_time_ms",
  "processing_time",
  "processing_time_ms",
  "cost_ms",
]);

/** Keys whose value identifies one occurrence rather than the event's meaning. */
const EPHEMERAL_ID_KEYS = new Set([
  "trace_id",
  "traceid",
  "trace.id",
  "request_id",
  "requestid",
  "request.id",
  "req_id",
  "reqid",
  "span_id",
  "spanid",
  "span.id",
  "session_id",
  "sessionid",
  "session.id",
  "correlation_id",
  "correlationid",
  "correlation.id",
]);

/** Keys whose value is a process memory address. */
const ADDRESS_KEYS = new Set(["addr", "address", "ptr", "pointer"]);

const DURATION_VALUE = /^\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h)?$/;
const UUID_OR_HEX_VALUE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,})$/i;
const HEX_ADDRESS_VALUE = /^0x[0-9a-f]+$/i;

const DEFAULT_MIN_RUN = 3;

/** Placeholder with the same length as a real reference, for pre-measuring. */
const REFERENCE_PLACEHOLDER = `skimroom://v1/${"0".repeat(64)}`;

const utf8 = (value: string): number => Buffer.byteLength(value, "utf8");

function maskedFieldValue(key: string, rawValue: string): string {
  const normalizedKey = key.toLowerCase();

  if (TIMESTAMP_KEYS.has(normalizedKey)) {
    if (
      ISO_TIMESTAMP.test(rawValue) ||
      TIME_ONLY.test(rawValue) ||
      EPOCH.test(rawValue)
    ) {
      return "<timestamp>";
    }
    return rawValue;
  }

  if (TIMING_KEYS.has(normalizedKey) && DURATION_VALUE.test(rawValue)) {
    return "<duration>";
  }

  if (EPHEMERAL_ID_KEYS.has(normalizedKey) && UUID_OR_HEX_VALUE.test(rawValue)) {
    return "<id>";
  }

  if (ADDRESS_KEYS.has(normalizedKey) && HEX_ADDRESS_VALUE.test(rawValue)) {
    return "<address>";
  }

  return rawValue;
}

/**
 * Normalizes only explicitly volatile portions of a log line.
 *
 * Unknown fields and unrecognized value shapes are left exactly as written, so
 * two lines are treated as equivalent only when every remaining token matches.
 */
function normalize(line: string): string {
  let normalized = line.replace(LEADING_TIMESTAMP, "$1<timestamp>$3");
  if (normalized === line) {
    normalized = line.replace(LEADING_TIME_ONLY, "$1<time>$3");
  }

  normalized = normalized.replace(
    FIELD,
    (
      match,
      boundary: string,
      keyQuote: string,
      key: string,
      separator: string,
      valueQuote: string,
      rawValue: string,
      closingQuote: string,
    ) => {
      const masked = maskedFieldValue(key, rawValue);
      if (masked === rawValue) {
        return match;
      }
      return `${boundary}${keyQuote}${key}${keyQuote}${separator}${valueQuote}${masked}${closingQuote}`;
    },
  );

  return normalized;
}

function isDiagnostic(line: string): boolean {
  return (
    DIAGNOSTIC.test(line) ||
    EXCEPTION_CLASS.test(line) ||
    STACK_FRAME.test(line) ||
    FAILURE_STATUS.test(line) ||
    FAILURE_HTTP_LINE.test(line) ||
    FAILURE_EXIT.test(line)
  );
}

function isMarker(line: string): boolean {
  return line.startsWith(MARKER_PREFIX);
}

function marker(removed: number, length: number): string {
  return `${MARKER_PREFIX} ${String(removed)} of ${String(length)} identical lines omitted]`;
}

/** Final line naming the retained original. */
function footer(reference: string): string {
  return `${MARKER_PREFIX} full original retained at ${reference}]`;
}

interface CollapseResult {
  readonly lines: string[];
  /** Number of lines omitted across all collapsed runs. */
  readonly omitted: number;
}

/**
 * Builds the collapsed lines. The caller appends the footer naming the
 * retained original once the reference exists; the footer is kept separate so
 * a reference is never substituted into text that came from the input.
 */
function collapse(content: string, minRun: number): CollapseResult {
  const lines = content.split(/\r?\n/);
  const normalized = lines.map(normalize);
  const out: string[] = [];
  let omitted = 0;

  let i = 0;
  while (i < lines.length) {
    const current = lines[i] ?? "";
    const template = normalized[i] ?? "";
    let j = i;
    while (j + 1 < lines.length) {
      const next = lines[j + 1] ?? "";
      if (normalized[j + 1] !== template || isDiagnostic(next) || isMarker(next)) {
        break;
      }
      j += 1;
    }

    const length = j - i + 1;
    // Keep first and last, so only runs longer than two omit anything.
    if (length >= Math.max(minRun, 3) && !isDiagnostic(current) && !isMarker(current)) {
      const removed = length - 2;
      out.push(current);
      out.push(marker(removed, length));
      out.push(lines[j] ?? "");
      omitted += removed;
    } else {
      for (let k = i; k <= j; k += 1) {
        out.push(lines[k] ?? "");
      }
    }

    i = j + 1;
  }

  return { lines: out, omitted };
}

async function apply(
  content: string,
  minRun: number,
  context: StrategyContext,
): Promise<StrategyOutcome> {
  const { lines, omitted } = collapse(content, minRun);

  if (omitted === 0) {
    return {
      status: "unchanged",
      reason: "no-optimization-benefit",
      message: "No runs of structurally identical lines to collapse",
    };
  }

  // The footer is measured with a fixed-length placeholder so the byte size
  // matches the final output, then built again with the real reference.
  const withPlaceholder = [...lines, footer(REFERENCE_PLACEHOLDER)].join("\n");
  if (utf8(withPlaceholder) >= utf8(content)) {
    return {
      status: "unchanged",
      reason: "no-optimization-benefit",
      message: "Collapsed form is not smaller than the input",
    };
  }

  // Retain the exact input before returning, so the omitted lines remain
  // recoverable. The reference goes only into the footer, never into the
  // collapsed lines, which may already contain such a value.
  const reference = await context.retain(content);
  const optimized = [...lines, footer(reference)].join("\n");
  const saved = utf8(content) - utf8(optimized);

  return {
    status: "optimized",
    content: optimized,
    notes: [
      `Omitted ${String(omitted)} repeated line(s)`,
      `Removed ${String(saved)} bytes; original retained and retrievable`,
    ],
  };
}

/** Creates the log-compaction strategy. */
export function createLogCompactionStrategy(
  options: { minRun?: number } = {},
): OptimizationStrategy {
  const minRun = options.minRun ?? DEFAULT_MIN_RUN;
  return {
    metadata: defineStrategy({
      name: "log-compaction",
      version: "1.2.0",
      description:
        "Collapses consecutive structurally identical log lines, retaining the original.",
      supportedContentTypes: ["log"],
      lossless: false,
      reversible: true,
      requiresStorage: true,
      qualities: ["recoverable-via-reference"],
    }),
    apply: (content, context) => apply(content, minRun, context),
  };
}

export const logCompactionStrategy: OptimizationStrategy = createLogCompactionStrategy();
