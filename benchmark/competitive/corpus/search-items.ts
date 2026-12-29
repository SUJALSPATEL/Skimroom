/* eslint-disable @typescript-eslint/restrict-template-expressions -- text generator */
/** Search results and file listings. */
import type { Random } from "./random.js";
import {
  ADJECTIVES,
  ENTITIES,
  MODULES,
  SENTENCES,
  VERBS,
  capitalize,
} from "./vocabulary.js";

export function sourcePath(random: Random, extension = "ts"): string {
  return `${random.pick(["src", "packages/core/src", "packages/web/src", "apps/dispatch/src"])}/${random.pick(MODULES)}/${random.pick([`${random.pick(VERBS)}-${random.pick(ENTITIES)}`, random.pick(ENTITIES), `${random.pick(ENTITIES)}-repository`])}.${extension}`;
}

function sourceLine(random: Random, symbol: string): string {
  const entity = random.pick(ENTITIES);
  return random.pick([
    `import { ${symbol} } from "../${random.pick(MODULES)}/${entity}.js";`,
    `  const ${entity} = await ${symbol}(input.${entity}Id, { strict: ${random.chance(0.5)} });`,
    `    if (!${symbol}(${entity})) {`,
    `  return ${symbol}(${entity}, ${random.int(1, 90)});`,
    `  // ${symbol} also covers the ${random.pick(ADJECTIVES)} ${entity} case`,
    `    expect(${symbol}(${entity}).status).toBe("${random.pick(ADJECTIVES)}");`,
    `export { ${symbol} } from "./${entity}.js";`,
    `  logger.warn({ ${entity} }, "${symbol} skipped a ${random.pick(ADJECTIVES)} ${entity}");`,
  ]);
}

/** `path:line:text`, grouped by file as ripgrep prints it without a heading. */
export function ripgrep(
  random: Random,
  files: number,
  maxHits: number,
  windows = false,
): string {
  const symbol = `${random.pick(VERBS)}${capitalize(random.pick(ENTITIES))}`;
  const lines: string[] = [];
  for (let file = 0; file < files; file += 1) {
    const path = windows
      ? `C:\\work\\harbor-api\\${sourcePath(random).replaceAll("/", "\\")}`
      : sourcePath(random);
    let row = random.int(1, 14);
    for (let hit = random.int(1, maxHits); hit > 0; hit -= 1) {
      lines.push(`${path}:${row}:${sourceLine(random, symbol)}`);
      row += random.int(1, 70);
    }
  }
  return lines.join("\n");
}

/** ripgrep -n -C: match lines use `:`, context lines use `-`, groups end in `--`. */
export function ripgrepContext(random: Random, groups: number, context: number): string {
  const symbol = `${random.pick(VERBS)}${capitalize(random.pick(ENTITIES))}`;
  const blocks: string[] = [];
  let path = sourcePath(random);
  let row = random.int(5, 40);
  for (let group = 0; group < groups; group += 1) {
    if (random.chance(0.45)) {
      path = sourcePath(random);
      row = random.int(5, 40);
    }
    const lines: string[] = [];
    for (let offset = -context; offset <= context; offset += 1) {
      const mark = offset === 0 ? ":" : "-";
      const text =
        offset === 0
          ? sourceLine(random, symbol)
          : sourceLine(
              random,
              `${random.pick(VERBS)}${capitalize(random.pick(ENTITIES))}`,
            );
      lines.push(
        `${path}${mark}${row + offset}${mark}${random.chance(0.12) && offset !== 0 ? "" : text}`,
      );
    }
    blocks.push(lines.join("\n"));
    row += random.int(8, 90);
  }
  return blocks.join("\n--\n");
}

export function fileList(random: Random, count: number, prefix = "./"): string {
  const paths = new Set<string>();
  while (paths.size < count) {
    paths.add(
      `${prefix}${random.chance(0.25) ? `test/${random.pick(MODULES)}/${random.pick(ENTITIES)}-${random.pick(VERBS)}.test.ts` : sourcePath(random, random.pick(["ts", "ts", "tsx", "json", "sql"]))}`,
    );
  }
  return [...paths].sort().join("\n");
}

export function longListing(random: Random, count: number): string {
  const lines = [`total ${random.int(200, 4000)}`];
  for (let index = 0; index < count; index += 1) {
    const directory = random.chance(0.2);
    lines.push(
      `${directory ? "drwxr-xr-x" : "-rw-r--r--"} ${directory ? random.int(2, 9) : 1} dev staff ${String(random.int(60, 98000)).padStart(7)} Mar ${String(random.int(1, 28)).padStart(2)} ${String(random.int(0, 23)).padStart(2, "0")}:${String(random.int(0, 59)).padStart(2, "0")} ${random.pick(ENTITIES)}-${random.pick(VERBS)}${directory ? "" : random.pick([".ts", ".test.ts", ".md"])}`,
    );
  }
  return lines.join("\n");
}

/** Structured hits, as an MCP code-search server returns them. */
export function structuredHits(random: Random, count: number, indent?: number): string {
  const symbol = `${random.pick(VERBS)}${capitalize(random.pick(ENTITIES))}`;
  return JSON.stringify(
    {
      query: symbol,
      took_ms: random.int(3, 90),
      hits: Array.from({ length: count }, () => ({
        repository: "harbor/api",
        path: sourcePath(random),
        line: random.int(1, 600),
        score: Number(random.decimal(0, 19, 6)),
        language: "TypeScript",
        snippet: sourceLine(random, symbol).trim(),
      })),
      truncated: false,
    },
    null,
    indent,
  );
}

/** Prose results of a documentation search tool. */
export function webResults(random: Random, count: number): string {
  return Array.from({ length: count }, (_, index) => {
    const topic = `${random.pick(VERBS)} ${random.pick(ADJECTIVES)} ${random.pick(ENTITIES)}`;
    return [
      `${index + 1}. How to ${topic} records safely`,
      `   URL: https://docs.freight.example/guides/${topic.replaceAll(" ", "-")}`,
      `   Published: 2026-0${random.int(1, 3)}-${random.int(10, 28)}`,
      `   ${random.sample(SENTENCES, random.int(2, 4)).join(" ")}`,
    ].join("\n");
  }).join("\n\n");
}
