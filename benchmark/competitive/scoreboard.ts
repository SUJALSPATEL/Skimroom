/** Renders the result files as one compact markdown page. */
import type { ClassTotals, ItemResult } from "./measure.js";
import { CORRECTED, UNPADDED } from "./corpus/version-2.js";
import { FIDELITY_CLASSES } from "./fidelity.js";

export interface ModeResult {
  readonly mode: string;
  readonly corpus: string;
  readonly harnessCommit: string;
  readonly harnessDirty: boolean;
  readonly date: string;
  readonly machine: string;
  readonly tokenizer: string;
  readonly tool: Readonly<Record<string, unknown>>;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly excluded: readonly { readonly id: string; readonly reason: string }[];
  readonly items: readonly ItemResult[];
}

const NOTHING: ClassTotals = { outputs: 0, before: 0, after: 0 };
const ZERO = {
  byFidelity: { lossless: NOTHING, reversible: NOTHING, lossy: NOTHING },
  noticeTokens: 0,
  otherTokensAdded: 0,
  markerOnlyOutputs: 0,
  missingWords: 0,
  diagnosticLines: 0,
  diagnosticLinesKept: 0,
  latencyMs: 0,
  failures: [],
};

/** Leaves out what is zero, so that the committed result files stay small. */
export function packItem(item: ItemResult): object {
  const { byFidelity, ...rest } = item;
  const used = Object.entries(byFidelity).filter(([, totals]) => totals.outputs > 0);
  const kept = Object.entries(rest).filter(
    ([, value]) => value !== 0 && !(Array.isArray(value) && value.length === 0),
  );
  return {
    ...Object.fromEntries(kept),
    ...(used.length === 0 ? {} : { byFidelity: Object.fromEntries(used) }),
  };
}

export function unpackItem(item: ItemResult): ItemResult {
  return { ...ZERO, ...item, byFidelity: { ...ZERO.byFidelity, ...item.byFidelity } };
}

type Row = readonly [string, (item: ItemResult) => boolean];

const addition = (item: ItemResult): boolean => item.id.endsWith("@2");

/** Rows of the comparison. Every item of corpus version 1 belongs to exactly one. */
export const WORKLOADS: readonly Row[] = [
  [
    "JSON, pretty",
    (item) =>
      item.category === "json" && /pretty|config|duplicate|rows|tricky/.test(item.id),
  ],
  [
    "JSON, minified and NDJSON",
    (item) =>
      item.category === "json" && !/pretty|config|duplicate|rows|tricky/.test(item.id),
  ],
  [
    "Terminal output, corpus v1",
    (item) => item.category === "terminal" && !addition(item),
  ],
  ["Coding", (item) => item.category === "coding" && !addition(item)],
  ["Search results", (item) => item.category === "search"],
  ["JSON + logs, with repeats", (item) => item.id.startsWith("shapes/json-logs-repeats")],
  ["JSON + logs, no repeats", (item) => item.id.startsWith("shapes/json-logs-unique")],
  [
    "Other agent shapes",
    (item) => item.category === "shapes" && !item.id.startsWith("shapes/json-logs"),
  ],
  ["Coding sessions", (item) => item.id.startsWith("sessions/coding")],
  ["Operations sessions", (item) => item.id.startsWith("sessions/operations")],
];

/** Rows that overlap with the ones above: corrected and additional items of version 2. */
export const VERSION_2_ROWS: readonly Row[] = [
  [
    "Terminal output, corpus v2",
    (item) => item.category === "terminal" && !Object.values(CORRECTED).includes(item.id),
  ],
  [
    "Listings, padded (part of Coding)",
    (item) => Object.values(UNPADDED).includes(item.id),
  ],
  ["Listings, unpadded (extra set in v2)", (item) => item.id in UNPADDED],
];

const sum = (values: readonly number[]): number =>
  values.reduce((total, value) => total + value, 0);
const percent = (part: number, whole: number): string =>
  whole === 0 ? "n/a" : `${((part / whole) * 100).toFixed(1)}%`;
const median = (values: readonly number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const megabytes = (value: unknown): string =>
  typeof value === "number" ? `${(value / 1e6).toFixed(0)} MB` : "n/a";

const describe = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  return [
    `| ${head.join(" | ")} |`,
    `| ${head.map((_, index) => (index === 0 ? "---" : "---:")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function reduction(
  items: readonly ItemResult[],
  field: "visibleTokens" | "serializedTokens" | "toolOutputTokens",
): string {
  const before = sum(items.map((item) => item[field].before));
  return percent(before - sum(items.map((item) => item[field].after)), before);
}

/** Saved share of all tool-output tokens, one number per fidelity class. */
function classes(items: readonly ItemResult[]): string {
  const before = sum(items.map((item) => item.toolOutputTokens.before));
  const saved = (totals: ClassTotals): number => totals.before - totals.after;
  return FIDELITY_CLASSES.map((fidelity) =>
    percent(sum(items.map((item) => saved(item.byFidelity[fidelity]))), before).replace(
      "%",
      "",
    ),
  ).join(" / ");
}

export function renderScoreboard(results: readonly ModeResult[]): string {
  const shown = results.filter((result) => result.mode !== "none");
  const first = shown[0] ?? results[0];
  if (first === undefined) return "No results.\n";
  const byWorkload = (cell: (items: readonly ItemResult[]) => string): string =>
    table(
      ["Workload (items)", ...shown.map((result) => result.mode)],
      [...WORKLOADS, ...VERSION_2_ROWS].map(([name, matches]) => [
        `${name} (${String(first.items.filter(matches).length)})`,
        ...shown.map((result) => {
          const items = result.items.filter(matches);
          return items.length === 0 ? "-" : cell(items);
        }),
      ]),
    );
  const sessions = first.items
    .filter((item) => item.simulatedCache !== undefined)
    .map((item) => item.id);
  const simulated = (policy: "prefix" | "breakpoint"): string =>
    table(
      ["Session", ...results.map((result) => result.mode)],
      sessions.map((id) => [
        id.replace("sessions/", ""),
        ...results.map((result) => {
          const session = result.items.find((item) => item.id === id)?.simulatedCache?.[
            policy
          ];
          return session === undefined
            ? "-"
            : `$${session.costUsd.toFixed(4)} (${[session.uncached, session.cacheWrite, session.cacheRead].map((count) => (count / 1000).toFixed(1)).join("/")}k)`;
        }),
      ]),
    );
  const failures = shown.flatMap((result) =>
    result.items.flatMap((item) =>
      item.failures.map((failure) => `- ${result.mode}, ${item.id}, ${failure}`),
    ),
  );
  const stale = shown.flatMap((result) =>
    Array.isArray(result.facts["earlierClassification"])
      ? [`- ${result.mode}: ${result.facts["earlierClassification"].join(", ")}`]
      : [],
  );
  const excluded = shown.flatMap((result) =>
    result.excluded.length === 0
      ? []
      : [
          `- ${result.mode}: ${String(result.excluded.length)} items. ${result.excluded[0]?.reason ?? ""}`,
        ],
  );

  return `# Scoreboard

Corpus \`${first.corpus}\` (${String(first.items.filter((item) => !addition(item)).length)} synthetic items, plus ${String(first.items.filter(addition).length)} additions in version 2). Tokens are ESTIMATED with ${first.tokenizer.replace(" (ESTIMATED tokens)", "")}, the same
count for every tool. There is no overall number on purpose: workloads and fidelity classes are not comparable.
Generated by \`benchmark/competitive/run.ts\`; do not edit by hand.

Known bias of the corpus:

- Version 1 counts skipped and ignored tests as passed in the totals of five terminal items. Version 2 corrects them. The
  defect was found after a strategy had been measured, so both versions are shown. Test runs inside the agent shapes and
  sessions keep the defect.
- Every numbered listing of version 1, sessions included, pads its line numbers to six columns, while current clients mostly
  send the unpadded form. That favours anything that shortens line numbers. The extra set repeats the four listings unpadded.
- Tool names are neutral (\`run_command\`, \`read_file\`). Tools that treat names such as \`Bash\` or \`Read\` specially may
  behave differently in use; see \`--claude-tool-names\`.

## Whole request: reduction of the text the model sees

Includes everything a tool adds, such as notices and tool definitions. Sessions count every request.

${byWorkload((items) => reduction(items, "visibleTokens"))}

## Tool outputs only, by fidelity class

Saved share of all tool-output tokens as \`lossless / reversible / lossy\`, in percent. The class is observed, not claimed:
lossless means that no distinct word is missing and no reference was added, reversible means that the text names a stored
original or the earlier output it repeats, lossy means that words are missing without such a reference.

${byWorkload(classes)}

## What disappears

Average share of distinct words missing from the changed outputs (last request), then the diagnostic lines (errors, warnings,
failures) of changed outputs that can still be read, as a line or with all of their words somewhere in the output.

${byWorkload((items) => {
  const changed = items.filter((item) =>
    FIDELITY_CLASSES.some((fidelity) => item.byFidelity[fidelity].outputs > 0),
  );
  return changed.length === 0
    ? "unchanged"
    : `${percent(sum(changed.map((item) => item.missingWords)), changed.length)}, ${String(sum(changed.map((item) => item.diagnosticLinesKept)))} of ${String(sum(changed.map((item) => item.diagnosticLines)))}`;
})}

## SIMULATED input cost of sessions

Not a bill: a model of prompt caching on estimated tokens, see \`cache-simulator.ts\` and \`prices.json\`. In parentheses:
uncached / cache-write / cache-read tokens in thousands, summed over all steps. All sessions use the same price profile, whatever
their request shape.

Longest common prefix is read from the cache:

${simulated("prefix")}

Only prefixes that ended at an earlier cache mark are read:

${simulated("breakpoint")}

## Runs

${table(
  [
    "Mode",
    "Tool",
    "Serialized body",
    "Notices",
    "Added outside outputs",
    "Marker only",
    "Latency median / max",
    "Peak memory",
    "Stored originals",
    "Commit",
  ],
  shown.map((result) => [
    result.mode,
    `${String(result.tool["name"])} ${String(result.tool["version"])}`,
    reduction(result.items, "serializedTokens"),
    `${String(sum(result.items.map((item) => item.noticeTokens)))} tokens`,
    `${String(sum(result.items.map((item) => item.otherTokensAdded)))} tokens`,
    `${String(sum(result.items.map((item) => item.markerOnlyOutputs)))} outputs`,
    `${median(result.items.map((item) => item.latencyMs)).toFixed(1)} / ${Math.max(...result.items.map((item) => item.latencyMs)).toFixed(0)} ms`,
    megabytes(result.facts["peakRssBytes"]),
    megabytes(result.facts["retainedOriginalsBytes"]),
    `\`${result.harnessCommit.slice(0, 7)}\`${result.harnessDirty ? " + changes" : ""}`,
  ]),
)}

Latency is not measured the same way: Skimroom and the library are in-process calls, the Headroom proxy is an HTTP round trip.

Configuration (no aggressive Skimroom strategy exists, so there is no such mode):

${shown.map((result) => `- **${result.mode}**: ${typeof result.tool["commit"] === "string" ? `measured Skimroom commit \`${result.tool["commit"].slice(0, 7)}\`, ` : ""}${result.facts["defines"] === undefined ? `strategies ${JSON.stringify(result.facts["strategies"])}, not available in this checkout: ${JSON.stringify(result.facts["missingStrategies"])}` : describe(result.facts["defines"])}${result.facts["mlInferenceLogLines"] === undefined ? "" : ` ML inferences in its log: ${describe(result.facts["mlInferenceLogLines"])}.`}`).join("\n")}

Failed samples (kept in the numbers as delivered):

${failures.length === 0 ? "- none" : failures.join("\n")}

Classification: the fidelity checks were corrected after the Headroom runs and applied again to the saved request bodies,
with identical token totals. These items kept the earlier check, because a tool that rewrites its history leaves no way to
rebuild the steps, so repeats inside them may count as lossy:

${stale.length === 0 ? "- none" : stale.join("\n")}

Excluded samples:

${excluded.length === 0 ? "- none" : excluded.join("\n")}
`;
}
