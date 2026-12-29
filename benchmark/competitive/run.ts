/**
 * Runs the comparison and writes one JSON file per mode plus SCOREBOARD.md.
 *
 *   npx tsx benchmark/competitive/run.ts --modes skimroom
 *   npx tsx benchmark/competitive/run.ts --modes all --python <python.exe> --state <scratch directory>
 *
 * `--skimroom-commit <commit>` names the measured Skimroom code in the results; the run
 * stops when `src` differs from that commit.
 *
 * `--modes` takes names or prefixes from modes.ts, separated by commas. Modes that are
 * not run keep their previous result file, so Headroom need not run again after a
 * change in Skimroom. `--filter <regex>` limits the corpus and writes no
 * results. `--bodies <directory>` also saves the last delivered body of every item.
 * `--claude-tool-names` renames the tools to Bash, Read, Grep, and Edit, for tools that
 * treat those names specially; it also writes no results.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { format, resolveConfig } from "prettier";

import { measure } from "./measure.js";
import { MODES } from "./modes.js";
import { buildCorpus, describeCorpus, readFrozen } from "./corpus/index.js";
import { buildVersion2Additions, describeVersion2 } from "./corpus/version-2.js";
import { replay } from "./request-view.js";
import {
  headroomSize,
  headroomVersion,
  runHeadroomLibrary,
  runHeadroomProxy,
  runSkimroom,
  type HeadroomSetup,
  type Sequence,
  type ToolRun,
} from "./runners.js";
import { packItem, renderScoreboard, unpackItem, type ModeResult } from "./scoreboard.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const resultsDirectory = fileURLToPath(new URL("./results/", import.meta.url));

const { values } = parseArgs({
  options: {
    modes: { type: "string", default: "skimroom" },
    python: { type: "string" },
    state: { type: "string" },
    filter: { type: "string" },
    "skimroom-commit": { type: "string" },
    bodies: { type: "string" },
    "claude-tool-names": { type: "boolean", default: false },
  },
});
const wanted = values.modes.split(",");
const names = Object.keys(MODES).filter((name) =>
  wanted.some((want) => want === "all" || name === want || name.startsWith(`${want}-`)),
);
if (names.length === 0)
  throw new Error(
    `No mode matches "${values.modes}". Known: ${Object.keys(MODES).join(", ")}`,
  );

const frozen = readFrozen();
const firstVersion = buildCorpus();
const additions = buildVersion2Additions(firstVersion);
const current = {
  ...describeCorpus(firstVersion),
  version2: describeVersion2(additions),
};
if (JSON.stringify(current) !== JSON.stringify(frozen)) {
  throw new Error(
    "The corpus differs from FROZEN.json; results would not be comparable.",
  );
}
const corpus = [...firstVersion, ...additions];
const corpusId = `${frozen.corpus} + ${current.version2.corpus}`;
const filter = values.filter === undefined ? undefined : new RegExp(values.filter);
const items = corpus.filter((item) => filter?.test(item.id) ?? true);

/** Gives each conversation its own first message, so that no tool mixes them up. */
const label = (id: string, body: string): string =>
  body.replace(
    /Look at the tool output|The invoice totals test|Customers say/,
    (text) => `Task ${id}: ${text}`,
  );
const TOOL_NAMES = {
  run_command: "Bash",
  read_file: "Read",
  search: "Grep",
  edit_file: "Edit",
};
const rename = (body: string): string =>
  values["claude-tool-names"]
    ? Object.entries(TOOL_NAMES).reduce(
        (text, [from, to]) => text.replaceAll(`"name":"${from}"`, `"name":"${to}"`),
        body,
      )
    : body;
const exploring = filter !== undefined || values["claude-tool-names"];
const sequences: Sequence[] = items.map((item) => ({
  id: item.id,
  provider: item.provider,
  bodies: (item.requests.length > 1
    ? item.requests
    : replay(item.requests[0] ?? "{}")
  ).map((body) => rename(label(item.id, body))),
}));

const pretty = async (text: string, parser: "json" | "markdown"): Promise<string> =>
  format(text, { ...(await resolveConfig(join(resultsDirectory, "x.json"))), parser });

const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
/** The commit whose `src` is measured: the named one if it is identical, else HEAD. */
function skimroomCommit(): string {
  const named = values["skimroom-commit"];
  if (named === undefined) return git("rev-parse", "HEAD");
  if (git("diff", "--name-only", named, "--", "src") !== "") {
    throw new Error(`src differs from ${named}`);
  }
  return git("rev-parse", named);
}

const version = (path: string): string =>
  (JSON.parse(readFileSync(join(root, path), "utf8")) as { version: string }).version;

function folderBytes(path: string): number {
  if (!existsSync(path)) return 0;
  return readdirSync(path, { recursive: true, withFileTypes: true }).reduce(
    (sum, entry) =>
      entry.isFile() ? sum + statSync(join(entry.parentPath, entry.name)).size : sum,
    0,
  );
}

function headroomSetup(): HeadroomSetup {
  if (values.python === undefined || values.state === undefined)
    throw new Error(
      "Headroom modes need --python <python.exe> and --state <scratch directory>.",
    );
  mkdirSync(values.state, { recursive: true });
  return {
    python: values.python,
    stateRoot: join(values.state, `run-${String(Date.now())}`),
  };
}

async function run(
  name: string,
): Promise<{ run: ToolRun; tool: Record<string, unknown> }> {
  const mode = MODES[name];
  if (mode === undefined || mode.kind === "none") {
    return {
      run: {
        sequences: sequences.map(({ id, bodies }) => ({
          id,
          steps: bodies.map((body) => ({ body, ms: 0, note: "" })),
        })),
        excluded: [],
        facts: {},
      },
      tool: { name: "none" },
    };
  }
  if (mode.kind === "skimroom") {
    const production = ["@modelcontextprotocol", "zod"].reduce(
      (sum, dependency) => sum + folderBytes(join(root, "node_modules", dependency)),
      0,
    );
    return {
      run: runSkimroom(mode, sequences),
      tool: {
        name: "skimroom",
        version: version("package.json"),
        commit: skimroomCommit(),
        installedBytes: {
          dist: folderBytes(join(root, "dist")),
          productionDependencies: production,
          note: "dist is 0 when this checkout was not built",
        },
      },
    };
  }
  const setup = headroomSetup();
  return {
    run:
      mode.kind === "headroom-proxy"
        ? await runHeadroomProxy(mode, sequences, setup, name)
        : runHeadroomLibrary(mode, sequences, setup, name),
    tool: {
      name: "headroom",
      version: headroomVersion(setup),
      installedBytes: headroomSize(setup),
    },
  };
}

for (const name of names) {
  console.error(`Running ${name} on ${String(items.length)} items`);
  const started = performance.now();
  const outcome = await run(name);
  if (values.bodies !== undefined) {
    const directory = join(values.bodies, name);
    mkdirSync(directory, { recursive: true });
    for (const { id, steps } of outcome.run.sequences)
      writeFileSync(
        join(directory, `${id.replace("/", "_")}.json`),
        steps.at(-1)?.body ?? "",
      );
  }
  const result: ModeResult = {
    mode: name,
    corpus: corpusId,
    harnessCommit: git("rev-parse", "HEAD"),
    harnessDirty:
      git(
        "status",
        "--porcelain",
        "--",
        "src",
        "benchmark/competitive",
        ":!benchmark/competitive/results",
      ) !== "",
    date: new Date().toISOString().slice(0, 10),
    machine: `${process.platform}, ${cpus()[0]?.model.trim() ?? "unknown CPU"}, Node ${process.versions.node}`,
    tokenizer: `gpt-tokenizer ${version("node_modules/gpt-tokenizer/package.json")}, o200k_base (ESTIMATED tokens)`,
    tool: outcome.tool,
    facts: outcome.run.facts,
    excluded: outcome.run.excluded,
    items: measure(items, sequences, outcome.run),
  };
  console.error(`  done in ${((performance.now() - started) / 1000).toFixed(0)} s`);
  if (!exploring) {
    writeFileSync(
      join(resultsDirectory, `${name}.json`),
      await pretty(
        JSON.stringify({ ...result, items: result.items.map(packItem) }),
        "json",
      ),
    );
  } else {
    console.log(renderScoreboard([result]));
  }
}

if (!exploring) {
  const results = Object.keys(MODES).flatMap((name) => {
    const path = join(resultsDirectory, `${name}.json`);
    if (!existsSync(path)) return [];
    const result = JSON.parse(readFileSync(path, "utf8")) as ModeResult;
    return [{ ...result, items: result.items.map(unpackItem) }];
  });
  const scoreboard = await pretty(
    renderScoreboard(results.filter((result) => result.corpus === corpusId)),
    "markdown",
  );
  writeFileSync(join(resultsDirectory, "SCOREBOARD.md"), scoreboard);
  console.log(scoreboard);
}
