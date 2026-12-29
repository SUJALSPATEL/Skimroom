/** Loads evaluation items from a folder and checks them against a frozen manifest. */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

import type { StatedFacts } from "./questions.js";

/** Environment variable that names the held-out folder. */
export const HELDOUT_ENV = "SKIMROOM_HELDOUT_DIR";

export type Provider = "anthropic" | "openai" | "gemini";

export type QualityItem = {
  readonly id: string;
  readonly family: string;
  readonly facts: StatedFacts;
} & (
  | { readonly kind: "text"; readonly content: string }
  | { readonly kind: "request"; readonly provider: Provider; readonly body: string }
);

/** Hashes and counts of a frozen dataset. It carries no content. */
export interface DatasetManifest {
  readonly name: string;
  readonly generatorVersion: string;
  /** The frozen version that this one corrects, and why. */
  readonly replaces?: {
    readonly version: number;
    readonly digest: string;
    readonly reason: string;
  };
  readonly items: number;
  readonly bytes: number;
  readonly families: Readonly<Record<string, number>>;
  readonly digest: string;
  readonly files: Readonly<Record<string, string>>;
}

const CONTENT_KEYS = ["content", "text", "output", "original"] as const;
const PROVIDERS: ReadonlySet<unknown> = new Set(["anthropic", "openai", "gemini"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function asItem(value: unknown, id: string, family: string): QualityItem | undefined {
  if (!isRecord(value) || typeof value["id"] !== "string") {
    return undefined;
  }
  const common = {
    id: value["id"] || id,
    family: typeof value["family"] === "string" ? value["family"] : family,
    facts: isRecord(value["facts"]) ? (value["facts"] as StatedFacts) : {},
  };
  const body = value["body"];
  if (body !== undefined && PROVIDERS.has(value["provider"])) {
    return {
      ...common,
      kind: "request",
      provider: value["provider"] as Provider,
      body: typeof body === "string" ? body : JSON.stringify(body),
    };
  }
  const key = CONTENT_KEYS.find((name) => typeof value[name] === "string");
  return key === undefined
    ? undefined
    : { ...common, kind: "text", content: value[key] as string };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One file is one wrapped item, a JSONL list of items, or raw tool output. */
function readItems(root: string, path: string): QualityItem[] {
  const text = readFileSync(path, "utf8");
  const name = relative(root, path).replaceAll("\\", "/");
  const family = basename(dirname(path));
  if (path.endsWith(".jsonl")) {
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    const items = lines.map((line, at) =>
      asItem(parse(line), `${name}#${String(at)}`, basename(path, ".jsonl")),
    );
    if (items.length > 0 && items.every((item) => item !== undefined)) {
      return items;
    }
  }
  const wrapped = path.endsWith(".json") ? asItem(parse(text), name, family) : undefined;
  return [wrapped ?? { id: name, family, facts: {}, kind: "text", content: text }];
}

/** Loads every item below `folder` (or below its `items` folder), in name order. */
export function loadDataset(folder: string): QualityItem[] {
  if (!existsSync(folder)) {
    throw new Error("The dataset folder does not exist.");
  }
  const root = existsSync(join(folder, "items")) ? join(folder, "items") : folder;
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && !/^(?:manifest|frozen|readme|package)\b/i.test(entry.name),
    )
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .flatMap((path) => readItems(root, path));
}

const sha256 = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Returns the names of files that are missing, added, or changed. */
export function verifyDataset(folder: string, manifest: DatasetManifest): string[] {
  const root = join(folder, "items");
  const present = new Set(readdirSync(root));
  const problems = Object.entries(manifest.files)
    .filter(
      ([name, hash]) =>
        !present.delete(name) || sha256(readFileSync(join(root, name))) !== hash,
    )
    .map(([name]) => name);
  const digest = sha256(
    Object.entries(manifest.files)
      .map(([name, hash]) => `${hash}  ${name}\n`)
      .join(""),
  );
  return [...problems, ...present, ...(digest === manifest.digest ? [] : ["(digest)"])];
}
