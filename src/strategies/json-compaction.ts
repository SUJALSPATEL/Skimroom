import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyOutcome,
} from "./strategy.js";

/**
 * Removes insignificant whitespace from JSON without rewriting any token.
 *
 * What this guarantees:
 * - The output is the input with only the four JSON whitespace characters (space,
 *   tab, line feed, carriage return) outside strings removed. Every other
 *   character is copied verbatim, so number spellings (`1.10`, `-0`, `1e-400`,
 *   integers of any size), string escapes, duplicate keys, and key order survive.
 *
 * What this does not guarantee:
 * - It is not byte-for-byte reversible; original formatting cannot be restored.
 *
 * `JSON.parse` is used only to validate; its result is discarded. Invalid JSON is
 * never modified: the original string is returned with an `invalid-content` skip
 * reason.
 */

const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

function isJsonWhitespace(code: number): boolean {
  return code === SPACE || code === LINE_FEED || code === CARRIAGE_RETURN || code === TAB;
}

/** Index just past the string token that opens at `start`. */
function endOfString(json: string, start: number): number {
  let index = start + 1;
  while (index < json.length) {
    const code = json.charCodeAt(index);
    if (code === QUOTE) {
      return index + 1;
    }
    // An escape is a backslash plus at least one character that cannot end the string.
    index += code === BACKSLASH ? 2 : 1;
  }
  return json.length;
}

/** Drops whitespace outside strings. `json` must already be known to be valid. */
function removeInsignificantWhitespace(json: string): string {
  const kept: string[] = [];
  let keptFrom = 0;
  let index = 0;
  while (index < json.length) {
    const code = json.charCodeAt(index);
    if (code === QUOTE) {
      index = endOfString(json, index);
    } else if (isJsonWhitespace(code)) {
      kept.push(json.slice(keptFrom, index));
      do {
        index += 1;
      } while (isJsonWhitespace(json.charCodeAt(index)));
      keptFrom = index;
    } else {
      index += 1;
    }
  }
  kept.push(json.slice(keptFrom));
  return kept.join("");
}

function utf8Bytes(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

function apply(content: string): StrategyOutcome {
  try {
    JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "unchanged",
      reason: "invalid-content",
      message: `Content is not valid JSON: ${message}`,
    };
  }

  const compact = removeInsignificantWhitespace(content);
  const before = utf8Bytes(content);
  const after = utf8Bytes(compact);

  if (after >= before) {
    return {
      status: "unchanged",
      reason: "no-optimization-benefit",
      message: "Compacted form is not smaller than the input",
    };
  }

  return {
    status: "optimized",
    content: compact,
    notes: [`Removed ${String(before - after)} bytes of insignificant whitespace`],
  };
}

export const jsonCompactionStrategy: OptimizationStrategy = {
  metadata: defineStrategy({
    name: "json-compaction",
    version: "1.1.0",
    description:
      "Removes insignificant whitespace from JSON while preserving every token verbatim.",
    supportedContentTypes: ["json"],
    lossless: true,
    reversible: false,
    qualities: ["preserves-json-semantics", "whitespace-only-change"],
  }),
  apply,
};
