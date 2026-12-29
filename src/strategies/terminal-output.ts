import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyContext,
  type StrategyOutcome,
} from "./strategy.js";
import { findBuildSteps } from "./terminal/build-steps.js";
import { findLostDiagnostics } from "./terminal/diagnostics.js";
import {
  Mismatch,
  parseLines,
  render,
  type Claim,
  type Line,
} from "./terminal/document.js";
import { findLintReports } from "./terminal/lint.js";
import { findProgress } from "./terminal/progress.js";
import { findCoverageTables, findTestRuns } from "./terminal/test-runs.js";

/**
 * Shortens the output of known command-line tools.
 *
 * Nothing is dropped because it looks unimportant. A parser has to recognise the
 * output of one specific tool, and the tool's own numbers have to confirm it: the
 * test results that were found must be exactly as many as the summary says. Only
 * then may lines go that the format proves to be passing tests, earlier states of a
 * progress display or completed download and build steps. All other lines are copied.
 *
 * - Output that is cut off, does not add up or mixes tools unclearly is unchanged.
 * - Passing tests become one line per file or suite with their number.
 * - Findings of ESLint and tsc are regrouped, never omitted.
 * - Colour codes are removed inside a recognised part only, and the output says so.
 * - `findLostDiagnostics` then compares input and output without using anything the
 *   parsers found. If one line that reads like a diagnostic is gone, the whole
 *   result is thrown away.
 */

export type TerminalParser = (lines: readonly Line[]) => readonly Claim[];

const PARSERS: readonly TerminalParser[] = [
  findTestRuns,
  findCoverageTables,
  findLintReports,
  findProgress,
  findBuildSteps,
];

/** Text of ours in the input: a marker would no longer be unambiguous. */
const OWN_MARKER =
  /\[\.\.\. (?:\d+ [^\]\n]{0,80} omitted\]|also omitted: )|^\[(?:\d+ findings, regrouped, none omitted|end of findings\])/m;

export type TerminalResult =
  | {
      readonly status: "shortened";
      readonly content: string;
      readonly formats: readonly string[];
      readonly omittedLines: number;
    }
  | { readonly status: "unchanged"; readonly message: string };

/** The strategy without storage; tests pass broken parsers to check the safety net. */
export function shortenTerminalOutput(
  content: string,
  parsers: readonly TerminalParser[] = PARSERS,
): TerminalResult {
  if (OWN_MARKER.test(content)) {
    return { status: "unchanged", message: "Content already holds omission markers" };
  }
  const lines = parseLines(content);
  let claims: Claim[];
  let rendered: ReturnType<typeof render>;
  try {
    claims = parsers.flatMap((parse) => parse(lines));
    if (claims.length === 0) {
      return { status: "unchanged", message: "No known command output was recognised" };
    }
    rendered = render(lines, claims);
  } catch (error) {
    if (error instanceof Mismatch) {
      return { status: "unchanged", message: error.message };
    }
    throw error;
  }

  const blocks = claims.flatMap((claim) => claim.blocks ?? []);
  if (findLostDiagnostics(content, rendered.content, blocks) !== undefined) {
    return { status: "unchanged", message: "A diagnostic line would have been lost" };
  }
  if (Buffer.byteLength(rendered.content) >= Buffer.byteLength(content)) {
    return { status: "unchanged", message: "Shortened form is not smaller" };
  }
  return {
    status: "shortened",
    content: rendered.content,
    formats: [...new Set(claims.map(({ format }) => format))],
    omittedLines: rendered.omittedLines,
  };
}

async function apply(
  content: string,
  context: StrategyContext,
): Promise<StrategyOutcome> {
  const result = shortenTerminalOutput(content);
  if (result.status === "unchanged") {
    return {
      status: "unchanged",
      reason: "no-optimization-benefit",
      message: result.message,
    };
  }
  await context.retain(content);
  return {
    status: "optimized",
    content: result.content,
    notes: [
      `Recognised ${result.formats.join(", ")} output`,
      `Omitted ${String(result.omittedLines)} low-value line(s); original retained`,
    ],
  };
}

export const terminalOutputStrategy: OptimizationStrategy = {
  metadata: defineStrategy({
    name: "terminal-output",
    version: "1.0.0",
    description:
      "Shortens recognised test, lint, build and install output, retaining the original.",
    supportedContentTypes: ["log"],
    lossless: false,
    reversible: true,
    requiresStorage: true,
    qualities: ["recoverable-via-reference"],
  }),
  apply,
};
