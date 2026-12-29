/**
 * A lossless JSON reader for the evaluator: number spellings, key order, and
 * duplicate keys survive, unlike with `JSON.parse`. It is written independently
 * of the strategies it judges.
 */
export type JsonNode =
  | {
      readonly kind: "object";
      readonly entries: readonly (readonly [string, JsonNode])[];
    }
  | { readonly kind: "array"; readonly items: readonly JsonNode[] }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly lexeme: string }
  | { readonly kind: "literal"; readonly value: string };

export type JsonPath = readonly (string | number)[];

const WHITESPACE = /[ \t\r\n]*/y;
const SCALAR = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const STRING = /"(?:[^"\\]|\\.)*"/y;

/** Parses `text`, or returns undefined when it is not one valid JSON value. */
export function parseJsonTree(text: string): JsonNode | undefined {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  let at = 0;
  const take = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(text)?.[0] ?? "";
    at += found.length;
    return found;
  };
  const value = (): JsonNode => {
    take(WHITESPACE);
    const first = text[at];
    if (first === '"') {
      return { kind: "string", value: JSON.parse(take(STRING)) as string };
    }
    if (first !== "{" && first !== "[") {
      const lexeme = take(SCALAR);
      return /^[tfn]/.test(lexeme)
        ? { kind: "literal", value: lexeme }
        : { kind: "number", lexeme };
    }
    const close = first === "{" ? "}" : "]";
    const entries: [string, JsonNode][] = [];
    const items: JsonNode[] = [];
    at += 1;
    take(WHITESPACE);
    while (text[at] !== close) {
      if (first === "{") {
        const key = JSON.parse(take(STRING)) as string;
        take(WHITESPACE);
        at += 1; // colon
        entries.push([key, value()]);
      } else {
        items.push(value());
      }
      take(WHITESPACE);
      if (text[at] === ",") {
        at += 1;
        take(WHITESPACE);
      }
    }
    at += 1;
    return first === "{" ? { kind: "object", entries } : { kind: "array", items };
  };
  return value();
}

const canonicalCache = new WeakMap<JsonNode, string>();

/**
 * One string per distinct document. Every token counts, and the order of records; the
 * order of the members of an object does not, except between duplicates of one key.
 */
export function canonical(node: JsonNode): string {
  const cached = canonicalCache.get(node);
  if (cached !== undefined) {
    return cached;
  }
  let text: string;
  switch (node.kind) {
    case "object":
      text = `{${[...node.entries]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
        .join(",")}}`;
      break;
    case "array":
      text = `[${node.items.map(canonical).join(",")}]`;
      break;
    case "string":
      text = JSON.stringify(node.value);
      break;
    case "number":
      text = node.lexeme;
      break;
    case "literal":
      text = node.value;
  }
  canonicalCache.set(node, text);
  return text;
}

/** All values stored under `key`; more than one when the key is duplicated. */
export function valuesOf(node: JsonNode | undefined, key: string): JsonNode[] {
  return node?.kind === "object"
    ? node.entries.filter(([name]) => name === key).map(([, child]) => child)
    : [];
}

/** Follows `path`; a duplicated key resolves to its last value, as in JSON.parse. */
export function nodeAt(node: JsonNode | undefined, path: JsonPath): JsonNode | undefined {
  let current = node;
  for (const step of path) {
    if (typeof step === "number") {
      current = current?.kind === "array" ? current.items[step] : undefined;
    } else {
      current = valuesOf(current, step).at(-1);
    }
  }
  return current;
}

/** Calls `visit` for every node, parents first. */
export function walk(
  node: JsonNode,
  visit: (node: JsonNode, path: JsonPath) => void,
  path: JsonPath = [],
): void {
  visit(node, path);
  if (node.kind === "array") {
    node.items.forEach((child, index) => {
      walk(child, visit, [...path, index]);
    });
  } else if (node.kind === "object") {
    for (const [key, child] of node.entries) {
      walk(child, visit, [...path, key]);
    }
  }
}
