import { jsonCompactionStrategy } from "./json-compaction.js";
import { jsonTableStrategy } from "./json-table.js";
import { lineNumbersStrategy } from "./line-numbers.js";
import { logCompactionStrategy } from "./log-compaction.js";
import { searchGroupingStrategy } from "./search-grouping.js";
import type { OptimizationStrategy } from "./strategy.js";
import { terminalOutputStrategy } from "./terminal-output.js";

/**
 * The strategies that can rewrite one piece of live tool output.
 *
 * Provider adapters never name a strategy: they pass text to the shared pipeline,
 * which asks this registry for the candidates of its content type. Adding an
 * optimization family means adding one entry here.
 *
 * Order matters only for ties: with equal results the earlier entry wins.
 */
const TEXT_STRATEGIES = {
  "json-compaction": jsonCompactionStrategy,
  "log-compaction": logCompactionStrategy,
  "search-grouping": searchGroupingStrategy,
  "line-numbers": lineNumbersStrategy,
  "terminal-output": terminalOutputStrategy,
  "json-table": jsonTableStrategy,
} as const satisfies Readonly<Record<string, OptimizationStrategy>>;

/** Name of a strategy that rewrites one piece of tool output. */
export type TextStrategyName = keyof typeof TEXT_STRATEGIES;

/** Every registered text strategy name, in registry order. */
export const TEXT_STRATEGY_NAMES = Object.keys(
  TEXT_STRATEGIES,
) as readonly TextStrategyName[];

/** Smallest saving that is worth a replacement. */
export interface MinimumSavings {
  readonly bytes: number;
  readonly ratio: number;
}

/**
 * Lower default minimums for strategies whose savings bytes understate: a line
 * number is two or three bytes but a whole token.
 */
const MINIMUM_SAVINGS: Partial<Record<TextStrategyName, MinimumSavings>> = {
  "line-numbers": { bytes: 64, ratio: 0.01 },
};

/** The strategy's own default minimums, when it has any. */
export function minimumSavings(name: TextStrategyName): MinimumSavings | undefined {
  return MINIMUM_SAVINGS[name];
}

/** Whether `name` is a registered text strategy. */
export function isTextStrategyName(name: string): name is TextStrategyName {
  return Object.hasOwn(TEXT_STRATEGIES, name);
}

/** The registered strategy with this name. */
export function textStrategy(name: TextStrategyName): OptimizationStrategy {
  return TEXT_STRATEGIES[name];
}
