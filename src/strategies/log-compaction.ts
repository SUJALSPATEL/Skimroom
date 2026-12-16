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
 * - Lines are compared after masking volatile tokens (UUIDs, hex addresses,
 *   numbers) so a busy loop that differs only in ids or timings is recognised
 *   as one repeated event.
 * - A run of at least `minRun` (default 3) matching lines is replaced by its
 *   first line, a one-line marker carrying the repetition count, and its last
 *   line. Keeping the first and last preserves the temporal extent of the run
 *   and its boundary values.
 * - Lines that signal diagnostics — errors, warnings, panics, tracebacks,
 *   stack frames — are never collapsed, and break runs around them.
 * - The emitted text is lossy, so the strategy declares `requiresStorage` and
 *   retains the exact input before returning. The output ends with a line
 *   naming the retained reference; nothing is silently lost.
 * - If collapsing would not make the content smaller (common for short logs
 *   where the marker and reference cost more than they save), the content is
 *   left unchanged and nothing is retained.
 */

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /0x[0-9a-f]+/gi;
const NUMBER = /\d+(?:\.\d+)?/g;

const MARKER_PREFIX = "[skimroom:";

/** Lines carrying diagnostic weight are preserved verbatim. */
const DIAGNOSTIC =
  /\b(?:error|errors|fatal|panic|critical|emerg|alert|traceback|exception|failed|failure|warn|warning|assert)\b/i;
const STACK_FRAME = /^\s+(?:at\s|File\s+"|\.\.\.)/;

const DEFAULT_MIN_RUN = 3;

/** Placeholder with the same length as a real reference, for pre-measuring. */
const REFERENCE_PLACEHOLDER = `skimroom://v1/${"0".repeat(64)}`;

const utf8 = (value: string): number => Buffer.byteLength(value, "utf8");

/** Masks values that vary between otherwise identical log lines. */
function mask(line: string): string {
  return line.replace(UUID, "<uuid>").replace(HEX, "<hex>").replace(NUMBER, "<n>");
}

function isDiagnostic(line: string): boolean {
  return DIAGNOSTIC.test(line) || STACK_FRAME.test(line);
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
  const out: string[] = [];
  let omitted = 0;

  let i = 0;
  while (i < lines.length) {
    const current = lines[i] ?? "";
    const template = mask(current);
    let j = i;
    while (j + 1 < lines.length) {
      const next = lines[j + 1] ?? "";
      if (mask(next) !== template || isDiagnostic(next) || isMarker(next)) {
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
      version: "1.0.0",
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
