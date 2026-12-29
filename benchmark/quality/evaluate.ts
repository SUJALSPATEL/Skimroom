/**
 * Deterministic quality evaluation of tool-result optimization.
 *
 *   npx tsx benchmark/quality/evaluate.ts --dataset <folder|heldout>
 *     [--strategies a,b,all] [--exposed] [--decoders <module>] [--out <file.json>]
 *
 * See README.md in this folder for what the result does and does not show.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

import {
  HELDOUT_ENV,
  loadDataset,
  verifyDataset,
  type DatasetManifest,
} from "./dataset.js";
import { Evaluator, type Report } from "./evaluator.js";
import type { Decoders } from "./questions.js";
import { pipelineSubject, supportedStrategies, type Subject } from "./subject.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Uses the JSON table decoder of the checked-out sources, once it exists. */
async function loadDecoders(path: string | undefined): Promise<Decoders> {
  const candidates =
    path === undefined
      ? ["json-table", "search-grouping"].map((name) =>
          join(HERE, "../../src/strategies", `${name}.ts`),
        )
      : [resolve(path)];
  const decoders: Record<string, unknown> = {};
  for (const candidate of candidates.filter((file) => existsSync(file))) {
    const module = (await import(pathToFileURL(candidate).href)) as Record<
      string,
      unknown
    >;
    for (const name of ["decodeJsonTable", "decodeSearchGroups"]) {
      const decode = module[name];
      if (typeof decode === "function") {
        // A decoder may reject text that is not in its notation by throwing.
        decoders[name] = (text: string): string | undefined => {
          try {
            const decoded: unknown = (decode as (text: string) => unknown)(text);
            return typeof decoded === "string" ? decoded : undefined;
          } catch {
            return undefined;
          }
        };
      }
    }
  }
  return decoders;
}

/** Every requested strategy alone; `all` is the pipeline with everything enabled. */
export function chooseSubjects(names: string | undefined, exposed: boolean): Subject[] {
  const supported = supportedStrategies();
  const thresholds = exposed
    ? { minInputBytes: 1, minSavingsBytes: 0, minSavingsRatio: 0 }
    : {};
  const wanted = names?.split(",") ?? [...supported, "all"];
  return wanted.flatMap((name) => {
    if (name === "all") {
      return [pipelineSubject("all", supported, thresholds)];
    }
    if (!supported.includes(name)) {
      console.error(`Skipping ${name}: this pipeline does not support it.`);
      return [];
    }
    return [pipelineSubject(name, [name], thresholds)];
  });
}

const percent = (part: number, whole: number): string =>
  whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}%`;

export function toMarkdown(report: Report): string {
  const lines = [
    "| Strategy | Class | Family | Outputs | Questions | Direct | After retrieval | Wrong or silent | Diagnostics missing | References exact | Est. tokens saved in these outputs | Failed outputs |",
    "|---|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|",
  ];
  const order = (row: Report["rows"][number]): string =>
    [row.subject, row.fidelity, row.family].join(" ");
  const rows = [...report.rows].sort((a, b) => (order(a) < order(b) ? -1 : 1));
  for (const row of rows) {
    const saved = row.estimatedTokensBefore - row.estimatedTokensAfter;
    lines.push(
      `| ${[
        row.subject,
        row.fidelity,
        row.family,
        row.outputs,
        row.questions,
        `${String(row.direct)} (${percent(row.direct, row.questions)})`,
        row.afterRetrieval,
        row.wrongOrSilent,
        `${String(row.diagnosticsMissing)}/${String(row.diagnostics)}`,
        `${String(row.referencesExact)}/${String(row.references)}`,
        percent(saved, row.estimatedTokensBefore),
        row.failedOutputs,
      ].join(" | ")} |`,
    );
  }
  const checks = new Map<string, number>();
  for (const { subject, check, question, count } of report.failures) {
    const key = `${subject}: ${check}${question === undefined ? "" : ` (${question})`}`;
    checks.set(key, (checks.get(key) ?? 0) + count);
  }
  lines.push("", checks.size === 0 ? "No failures." : "Failures:");
  for (const [key, count] of [...checks].sort()) {
    lines.push(`- ${key}: ${String(count)}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dataset: { type: "string" },
      strategies: { type: "string" },
      exposed: { type: "boolean", default: false },
      decoders: { type: "string" },
      out: { type: "string" },
    },
  });
  const heldout = values.dataset === "heldout";
  const folder = heldout ? process.env[HELDOUT_ENV] : values.dataset;
  if (folder === undefined || folder === "") {
    throw new Error(`Pass --dataset <folder>, or --dataset heldout with ${HELDOUT_ENV}.`);
  }
  if (heldout) {
    const read = (path: string): DatasetManifest =>
      JSON.parse(readFileSync(path, "utf8")) as DatasetManifest;
    const { digest } = read(join(folder, "manifest.json"));
    const manifest = ["v1", "v2"]
      .map((version) => read(join(HERE, `heldout-manifest-${version}.json`)))
      .find((frozen) => frozen.digest === digest);
    if (manifest === undefined) {
      throw new Error("The held-out folder matches no committed manifest.");
    }
    console.log(`Held-out set, generator version ${manifest.generatorVersion}
`);
    const problems = verifyDataset(folder, manifest);
    if (problems.length > 0) {
      throw new Error(
        `${String(problems.length)} held-out files differ from the manifest.`,
      );
    }
  }
  const started = performance.now();
  const items = loadDataset(folder);
  const subjects = chooseSubjects(values.strategies, values.exposed);
  if (subjects.length === 0) {
    throw new Error("None of the requested strategies exists in this pipeline.");
  }
  const evaluator = new Evaluator({
    decoders: await loadDecoders(values.decoders),
    countTokens,
  });
  try {
    for (const item of items) {
      await evaluator.evaluate(item, subjects);
    }
  } finally {
    await evaluator.close();
  }
  const { report } = evaluator;
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  const families: Record<string, number> = {};
  for (const { family } of items) {
    families[family] = (families[family] ?? 0) + 1;
  }
  if (values.out !== undefined) {
    const summary = { items: items.length, families, exposed: values.exposed, seconds };
    writeFileSync(values.out, `${JSON.stringify({ ...summary, ...report }, null, 2)}\n`);
  }
  console.log(toMarkdown(report));
  console.log(
    `\n${String(items.length)} items in ${String(seconds)} s. Left untouched: ${JSON.stringify(report.untouched)}`,
  );
  console.log(`Question bank: ${JSON.stringify(report.questionBank)}`);
  const invalid = Object.keys(report.invalidQuestions).length;
  console.log(
    `Ambiguous outputs: ${String(report.ambiguousOutputs)}. Invalid questions: ${invalid === 0 ? "none" : JSON.stringify(report.invalidQuestions)}`,
  );
  process.exitCode = report.failures.length > 0 || invalid > 0 ? 1 : 0;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
