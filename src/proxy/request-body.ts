/**
 * Reading and editing JSON request bodies without re-serializing them.
 *
 * Provider transformers inspect a parsed copy of the request, but parsing and
 * re-serializing the whole body would drop duplicate keys, reorder integer-like
 * keys, and respell or round numbers in fields Skimroom never meant to touch.
 * Replacements are therefore spliced into the original bytes: everything outside
 * the replaced string tokens is forwarded byte-for-byte.
 */

/** Object keys and array indexes leading from the body's root to one value. */
export type JsonPath = readonly (string | number)[];

/** Replaces the string value at `path` with `value`. */
export interface JsonStringEdit {
  readonly path: JsonPath;
  readonly value: string;
}

interface EditNode {
  readonly children: Map<string | number, EditNode>;
  replacement?: string;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

// JSON's structural characters are all ASCII, and no byte of a multi-byte UTF-8
// sequence is in the ASCII range, so scanning bytes is equivalent to scanning text.
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const COMMA = 0x2c;
const OPEN_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const CLOSE_BRACKET = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;

/**
 * Parses a request body for inspection.
 *
 * @throws when the body is not valid UTF-8 or not valid JSON. Decoding is strict
 * because a lenient decoder would replace malformed bytes inside a tool output.
 */
export function parseRequestBody(body: Buffer): unknown {
  // `ignoreBOM: true` keeps a byte order mark in the text, so JSON.parse rejects it.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return JSON.parse(decoder.decode(body)) as unknown;
}

function skipWhitespace(json: Buffer, start: number): number {
  let index = start;
  for (;;) {
    const byte = json[index];
    if (
      byte !== SPACE &&
      byte !== LINE_FEED &&
      byte !== CARRIAGE_RETURN &&
      byte !== TAB
    ) {
      return index;
    }
    index += 1;
  }
}

/** Index just past the string token that opens at `start`. */
function skipString(json: Buffer, start: number): number {
  let quote = json.indexOf(QUOTE, start + 1);
  while (quote !== -1) {
    // The quote ends the string unless an odd run of backslashes escapes it.
    let runStart = quote;
    while (json[runStart - 1] === BACKSLASH) {
      runStart -= 1;
    }
    if ((quote - runStart) % 2 === 0) {
      return quote + 1;
    }
    quote = json.indexOf(QUOTE, quote + 1);
  }
  return json.length;
}

function isDelimiter(byte: number | undefined): boolean {
  return (
    byte === COMMA ||
    byte === CLOSE_BRACKET ||
    byte === CLOSE_BRACE ||
    byte === SPACE ||
    byte === LINE_FEED ||
    byte === CARRIAGE_RETURN ||
    byte === TAB
  );
}

/** Index just past the value at `start`. Iterative, so nesting depth is unbounded. */
function skipValue(json: Buffer, start: number): number {
  let depth = 0;
  let index = start;
  while (index < json.length) {
    const byte = json[index];
    if (byte === QUOTE) {
      index = skipString(json, index);
    } else if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
      depth += 1;
      index += 1;
    } else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) {
      depth -= 1;
      index += 1;
    } else if (depth > 0) {
      index += 1;
    } else {
      while (index < json.length && !isDelimiter(json[index])) {
        index += 1;
      }
    }
    if (depth === 0) {
      return index;
    }
  }
  return index;
}

/**
 * Finds the string tokens that `node` edits within the value at `start`.
 * Recursion follows the edit paths only, never the depth of the document.
 */
function locate(
  json: Buffer,
  start: number,
  node: EditNode,
): { readonly end: number; readonly splices: readonly Splice[] } {
  const opening = json[start];
  if (node.replacement !== undefined || node.children.size === 0) {
    const end = skipValue(json, start);
    return {
      end,
      splices:
        opening === QUOTE && node.replacement !== undefined
          ? [{ start, end, replacement: node.replacement }]
          : [],
    };
  }
  if (opening !== OPEN_BRACE && opening !== OPEN_BRACKET) {
    return { end: skipValue(json, start), splices: [] };
  }

  const isObject = opening === OPEN_BRACE;
  const closing = isObject ? CLOSE_BRACE : CLOSE_BRACKET;
  // Keyed so that a repeated key replaces the earlier match: JSON.parse, which
  // produced the inspected value, also keeps the last occurrence.
  const found = new Map<string | number, readonly Splice[]>();
  let position = 0;
  let index = skipWhitespace(json, start + 1);
  while (index < json.length && json[index] !== closing) {
    let key: string | number = position;
    if (isObject) {
      const keyEnd = skipString(json, index);
      key = JSON.parse(json.toString("utf8", index, keyEnd)) as string;
      index = skipWhitespace(json, skipWhitespace(json, keyEnd) + 1);
    }
    const child = node.children.get(key);
    if (child === undefined) {
      index = skipValue(json, index);
    } else {
      const result = locate(json, index, child);
      found.set(key, result.splices);
      index = result.end;
    }
    index = skipWhitespace(json, index);
    if (json[index] === COMMA) {
      index = skipWhitespace(json, index + 1);
    }
    position += 1;
  }
  return { end: index + 1, splices: [...found.values()].flat() };
}

function buildEditTree(edits: readonly JsonStringEdit[]): EditNode {
  const root: EditNode = { children: new Map() };
  for (const edit of edits) {
    let node = root;
    for (const segment of edit.path) {
      let child = node.children.get(segment);
      if (child === undefined) {
        child = { children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.replacement = edit.value;
  }
  return root;
}

/**
 * Returns `body` with the string token at each edit's path replaced and every
 * other byte unchanged. `body` must have been accepted by `parseRequestBody`, and
 * each path must address a string in that parsed value.
 *
 * @throws when an edit cannot be located, so callers can forward the original.
 */
export function replaceJsonStrings(
  body: Buffer,
  edits: readonly JsonStringEdit[],
): Buffer {
  const { splices } = locate(body, skipWhitespace(body, 0), buildEditTree(edits));
  if (splices.length !== edits.length) {
    throw new Error("Could not locate every edited string in the request body");
  }
  const chunks: Buffer[] = [];
  let copiedTo = 0;
  for (const splice of [...splices].sort((a, b) => a.start - b.start)) {
    chunks.push(
      body.subarray(copiedTo, splice.start),
      // JSON.stringify escapes lone surrogates, which UTF-8 cannot encode.
      Buffer.from(JSON.stringify(splice.replacement), "utf8"),
    );
    copiedTo = splice.end;
  }
  chunks.push(body.subarray(copiedTo));
  return Buffer.concat(chunks);
}
