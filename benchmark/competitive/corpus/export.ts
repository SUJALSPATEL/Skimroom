/**
 * Writes the corpus texts to a directory for reading, one file per tool output.
 *
 *   npx tsx benchmark/competitive/corpus/export.ts <directory>
 *
 * `--freeze` writes FROZEN.json instead and refuses to change an existing one;
 * `--freeze-2` adds the section for version 2 under the same rule.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildCorpus, describeCorpus } from "./index.js";
import { buildVersion2Additions, describeVersion2 } from "./version-2.js";

const target = process.argv[2];
const first = buildCorpus();
const additions = buildVersion2Additions(first);
const items = [...first, ...additions];
if (target === "--freeze") {
  const path = fileURLToPath(new URL("./FROZEN.json", import.meta.url));
  if (existsSync(path)) {
    throw new Error("FROZEN.json exists. Frozen items never change; add a new version.");
  }
  writeFileSync(path, `${JSON.stringify(describeCorpus(first), null, 2)}\n`);
  console.log(`Froze ${String(first.length)} items.`);
} else if (target === "--freeze-2") {
  const path = fileURLToPath(new URL("./FROZEN.json", import.meta.url));
  const frozen = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (frozen["version2"] !== undefined) {
    throw new Error("Version 2 is frozen. Add a new version instead.");
  }
  writeFileSync(
    path,
    `${JSON.stringify({ ...frozen, version2: describeVersion2(additions) }, null, 2)}\n`,
  );
  console.log(`Froze ${String(additions.length)} additions.`);
} else if (target === undefined) {
  throw new Error("Pass an output directory, or --freeze.");
} else {
  for (const item of items) {
    const directory = join(target, ...item.id.split("/"));
    mkdirSync(directory, { recursive: true });
    item.texts.forEach((text, index) => {
      writeFileSync(
        join(directory, `output-${String(index + 1).padStart(2, "0")}.txt`),
        text,
      );
    });
  }
  console.log(`Wrote ${String(items.length)} items to ${target}`);
}
