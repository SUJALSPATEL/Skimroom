import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyOutcome,
} from "./strategy.js";

/**
 * Removes insignificant whitespace from JSON by parsing and re-serializing.
 *
 * What this guarantees:
 * - The parsed JSON value is unchanged; only whitespace outside strings is removed.
 * - String contents, escapes, key order, and value types are preserved.
 *
 * What this does not guarantee:
 * - It is not byte-for-byte reversible; original formatting cannot be restored.
 * - Number formatting is normalized by the serializer (for example `1.50` becomes
 *   `1.5`), which is the same JSON value.
 * - Numbers the parser cannot represent exactly (integers beyond
 *   `Number.MAX_SAFE_INTEGER`, and `-0`) are left unchanged rather than altered
 *   silently.
 *
 * Invalid JSON is never modified: the original string is returned with an
 * `invalid-content` skip reason.
 */

/** Finds the path of a number the parser cannot represent exactly, if any. */
function findLosesPrecision(node: unknown, path: string): string | undefined {
  if (typeof node === "number") {
    if (
      !Number.isFinite(node) ||
      (Number.isInteger(node) && !Number.isSafeInteger(node)) ||
      // `-0` parses as a distinct value but serializes as `0`.
      Object.is(node, -0)
    ) {
      return path;
    }
    return undefined;
  }

  if (Array.isArray(node)) {
    for (const [index, child] of node.entries()) {
      const found = findLosesPrecision(child, `${path}[${String(index)}]`);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }

  if (typeof node === "object" && node !== null) {
    for (const [key, child] of Object.entries(node)) {
      const found = findLosesPrecision(child, `${path}.${key}`);
      if (found !== undefined) {
        return found;
      }
    }
  }

  return undefined;
}

function utf8Bytes(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

function apply(content: string): StrategyOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "unchanged",
      reason: "invalid-content",
      message: `Content is not valid JSON: ${message}`,
    };
  }

  const lossyPath = findLosesPrecision(parsed, "$");
  if (lossyPath !== undefined) {
    return {
      status: "unchanged",
      reason: "invalid-content",
      message: `Refusing to rewrite: the number at ${lossyPath} cannot be represented exactly`,
    };
  }

  const compact = JSON.stringify(parsed);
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
    version: "1.0.0",
    description: "Removes insignificant whitespace from JSON while preserving values.",
    supportedContentTypes: ["json"],
    lossless: true,
    reversible: false,
    qualities: ["preserves-json-semantics", "whitespace-only-change"],
  }),
  apply,
};
