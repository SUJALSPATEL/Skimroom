/** The three configurations that are compared, built from the production names. */
import {
  strategyRequiresStorage,
  TOOL_RESULT_STRATEGY_NAMES,
  type ToolResultStrategyName,
} from "../../src/proxy/transformation-types.js";

export type ConfigurationName = "A" | "B" | "C";

export interface Configuration {
  readonly name: ConfigurationName;
  readonly title: string;
  readonly strategies: readonly ToolResultStrategyName[];
}

export const CONFIGURATIONS: readonly Configuration[] = [
  { name: "A", title: "Control, without Skimroom", strategies: [] },
  {
    name: "B",
    title: "Lossless strategies",
    strategies: TOOL_RESULT_STRATEGY_NAMES.filter(
      (name) => !strategyRequiresStorage(name),
    ),
  },
  { name: "C", title: "Every strategy", strategies: TOOL_RESULT_STRATEGY_NAMES },
];
