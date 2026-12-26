/**
 * Test-only JSON text tools, deliberately independent of the scanners in `src`:
 * a regex tokenizer used as an oracle, and a seeded generator of raw JSON text.
 */

const JSON_TOKEN =
  /"(?:[^"\\]+|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\],:]|[ \t\r\n]+/gy;

/** The tokens of `json`, verbatim and in order, without whitespace between them. */
export function jsonTokens(json: string): string[] {
  const all = json.match(JSON_TOKEN) ?? [];
  if (all.join("") !== json) {
    throw new Error("The oracle tokenizer did not cover the whole input");
  }
  return all.filter((token) => !/^[ \t\r\n]/.test(token));
}

/** `json` with only the whitespace between tokens removed. */
export function withoutInsignificantWhitespace(json: string): string {
  return jsonTokens(json).join("");
}

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const SCALARS = [
  "0",
  "-0",
  "-0.0",
  "1.10",
  "1e-400",
  "-1E+400",
  "2.50e+07",
  "9007199254740993",
  "-123456789012345678901234567890",
  "0.1000000000000000055511151231257827",
  "true",
  "false",
  "null",
] as const;

const STRING_PIECES = [
  "a",
  "  ",
  "{ [ , : ] }",
  "日本語",
  "👋🏽",
  "\u2028",
  "\u00a0",
  "\ufeff",
  String.raw`\"`,
  String.raw`\\`,
  String.raw`\/`,
  String.raw`\n`,
  String.raw`\t`,
  String.raw`\u0020`,
  String.raw`\u00E9`,
  String.raw`\ud800`,
  String.raw`\uDC00`,
] as const;

const KEYS = ['"a"', '"b"', '"2"', '"1"', '"__proto__"', '""', String.raw`"\u0061"`];
const GAPS = ["", "", " ", "\n  ", "\t", "\r\n", " \t\r\n "] as const;

/** Raw text of a random JSON value: hostile tokens, repeated keys, random gaps. */
export function randomJsonText(random: () => number, depth = 4): string {
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)];
    if (item === undefined) {
      throw new Error("cannot pick from an empty list");
    }
    return item;
  };
  const times = (limit: number): undefined[] =>
    Array.from({ length: Math.floor(random() * (limit + 1)) });
  const gap = (): string => pick(GAPS);
  const text = (): string =>
    `"${times(6)
      .map(() => pick(STRING_PIECES))
      .join("")}"`;

  const value = (level: number): string => {
    const kind = random();
    if (level === 0 || kind < 0.25) {
      return pick(SCALARS);
    }
    if (kind < 0.45) {
      return text();
    }
    const isObject = kind < 0.75;
    const members = times(5).map(() => {
      const key = isObject
        ? `${random() < 0.7 ? pick(KEYS) : text()}${gap()}:${gap()}`
        : "";
      return `${gap()}${key}${value(level - 1)}${gap()}`;
    });
    const body = members.length === 0 ? gap() : members.join(",");
    return isObject ? `{${body}}` : `[${body}]`;
  };
  return `${gap()}${value(depth)}${gap()}`;
}
