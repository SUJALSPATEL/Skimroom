/** Turns the bodies a tool sent into the numbers of the result files. */
import {
  simulateSession,
  type SimulatedSession,
  type SimulatedStep,
} from "./cache-simulator.js";
import type { CorpusItem } from "./corpus/index.js";
import {
  FIDELITY_CLASSES,
  compareOutputs,
  type Comparison,
  type FidelityClass,
} from "./fidelity.js";
import { readBlocks, tokens, visibleTokens, type Block } from "./request-view.js";
import type { Sequence, StepResult, ToolRun } from "./runners.js";

export interface ClassTotals {
  /** Changed tool outputs. An output sent again in a later request counts again. */
  readonly outputs: number;
  readonly before: number;
  readonly after: number;
}

export interface ItemResult {
  readonly id: string;
  readonly category: CorpusItem["category"];
  readonly shape: string;
  readonly crossItemRepeats: boolean;
  /** Requests that were measured: the last one, or all of a session. */
  readonly requests: number;
  /** Text the model sees in the whole request, pictures excluded. */
  readonly visibleTokens: { readonly before: number; readonly after: number };
  readonly serializedTokens: { readonly before: number; readonly after: number };
  readonly toolOutputTokens: { readonly before: number; readonly after: number };
  readonly byFidelity: Readonly<Record<FidelityClass, ClassTotals>>;
  readonly noticeTokens: number;
  /** Change outside tool outputs, such as an added tool definition. */
  readonly otherTokensAdded: number;
  readonly markerOnlyOutputs: number;
  /** Average share of distinct words gone from the changed outputs of the last request. */
  readonly missingWords: number;
  readonly diagnosticLines: number;
  readonly diagnosticLinesKept: number;
  readonly latencyMs: number;
  readonly failures: readonly string[];
  /** SIMULATED. Steps are uncached, cache-write, cache-read tokens and cost in USD. */
  readonly simulatedCache?: {
    readonly prefix: SimulatedSession["total"];
    readonly breakpoint: SimulatedSession["total"];
    readonly steps: readonly (readonly number[])[];
  };
}

const resultBlocks = (blocks: readonly Block[]): Block[] =>
  blocks.filter((block) => block.kind === "result");
const total = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0);

interface RequestMeasure {
  readonly comparisons: readonly Comparison[];
  readonly visible: readonly [number, number];
  readonly outputs: readonly [number, number];
}

const seen = new Map<string, Comparison>();

function compare(
  original: string,
  delivered: string,
  strategy: string | undefined,
  earlier: string,
): Comparison {
  const key = [strategy ?? "", original, delivered, String(earlier.length)].join("\0");
  const known = seen.get(key) ?? compareOutputs(original, delivered, strategy, earlier);
  seen.set(key, known);
  return known;
}

function byCall(blocks: readonly Block[]): Map<string, Block[]> {
  const calls = new Map<string, Block[]>();
  for (const block of blocks) {
    const id = (block.id ?? "").replace(/#\d+$/, "");
    calls.set(id, [...(calls.get(id) ?? []), block]);
  }
  return calls;
}

/**
 * Pairs each tool output with what became of it. Parts are paired one by one while a
 * call still has the same number of them; otherwise the whole call is one pair,
 * because a tool may merge parts or turn a string into a list.
 */
function pairOutputs(
  before: readonly Block[],
  after: readonly Block[],
): [string, string][] {
  const originals = byCall(before);
  const delivered = byCall(after);
  return [...originals].flatMap(([id, parts]): [string, string][] => {
    const now = delivered.get(id) ?? [];
    if (now.length === parts.length)
      return parts.map((part, index) => [part.text, now[index]?.text ?? ""]);
    const join = (blocks: readonly Block[]): string =>
      blocks.map((block) => block.text).join("\n");
    return [[join(parts), join(now)]];
  });
}

function measureRequest(original: string, step: StepResult | undefined): RequestMeasure {
  const before = readBlocks(original);
  const after = readBlocks(step?.body ?? original);
  const pairs = pairOutputs(resultBlocks(before), resultBlocks(after));
  const changed = pairs.flatMap(([from, to], index) =>
    from === to
      ? []
      : [{ from, to, earlier: pairs.slice(0, index).map((pair) => pair[1]) }],
  );
  const strategies = step?.strategies?.length === changed.length ? step.strategies : [];
  return {
    comparisons: changed.map(({ from, to, earlier }, index) =>
      compare(from, to, strategies[index], earlier.join("\n")),
    ),
    visible: [visibleTokens(before), visibleTokens(after)],
    outputs: [visibleTokens(resultBlocks(before)), visibleTokens(resultBlocks(after))],
  };
}

const round = (step: SimulatedStep): SimulatedStep => ({
  ...step,
  costUsd: Number(step.costUsd.toFixed(6)),
});

function simulate(bodies: readonly string[]): NonNullable<ItemResult["simulatedCache"]> {
  const prefix = simulateSession(bodies);
  return {
    prefix: round(prefix.total),
    breakpoint: round(simulateSession(bodies, undefined, "breakpoint").total),
    steps: prefix.steps
      .map(round)
      .map((step) => [step.uncached, step.cacheWrite, step.cacheRead, step.costUsd]),
  };
}

export function measure(
  items: readonly CorpusItem[],
  sequences: readonly Sequence[],
  run: ToolRun,
): ItemResult[] {
  const delivered = new Map(
    run.sequences.map((sequence) => [sequence.id, sequence.steps]),
  );
  return items.flatMap((item, index) => {
    const originals = sequences[index]?.bodies ?? [];
    const steps = delivered.get(item.id);
    if (steps === undefined) return [];
    const session = item.category === "sessions";
    const from = session ? 0 : originals.length - 1;
    const requests = originals
      .slice(from)
      .map((body, offset) => measureRequest(body, steps[from + offset]));
    const comparisons = requests.flatMap((request) => request.comparisons);
    const last = requests.at(-1)?.comparisons ?? [];
    const visible = [0, 1].map((side) =>
      total(requests.map((request) => request.visible[side] ?? 0)),
    );
    const outputs = [0, 1].map((side) =>
      total(requests.map((request) => request.outputs[side] ?? 0)),
    );
    const measured = steps.slice(from);
    const bodies = steps.map((step) => step.body);
    return [
      {
        id: item.id,
        category: item.category,
        shape: item.shape,
        crossItemRepeats: item.crossItemRepeats,
        requests: requests.length,
        visibleTokens: { before: visible[0] ?? 0, after: visible[1] ?? 0 },
        serializedTokens: {
          before: total(originals.slice(from).map(tokens)),
          after: total(measured.map((step) => tokens(step.body))),
        },
        toolOutputTokens: { before: outputs[0] ?? 0, after: outputs[1] ?? 0 },
        byFidelity: Object.fromEntries(
          FIDELITY_CLASSES.map((fidelity) => {
            const matching = comparisons.filter(
              (comparison) => comparison.fidelity === fidelity,
            );
            return [
              fidelity,
              {
                outputs: matching.length,
                before: total(matching.map(({ before }) => before)),
                after: total(matching.map(({ after }) => after)),
              },
            ];
          }),
        ) as Record<FidelityClass, ClassTotals>,
        noticeTokens: total(comparisons.map(({ noticeTokens }) => noticeTokens)),
        otherTokensAdded:
          (visible[1] ?? 0) - (visible[0] ?? 0) - ((outputs[1] ?? 0) - (outputs[0] ?? 0)),
        markerOnlyOutputs: comparisons.filter(({ markerOnly }) => markerOnly).length,
        missingWords:
          last.length === 0
            ? 0
            : Number(
                (
                  total(last.map(({ missingWords }) => missingWords)) / last.length
                ).toFixed(4),
              ),
        diagnosticLines: total(last.map(({ diagnosticLines }) => diagnosticLines)),
        diagnosticLinesKept: total(
          last.map(({ diagnosticLinesKept }) => diagnosticLinesKept),
        ),
        latencyMs: Number(
          (total(measured.map(({ ms }) => ms)) / Math.max(1, measured.length)).toFixed(2),
        ),
        failures: steps.flatMap((step, at) =>
          step.failure === undefined
            ? []
            : [`request ${String(at + 1)}: ${step.failure}`],
        ),
        ...(session ? { simulatedCache: simulate(bodies) } : {}),
      },
    ];
  });
}
