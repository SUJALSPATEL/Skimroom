/**
 * Writes the corpus texts to a directory for reading, one file per tool output.
 *
 *   npx tsx benchmark/competitive/corpus/export.ts <directory>
 *
 * `--freeze` writes FROZEN.json instead and refuses to change an existing one.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildCorpus, describeCorpus } from "./index.js";

const target = process.argv[2];
const items = buildCorpus();
if (target === "--freeze") {
  const path = fileURLToPath(new URL("./FROZEN.json", import.meta.url));
  if (existsSync(path)) {
    throw new Error("FROZEN.json exists. Frozen items never change; add a new version.");
  }
  writeFileSync(path, `${JSON.stringify(describeCorpus(items), null, 2)}\n`);
  console.log(`Froze ${String(items.length)} items.`);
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
