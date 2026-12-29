/**
 * Zero-cost evaluation: real proxy, storage and MCP server against a fake provider.
 *
 *   npx tsx benchmark/offline/run.ts --out <folder outside the repository>
 *
 * Every part runs in its own process behind local-only.mjs and without any key or
 * token from this environment. The first connection attempt to another computer ends
 * the run.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { runCacheScenarios, type CacheResult } from "./cache.js";
import { CONFIGURATIONS } from "./configurations.js";
import { safeEnvironment } from "./environment.js";
import {
  runCorpus,
  runFormats,
  runUntouched,
  type CorpusReport,
  type FixtureResult,
  type Untouched,
} from "./formats.js";
import { runRetrieval, type RetrievalReport } from "./retrieval.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const GUARD = new URL("./local-only.mjs", import.meta.url).href;
const CORPUS_PARTS = 3;

const PARTS: Readonly<Record<string, () => Promise<unknown>>> = {
  formats: runFormats,
  untouched: runUntouched,
  retrieval: runRetrieval,
  cache: runCacheScenarios,
  ...Object.fromEntries(
    Array.from({ length: CORPUS_PARTS }, (_, part) => [
      `corpus-${String(part)}`,
      () => runCorpus(part, CORPUS_PARTS),
    ]),
  ),
};

function runPart(name: string, out: string): Promise<unknown> {
  const file = join(out, `${name}.json`);
  return new Promise((done, fail) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        GUARD,
        join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"),
        fileURLToPath(import.meta.url),
        "--part",
        name,
        "--out",
        out,
      ],
      {
        cwd: ROOT,
        env: { ...safeEnvironment(), NODE_OPTIONS: `--import=${GUARD}` },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
    child.on("error", fail);
    child.on("exit", (code) => {
      if (code === 0) done(JSON.parse(readFileSync(file, "utf8")));
      else fail(new Error(`${name} ended with code ${String(code)}`));
    });
  });
}

const percent = (part: number, whole: number): string =>
  whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}%`;

interface Results {
  readonly formats: { fixtures: FixtureResult[]; withoutStorage: FixtureResult[] };
  readonly untouched: Untouched[];
  readonly retrieval: RetrievalReport;
  readonly cache: CacheResult[];
  readonly corpus: CorpusReport[];
}

/** Everything that went wrong, in words; empty when the evaluation passes. */
function problemsOf({ formats, untouched, retrieval, cache, corpus }: Results): string[] {
  const all = [...formats.fixtures, ...formats.withoutStorage];
  return [
    ...all.flatMap((result) => {
      const name = `${result.id} (${result.configuration})`;
      return [
        ...result.verdicts
          .filter((verdict) => verdict === "wrong" || verdict === "missing")
          .map((verdict) => `${name}: answer ${verdict}`),
        ...(result.restIntact ? [] : [`${name}: other content changed`]),
        ...(result.exactReferences === result.references
          ? []
          : [`${name}: an original is not exact`]),
      ];
    }),
    ...formats.fixtures
      .filter(({ configuration }) => configuration !== "C")
      .filter(({ verdicts }) => verdicts.some((verdict) => verdict !== "in the text"))
      .map(({ id, configuration }) => `${id} (${configuration}): needs a second look`),
    ...formats.withoutStorage
      .filter(({ references }) => references > 0)
      .map(({ id }) => `${id}: names an original that was not saved`),
    ...untouched
      .filter(({ unchanged }) => !unchanged)
      .map(({ name }) => `${name}: changed`),
    ...retrieval.checks
      .filter(({ passed }) => !passed)
      .map(({ name }) => `failed: ${name}`),
    ...cache
      .filter(({ changedTurns, allowedChanges }) => changedTurns.length > allowedChanges)
      .map(({ name }) => `sent text changed: ${name}`),
    ...cache
      .filter(({ deadReferences }) => deadReferences > 0)
      .map(({ name }) => `reference without an original: ${name}`),
    ...corpus.flatMap(({ failures }) =>
      failures.map((failure) => JSON.stringify(failure)),
    ),
  ];
}

function toMarkdown(
  results: Results,
  problems: readonly string[],
  seconds: number,
): string {
  const { formats, untouched, retrieval, cache, corpus } = results;
  const lines = [
    "# Offline evaluation",
    "",
    "No model took part. A fixed reader answered the questions, and tokens are ESTIMATED (o200k_base).",
    "",
    ...CONFIGURATIONS.map(
      ({ name, title, strategies }) =>
        `- **${name}:** ${title}${strategies.length === 0 ? "" : `: ${strategies.join(", ")}`}`,
    ),
    "",
    "| Workload | Questions | A tokens | B saved | C saved | C in the text | C in an earlier output | C after retrieval | Wrong or missing, all |",
    "| --- | --: | --: | --: | --: | --: | --: | --: | --: |",
  ];
  for (const workload of new Set(formats.fixtures.map((result) => result.workload))) {
    const of = (configuration: string): FixtureResult[] =>
      formats.fixtures.filter(
        (result) =>
          result.workload === workload && result.configuration === configuration,
      );
    const sum = (configuration: string): number =>
      of(configuration).reduce((total, result) => total + result.tokens, 0);
    const verdicts = of("C").flatMap((result) => result.verdicts);
    const count = (verdict: string): number =>
      verdicts.filter((value) => value === verdict).length;
    const bad = formats.fixtures
      .filter((result) => result.workload === workload)
      .flatMap((result) => result.verdicts)
      .filter((verdict) => verdict === "wrong" || verdict === "missing").length;
    const before = sum("A");
    lines.push(
      `| ${[workload, verdicts.length, before, percent(before - sum("B"), before), percent(before - sum("C"), before), count("in the text"), count("in an earlier output"), count("after retrieval"), bad].join(" | ")} |`,
    );
  }
  const questions = corpus.reduce((sum, part) => sum + part.questions, 0);
  const items = corpus.reduce((sum, part) => sum + part.items, 0);
  lines.push(
    "",
    `- Frozen tuning corpus: ${String(items)} requests, ${String(questions)} answers judged.`,
    `- Content that must stay untouched: ${String(untouched.filter(({ unchanged }) => unchanged).length)} of ${String(untouched.length)} cases.`,
    `- Exact retrievals with a matching SHA-256: ${String(retrieval.exact)} of ${String(retrieval.attempted)}.`,
    `- Retrieval checks: ${String(retrieval.checks.filter(({ passed }) => passed).length)} of ${String(retrieval.checks.length)}.`,
    "",
    "| Session of 8 requests | Requests that changed sent text | Allowed | SIMULATED input cost |",
    "| --- | --: | --: | --: |",
    ...cache.map(
      ({ name, changedTurns, allowedChanges, simulatedCostRatio }) =>
        `| ${name} | ${String(changedTurns.length)} | ${String(allowedChanges)} | ${simulatedCostRatio.toFixed(2)}x |`,
    ),
    "",
    problems.length === 0 ? "No problems." : "Problems:",
    ...problems.map((problem) => `- ${problem}`),
    "",
    `Node ${process.version}, ${String(Math.round(seconds))} s.`,
    "",
  );
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { out: { type: "string" }, part: { type: "string" } },
  });
  if (values.out === undefined) throw new Error("Pass --out <folder>.");
  const out = resolve(values.out);
  const inside = relative(ROOT, out);
  if (!inside.startsWith("..") && !isAbsolute(inside)) {
    throw new Error("Results stay outside the repository.");
  }
  mkdirSync(out, { recursive: true });
  if (values.part !== undefined) {
    const part = PARTS[values.part];
    if (part === undefined) throw new Error(`No part named ${values.part}`);
    writeFileSync(
      join(out, `${values.part}.json`),
      JSON.stringify(await part(), null, 2),
    );
    return;
  }
  const started = performance.now();
  const names = Object.keys(PARTS);
  const finished: Record<string, unknown> = {};
  // Three at a time, so that a laptop stays usable.
  const queue = [...names];
  await Promise.all(
    [0, 1, 2].map(async () => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        finished[name] = await runPart(name, out);
      }
    }),
  );
  const results: Results = {
    formats: finished["formats"] as Results["formats"],
    untouched: finished["untouched"] as Untouched[],
    retrieval: finished["retrieval"] as RetrievalReport,
    cache: finished["cache"] as CacheResult[],
    corpus: names
      .filter((name) => name.startsWith("corpus-"))
      .map((name) => finished[name] as CorpusReport),
  };
  const problems = problemsOf(results);
  const report = toMarkdown(results, problems, (performance.now() - started) / 1000);
  writeFileSync(join(out, "REPORT.md"), report);
  console.log(report);
  process.exitCode = problems.length === 0 ? 0 : 1;
}

await main();
