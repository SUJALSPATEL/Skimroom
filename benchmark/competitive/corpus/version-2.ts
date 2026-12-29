/**
 * Corpus version 2: additions only. Version 1 stays as it was frozen.
 *
 * - Five terminal items again, with nothing but the summary totals corrected.
 *   Version 1 counted skipped and ignored tests as passed; real runners count them
 *   separately.
 * - The numbered listings again in the unpadded `1<TAB>code` form that current
 *   clients send. Every listing of version 1 pads its numbers to six columns.
 */
import { buildCorpus, freezeItems, type CorpusItem, type FrozenItem } from "./index.js";

export const VERSION_2_DATE = "2026-12-29";

/** Version 2 item id to the version 1 item it corrects. */
export const CORRECTED: Readonly<Record<string, string>> = Object.fromEntries(
  ["cargo-test", "jest-pass", "jest-mixed", "pytest-quiet", "pytest-verbose-large"].map(
    (name) => [`terminal/${name}@2`, `terminal/${name}`],
  ),
);

/** Version 2 item id to the padded version 1 listing it is made from. */
export const UNPADDED: Readonly<Record<string, string>> = Object.fromEntries(
  ["read-typescript", "read-python", "read-go", "read-typescript-range"].map((name) => [
    `coding/${name}-unpadded@2`,
    `coding/${name}`,
  ]),
);

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/** Moves skipped tests out of the passed total. Changes the summary line only. */
export function correctTotals(output: string): string {
  const skippedInDots = [...output.matchAll(/^tests\/\S+\.py ([.Fs]+) /gm)].reduce(
    (sum, match) => sum + count(match[1] ?? "", /s/g),
    0,
  );
  const jest = count(output, /^ {4}○ skipped /gm);
  const pytest = count(output, / SKIPPED \(/g) + skippedInDots;
  const cargo = count(output, /^test \S+ \.\.\. ignored$/gm);
  return output
    .replace(
      /^(Tests: {7}(?:\d+ failed, )?)(\d+) passed/m,
      (line, head: string, passed: string) =>
        jest === 0
          ? line
          : `${head}${String(jest)} skipped, ${String(Number(passed) - jest)} passed`,
    )
    .replace(
      /^(=+ (?:\d+ failed, )?)(\d+) passed in/m,
      (line, head: string, passed: string) =>
        pytest === 0
          ? line
          : `${head}${String(Number(passed) - pytest)} passed, ${String(pytest)} skipped in`,
    )
    .replace(
      /^(test result: \w+\. )(\d+)( passed; \d+ failed; )0 ignored/m,
      (_, head: string, passed: string, middle: string) =>
        `${head}${String(Number(passed) - cargo)}${middle}${String(cargo)} ignored`,
    );
}

export const unpad = (listing: string): string => listing.replace(/^ +(\d+\t)/gm, "$1");

/** The same item with one rewritten tool output, everything else byte for byte. */
function derive(
  source: CorpusItem | undefined,
  id: string,
  change: (text: string) => string,
): CorpusItem {
  const original = source?.texts[0];
  if (source === undefined || original === undefined)
    throw new Error(`No version 1 item for ${id}`);
  const changed = change(original);
  if (changed === original) throw new Error(`${id} does not differ from version 1`);
  const inner = (text: string): string => JSON.stringify(text).slice(1, -1);
  return {
    ...source,
    id,
    texts: [changed],
    requests: source.requests.map((body) =>
      body.split(inner(original)).join(inner(changed)),
    ),
  };
}

export function buildVersion2Additions(
  items: readonly CorpusItem[] = buildCorpus(),
): CorpusItem[] {
  const find = (id: string): CorpusItem | undefined =>
    items.find((item) => item.id === id);
  return [
    ...Object.entries(CORRECTED).map(([id, source]) =>
      derive(find(source), id, correctTotals),
    ),
    ...Object.entries(UNPADDED).map(([id, source]) => derive(find(source), id, unpad)),
  ];
}

export interface FrozenVersion2 {
  readonly corpus: string;
  readonly date: string;
  readonly reason: string;
  readonly replaces: Readonly<Record<string, string>>;
  readonly items: readonly FrozenItem[];
}

export function describeVersion2(additions: readonly CorpusItem[]): FrozenVersion2 {
  return {
    corpus: "skimroom-tuning-v2",
    date: VERSION_2_DATE,
    reason:
      "Version 1 counts skipped and ignored tests as passed in the summary line of five terminal items; real runners count them separately. Found after a strategy had been measured, so results are reported on both versions. Only those totals differ. The coding *-unpadded items are an extra set: version 1 pads every numbered listing. All other items are shared with version 1, including shapes and sessions whose test summaries have the same defect.",
    replaces: CORRECTED,
    items: freezeItems(additions),
  };
}
