import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ContentStorageError } from "./content-store.js";

/*
 * Which versions may use a store directory
 * ========================================
 *
 * `tmp` is a directory in a store that 0.1.0-alpha.1 made: it stages its files
 * there. That version checks at the start of every operation, and again under the
 * lock before it changes anything, that `tmp` is a directory, and refuses the store
 * otherwise. A file of that name therefore locks it out, which nothing in the index
 * could do: alpha.1 replaces an index it does not understand with an empty one.
 *
 * The file states the format of the store, so that a later version can lock out
 * this one in the same way: by raising the number.
 */

/** A directory while 0.1.0-alpha.1 may use the store, and the format file after. */
export const FORMAT_FILE = "tmp";
export const STORE_FORMAT = 2;

export const FORMAT_FILE_CONTENT = `${JSON.stringify(
  {
    storeFormat: STORE_FORMAT,
    note:
      "This file replaces a directory that Skimroom 0.1.0-alpha.1 needs, so that it " +
      "cannot write to this store: mixing versions loses data. If an error message " +
      "sent you here, restart that Skimroom process with the current version. Do not " +
      "delete this file.",
  },
  undefined,
  2,
)}\n`;

/**
 * The format that a format file states. One that cannot be read counts as ours: a
 * later format is also recognizable by the version of its index.
 */
export function parseStoreFormat(raw: string): number {
  try {
    const { storeFormat } = (JSON.parse(raw) ?? {}) as { storeFormat?: unknown };
    return typeof storeFormat === "number" ? storeFormat : STORE_FORMAT;
  } catch {
    return STORE_FORMAT;
  }
}

export function newerStoreError(directory: string): ContentStorageError {
  return new ContentStorageError(
    `The store in ${directory} was written by a newer version of Skimroom. ` +
      "Update this one, or use another storage directory",
  );
}

/** What `inspectStoreFormat` found. */
export type StoreFormatStatus =
  /** No store yet. */
  | "none"
  /** Made by 0.1.0-alpha.1, which can still write to it. */
  | "legacy"
  | "current"
  | "newer"
  | "unreadable";

/** Reads the format of a store without changing anything. For `skimroom doctor`. */
export function inspectStoreFormat(directory: string): StoreFormatStatus {
  try {
    const path = join(directory, FORMAT_FILE);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isFile() === true) {
      const format = parseStoreFormat(readFileSync(path, "utf8"));
      return format > STORE_FORMAT ? "newer" : "current";
    }
    if (info !== undefined && !info.isDirectory()) return "unreadable";
    const index = lstatSync(join(directory, "index.json"), { throwIfNoEntry: false });
    return index === undefined ? "none" : "legacy";
  } catch {
    return "unreadable";
  }
}
