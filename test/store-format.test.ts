/**
 * Stores that 0.1.0-alpha.1 made or may still be using. That version refuses a store
 * whose `tmp` is not a directory, before it changes anything.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { ContentReference } from "../src/storage/content-store.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { inspectStoreFormat } from "../src/storage/store-format.js";

const NOW = 1_000_000;
const directories: string[] = [];
const realRename = fsPromises.rename;
let onRename: (from: string, to: string) => void = () => undefined;

beforeAll(() => {
  fsPromises.rename = async (from, to) => {
    onRename(String(from), String(to));
    await realRename(from, to);
  };
  syncBuiltinESMExports();
});

afterAll(() => {
  fsPromises.rename = realRename;
  syncBuiltinESMExports();
});

afterEach(() => {
  onRename = () => undefined;
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-format-"));
  directories.push(directory);
  return directory;
}

function open(directory: string, now = NOW): DurableContentStore {
  return new DurableContentStore({ directory, now: () => now });
}

/** A store as 0.1.0-alpha.1 leaves it: "expires" until NOW + 100, "stays" forever. */
function alpha1Store() {
  const directory = makeDirectory();
  const entries: Record<string, object> = {};
  const add = (content: string, expiry: object): ContentReference => {
    const digest = createHash("sha256").update(content).digest("hex");
    mkdirSync(join(directory, "blobs", digest.slice(0, 2)), { recursive: true });
    writeFileSync(join(directory, "blobs", digest.slice(0, 2), digest), content);
    entries[digest] = {
      digest,
      bytes: content.length,
      storedAt: NOW,
      lastAccessedAt: NOW,
      ...expiry,
    };
    return `skimroom://v1/${digest}` as ContentReference;
  };
  const expires = add("expires", { expiresAt: NOW + 100 });
  const stays = add("stays", {});
  mkdirSync(join(directory, "tmp"));
  writeFileSync(join(directory, "index.json"), JSON.stringify({ version: 1, entries }));
  return { directory, expires, stays };
}

function isLockedOut(directory: string): boolean {
  return lstatSync(join(directory, "tmp")).isFile();
}

function damagedCopies(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.startsWith("index.damaged-"));
}

/** Everything in a directory, to show that nothing was changed. */
function snapshot(directory: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, encoding: "utf8" })
      .filter((name) => lstatSync(join(directory, name)).isFile())
      .map((name) => [name, readFileSync(join(directory, name), "utf8")]),
  );
}

describe("store format: upgrading a store made by 0.1.0-alpha.1", () => {
  it("only reads the store until the first write, then locks alpha.1 out", async () => {
    const { directory, expires, stays } = alpha1Store();
    expect(inspectStoreFormat(directory)).toBe("legacy");
    const store = open(directory);
    await store.initialize();
    expect(await store.has(stays)).toBe(true);
    expect((await store.statistics()).entries).toBe(2);
    expect(isLockedOut(directory)).toBe(false);

    await store.put("new");
    expect(isLockedOut(directory)).toBe(true);
    expect(inspectStoreFormat(directory)).toBe("current");
    expect((await store.get(stays)).content).toBe("stays");
    expect((await store.get(expires)).expiresAt).toBe(NOW + 100);
    await expect(open(directory, NOW + 200).get(expires)).rejects.toMatchObject({
      code: "expired",
    });
    expect(damagedCopies(directory)).toEqual([]);
    expect(readdirSync(join(directory, "staging"))).toEqual([]);
  });

  it("locks alpha.1 out of a new store from the first write", async () => {
    const directory = makeDirectory();
    expect(inspectStoreFormat(directory)).toBe("none");
    await open(directory).put("first");
    expect(isLockedOut(directory)).toBe(true);
  });

  it("survives a crash at any step", async () => {
    let steps = 0;
    for (let crashAt = 1; ; crashAt += 1) {
      const { directory, expires, stays } = alpha1Store();
      steps = 0;
      onRename = () => {
        if ((steps += 1) >= crashAt) throw new Error("crashed");
      };
      const outcome = await open(directory)
        .put("new")
        .then(
          () => "stored",
          (error: unknown) => String(error),
        );
      onRename = () => undefined;
      if (outcome === "stored") break;
      expect(outcome).toContain("crashed");

      await open(directory).put("next");
      expect(isLockedOut(directory), String(crashAt)).toBe(true);
      expect((await open(directory).get(stays)).content).toBe("stays");
      expect((await open(directory).get(expires)).expiresAt).toBe(NOW + 100);
      expect(damagedCopies(directory), String(crashAt)).toEqual([]);
    }
    // Index, backup, moving tmp/, format file, then blob, backup and index of the write.
    expect(steps).toBe(7);
  });

  it("wins against a running alpha.1 process that recreates tmp/", async () => {
    const { directory } = alpha1Store();
    let recreated = 0;
    onRename = (_from, to) => {
      if (basename(to) === "tmp" && recreated < 3) {
        recreated += 1;
        mkdirSync(to);
      }
    };
    await open(directory).put("new");
    expect(recreated).toBe(3);
    expect(isLockedOut(directory)).toBe(true);
  });

  it("does not let alpha.1 commit what it had staged before the upgrade", async () => {
    const { directory, stays } = alpha1Store();
    const staged = join(directory, "tmp", "77-staged-by-a-running-process");
    onRename = (from) => {
      if (from === join(directory, "tmp")) writeFileSync(staged, "{}");
    };
    await open(directory).put("new");
    expect(() => {
      renameSync(staged, join(directory, "index.json"));
    }).toThrow();
    expect((await open(directory).get(stays)).content).toBe("stays");
    expect(readdirSync(join(directory, "staging"))).toEqual([]);
  });

  it("removes what alpha.1 had staged even if the upgrade was interrupted", async () => {
    for (const cleanUp of ["prune", "clear"] as const) {
      const { directory } = alpha1Store();
      onRename = (from, to) => {
        if (from === join(directory, "tmp")) {
          writeFileSync(join(from, "staged-by-alpha1"), "an original");
        }
        // Dies right after the move: put back what the clean-up removes.
        if (basename(to) === "tmp") {
          const moved = join(directory, "staging", `alpha1-tmp-${"0".repeat(16)}`);
          mkdirSync(moved, { recursive: true });
          writeFileSync(join(moved, "staged-by-alpha1"), "an original");
          throw new Error("crashed");
        }
      };
      await expect(open(directory).put("new")).rejects.toThrow("crashed");
      onRename = () => undefined;
      const result = await open(directory)[cleanUp]();
      if (cleanUp === "prune") expect(result).toMatchObject({ removedTemporaryFiles: 1 });
      expect(readdirSync(join(directory, "staging"))).toEqual([]);
    }
  });

  it("does not follow a link in the place of what an upgrade moved away", async () => {
    const directory = makeDirectory();
    const elsewhere = makeDirectory();
    writeFileSync(join(elsewhere, "not-ours"), "");
    await open(directory).put("content");
    const link = join(directory, "staging", `alpha1-tmp-${"0".repeat(16)}`);
    symlinkSync(elsewhere, link, "junction");
    await open(directory).prune();
    await open(directory).clear();
    expect(readdirSync(elsewhere)).toEqual(["not-ours"]);
  });

  it("keeps the backup when the format file and the index are both gone", async () => {
    const directory = makeDirectory();
    const { reference } = await open(directory).put("original", { ttlMs: 100 });
    const backup = readFileSync(join(directory, "index.backup.json"), "utf8");
    unlinkSync(join(directory, "tmp"));
    unlinkSync(join(directory, "index.json"));
    await open(directory).put("new");
    await expect(open(directory).get(reference)).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });
    const copies = damagedCopies(directory).map((name) =>
      readFileSync(join(directory, name), "utf8"),
    );
    expect(copies).toContain(backup);
  });

  it("refuses a tmp entry that is a link", async () => {
    const { directory, stays } = alpha1Store();
    const elsewhere = makeDirectory();
    rmSync(join(directory, "tmp"), { recursive: true });
    symlinkSync(elsewhere, join(directory, "tmp"), "junction");
    await expect(open(directory).get(stays)).rejects.toThrow(/not a regular file/);
    await expect(open(directory).put("new")).rejects.toThrow(/not a regular file/);
    expect(inspectStoreFormat(directory)).toBe("unreadable");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("is not blocked by a directory that somebody put into tmp/", async () => {
    const { directory, stays } = alpha1Store();
    mkdirSync(join(directory, "tmp", "not-ours"));
    await open(directory).put("new");
    expect(isLockedOut(directory)).toBe(true);
    expect((await open(directory).get(stays)).content).toBe("stays");
  });

  it("refuses originals of an alpha.1 index that is damaged, and keeps them", async () => {
    const { directory, stays } = alpha1Store();
    const index = join(directory, "index.json");
    writeFileSync(index, readFileSync(index, "utf8").slice(0, -30));
    const refused = { name: "ContentExpiryUnknownError" };
    await expect(open(directory).get(stays)).rejects.toMatchObject(refused);
    await open(directory).put("new");
    await expect(open(directory).get(stays)).rejects.toMatchObject(refused);
    expect(await open(directory).prune()).toMatchObject({ preservedBlobs: 2 });
  });
});

describe("store format: a store of a later version", () => {
  function checksummed(file: object): string {
    const text = JSON.stringify(file);
    const checksum = createHash("sha256").update(text).digest("hex");
    return `${text.slice(0, -1)},"checksum":"${checksum}"}`;
  }

  it.each([
    [
      "its format file",
      (directory: string) => {
        writeFileSync(join(directory, "tmp"), JSON.stringify({ storeFormat: 3 }));
      },
    ],
    [
      "the version of its index",
      (directory: string) => {
        writeFileSync(
          join(directory, "index.json"),
          checksummed({ version: 2, entries: {} }),
        );
      },
    ],
    [
      "the version of its backup, when the index is missing",
      (directory: string) => {
        writeFileSync(
          join(directory, "index.backup.json"),
          checksummed({ version: 2, entries: {} }),
        );
        unlinkSync(join(directory, "index.json"));
      },
    ],
  ])("is refused and left alone because of %s", async (_name, makeNewer) => {
    const directory = makeDirectory();
    const { reference } = await open(directory).put("original");
    makeNewer(directory);
    const before = snapshot(directory);

    const store = open(directory);
    for (const operation of [
      () => store.initialize(),
      () => store.put("another"),
      () => store.get(reference),
      () => store.delete(reference),
      () => store.prune(),
      () => store.statistics(),
    ]) {
      await expect(operation()).rejects.toThrow(/newer version of Skimroom/);
    }
    expect(await store.has(reference)).toBe(false);
    expect(snapshot(directory)).toEqual(before);
    expect(existsSync(join(directory, "store.lock"))).toBe(false);
  });

  it("is noticed even by an operation that was already waiting for the lock", async () => {
    const directory = makeDirectory();
    await open(directory).put("original");
    const lock = join(directory, "store.lock");
    const record = { pid: process.pid, host: hostname(), token: "newer version" };
    writeFileSync(lock, JSON.stringify({ ...record, heartbeatAt: Date.now() }));
    const waiting = open(directory).clear();
    const outcome = expect(waiting).rejects.toThrow(/newer version of Skimroom/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    writeFileSync(join(directory, "tmp"), JSON.stringify({ storeFormat: 3 }));
    const before = snapshot(join(directory, "blobs"));
    unlinkSync(lock);
    await outcome;
    expect(snapshot(join(directory, "blobs"))).toEqual(before);
    expect(Object.keys(before)).toHaveLength(1);
  });

  it("does not get directories that it lacks", async () => {
    const directory = makeDirectory();
    writeFileSync(join(directory, "tmp"), JSON.stringify({ storeFormat: 3 }));
    await expect(open(directory).put("x")).rejects.toThrow(/newer version of Skimroom/);
    expect(readdirSync(directory)).toEqual(["tmp"]);
  });
});
