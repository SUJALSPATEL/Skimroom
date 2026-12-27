import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { ContentReference } from "../src/storage/content-store.js";
import {
  DurableContentStore,
  type DurableContentStoreOptions,
} from "../src/storage/durable-content-store.js";

const directories: string[] = [];
const real = { rename: fsPromises.rename, open: fsPromises.open };
/** Throws to make the operation on that path fail. */
let beforeRename: (target: string) => void = () => undefined;
let beforeOpen: (path: string) => void = () => undefined;

beforeAll(() => {
  fsPromises.rename = async (from, to) => {
    beforeRename(String(to));
    await real.rename(from, to);
  };
  fsPromises.open = async (path, ...rest) => {
    beforeOpen(String(path));
    return real.open(path, ...rest);
  };
  syncBuiltinESMExports();
});

afterAll(() => {
  Object.assign(fsPromises, real);
  syncBuiltinESMExports();
});

afterEach(() => {
  beforeRename = beforeOpen = () => undefined;
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function setup(options: Omit<DurableContentStoreOptions, "directory" | "now"> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-damage-"));
  directories.push(directory);
  let time = 1_000_000;
  const open = () => new DurableContentStore({ directory, now: () => time, ...options });
  return {
    directory,
    index: join(directory, "index.json"),
    store: open(),
    open,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

function blobPath(directory: string, reference: ContentReference): string {
  const digest = reference.slice(-64);
  return join(directory, "blobs", digest.slice(0, 2), digest);
}

interface RawIndex {
  version: number;
  entries: Record<string, { expiresAt?: number }>;
}

/**
 * Changes the index the way 0.1.0-alpha.1 does: staged in `tmp/`, no backup. It can
 * only do that after somebody deleted the format file, which keeps it out.
 */
function writeAsAlpha1(directory: string, change: (index: RawIndex) => void): void {
  const path = join(directory, "index.json");
  const { version, entries } = JSON.parse(readFileSync(path, "utf8")) as RawIndex;
  const index = { version, entries };
  change(index);
  rmSync(join(directory, "tmp"), { recursive: true });
  mkdirSync(join(directory, "tmp"));
  const staged = join(directory, "tmp", `1-${"a".repeat(32)}`);
  writeFileSync(staged, JSON.stringify(index));
  renameSync(staged, path);
}

/** A crash after everything before the `count`-th write of the index. */
function crashAtIndexWrite(count: number): void {
  let remaining = count;
  beforeRename = (target) => {
    if (basename(target) === "index.json" && (remaining -= 1) <= 0) {
      throw new Error("crashed");
    }
  };
}

function damagedCopies(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.startsWith("index.damaged-"));
}

const damages: [string, (path: string) => void][] = [
  [
    "unreadable",
    (path) => {
      writeFileSync(path, "{ not json");
    },
  ],
  [
    "zero-filled",
    (path) => {
      writeFileSync(path, Buffer.alloc(100));
    },
  ],
  [
    "missing",
    (path) => {
      unlinkSync(path);
    },
  ],
];

describe.each(damages)(
  "durable storage: expiry after an index is %s",
  (_name, damage) => {
    it("still refuses content that has expired, and serves the rest", async () => {
      const { index, directory, open, advance } = setup({ defaultTtlMs: 500 });
      const writer = open();
      const explicit = await writer.put("explicit TTL", { ttlMs: 100 });
      const byDefault = await writer.put("default TTL");
      const longer = await writer.put("longer TTL", { ttlMs: 10_000 });
      const never = await writer.put("no TTL", { ttlMs: 0 });
      const before = (await writer.listReferences()).entries;
      damage(index);

      const store = open();
      expect((await store.listReferences()).entries).toEqual(before);
      advance(1_000);
      for (const { reference } of [explicit, byDefault]) {
        expect(await store.has(reference)).toBe(false);
        await expect(store.get(reference)).rejects.toMatchObject({ code: "expired" });
        expect(existsSync(blobPath(directory, reference))).toBe(false);
      }
      expect((await store.get(longer.reference)).expiresAt).toBe(1_010_000);
      const original = await store.get(never.reference);
      expect(original.content).toBe("no TTL");
      expect(original).not.toHaveProperty("expiresAt");
      advance(10_000);
      await expect(store.get(longer.reference)).rejects.toMatchObject({
        code: "expired",
      });
    });

    it("refuses an original whose expiry nobody can tell, but keeps it", async () => {
      // As in a store that only alpha.1 has written: there is no backup.
      const { index, directory, store } = setup();
      const { reference } = await store.put("unknown");
      rmSync(join(directory, "index.backup.json"), { force: true });
      damage(index);

      const refused = { name: "ContentExpiryUnknownError", code: "storage-failure" };
      await expect(store.get(reference)).rejects.toMatchObject(refused);
      expect(await store.has(reference)).toBe(false);
      await store.put("another");
      for (let run = 0; run < 2; run += 1) {
        expect(await store.prune()).toMatchObject({
          removedOrphanBlobs: 0,
          preservedBlobs: 1,
        });
      }
      await expect(store.get(reference)).rejects.toMatchObject(refused);
      expect(damagedCopies(directory)).toHaveLength(1);

      // Storing it again says how long it may be kept from now on.
      expect((await store.put("unknown")).deduplicated).toBe(false);
      expect((await store.get(reference)).content).toBe("unknown");
    });

    it("does not trust its backup after alpha.1 changed an expiry", async () => {
      const { index, directory, store, advance } = setup();
      const { reference, digest } = await store.put("shortened by alpha.1");
      const shorten = (raw: RawIndex) => {
        Object.assign(raw.entries[digest] ?? {}, { expiresAt: 1_000_100 });
      };
      writeAsAlpha1(directory, shorten);
      damage(index);
      advance(1_000);
      await expect(store.get(reference)).rejects.toMatchObject({
        name: "ContentExpiryUnknownError",
      });
    });

    it("knows an expiry that alpha.1 changed once this version has written", async () => {
      const { index, directory, store, advance } = setup();
      const { reference, digest } = await store.put("shortened by alpha.1");
      writeAsAlpha1(directory, (raw) => {
        Object.assign(raw.entries[digest] ?? {}, { expiresAt: 1_000_100 });
      });
      await store.put("written by this version");
      damage(index);
      expect((await store.get(reference)).expiresAt).toBe(1_000_100);
      advance(1_000);
      await expect(store.get(reference)).rejects.toMatchObject({ code: "expired" });
    });
  },
);

/** Damage that leaves valid JSON behind. All expiries are 1_000_100. */
const subtleDamages: [string, (raw: string) => string][] = [
  ["a renamed key", (raw) => raw.replace('"expiresAt"', '"expiresAu"')],
  ["a changed digit", (raw) => raw.replace('"expiresAt":1000100', '"expiresAt":9000100')],
  ["a missing expiry", (raw) => raw.replace(',"expiresAt":1000100', "")],
  [
    "a blanked expiry",
    (raw) => raw.replace(',"expiresAt":1000100', (text) => " ".repeat(text.length)),
  ],
  [
    "a missing expiry and checksum",
    (raw) => raw.replace(/,"expiresAt":1000100|,"checksum":"\w+"/g, ""),
  ],
];

describe.each(subtleDamages)("durable storage: an index with %s", (_name, change) => {
  function damage(path: string): void {
    const raw = readFileSync(path, "utf8");
    const damaged = change(raw);
    expect(damaged).not.toBe(raw);
    JSON.parse(damaged);
    writeFileSync(path, damaged);
  }

  it("takes the expiry from the backup", async () => {
    const { index, directory, store, open, advance } = setup();
    const { reference } = await store.put("secret", { ttlMs: 100 });
    damage(index);
    expect((await open().get(reference)).expiresAt).toBe(1_000_100);

    await open().put("a write must not copy the damage to the backup");
    expect(damagedCopies(directory).length).toBeGreaterThan(0);
    unlinkSync(index);
    advance(1_000);
    await expect(open().get(reference)).rejects.toMatchObject({ code: "expired" });
  });

  it("does not trust a backup that is damaged like this", async () => {
    const { index, directory, store, open, advance } = setup();
    const { reference } = await store.put("secret", { ttlMs: 100 });
    damage(join(directory, "index.backup.json"));
    unlinkSync(index);
    advance(1_000);
    await expect(open().get(reference)).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });
  });
});

it("durable storage: refuses what a changed index says when there is no backup", async () => {
  const changes = subtleDamages
    .slice(0, 4)
    .flatMap(([name, change]) => [
      [name, change] as const,
      [`${name}, and text after it`, (raw: string) => `${change(raw)}\n\0`] as const,
      [
        `${name}, and a damaged checksum key`,
        (raw: string) => change(raw).replace('"checksum"', '"checksuM"'),
      ] as const,
    ]);
  for (const [name, change] of [
    ...changes,
    ...subtleDamages
      .slice(0, 4)
      .map(
        ([name, change]) =>
          [
            `${name}, and no last brace`,
            (raw: string) => change(raw).slice(0, -1),
          ] as const,
      ),
  ]) {
    const { index, directory, store, advance } = setup();
    const { reference } = await store.put("secret", { ttlMs: 100 });
    unlinkSync(join(directory, "index.backup.json"));
    writeFileSync(index, change(readFileSync(index, "utf8")));
    advance(1_000);
    await expect(store.get(reference), name).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });
    expect(existsSync(blobPath(directory, reference))).toBe(true);
  }
});

it("durable storage: an index is intact with an added line break, mark, or field", async () => {
  const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
  const changes: ((raw: string) => string)[] = [
    (raw) => `${raw}\r\n`,
    (raw) => `\uFEFF${raw}`,
    (raw) => {
      const text = raw
        .replace(/,"checksum":"\w+"/, "")
        .replace('"bytes"', '"addedLater":1,"bytes"');
      return `${text.slice(0, -1)},"checksum":"${digestOf(text)}"}`;
    },
  ];
  for (const change of changes) {
    const { index, directory, store } = setup();
    const { reference } = await store.put("original", { ttlMs: 100 });
    unlinkSync(join(directory, "index.backup.json"));
    writeFileSync(index, change(readFileSync(index, "utf8")));
    expect((await store.get(reference)).expiresAt).toBe(1_000_100);
    await store.put("next");
    expect((await store.get(reference)).content).toBe("original");
    expect(damagedCopies(directory)).toEqual([]);
  }
});

it("durable storage: takes nothing from a cut-off index without a backup", async () => {
  // At 79 the checksum is gone and only the end of the entries is left; at 80 they
  // are cut off too. No entry can prove that its expiry is what was written.
  for (const missing of [1, 2, 3, 40, 67, 68, 78, 79, 80, 120]) {
    const { index, directory, store, advance } = setup();
    const { reference } = await store.put("original", { ttlMs: 100 });
    unlinkSync(join(directory, "index.backup.json"));
    writeFileSync(index, readFileSync(index, "utf8").slice(0, -missing));
    for (const time of ["before", "after"]) {
      await expect(
        store.get(reference),
        `${String(missing)}, ${time}`,
      ).rejects.toMatchObject({ name: "ContentExpiryUnknownError" });
      advance(1_000);
    }
    expect(existsSync(blobPath(directory, reference))).toBe(true);
  }
});

it("durable storage: an upgraded store does not accept an index without a checksum", async () => {
  // Damage to an expiry and the checksum together, in every way that leaves an index
  // that alpha.1 could have written, and with the backup missing or damaged as well.
  const withoutChecksum = (raw: string) => raw.replace(/,"checksum":"\w+"/, "");
  for (const change of [
    withoutChecksum,
    (raw: string) => withoutChecksum(raw).replace(":1000100", ":9000100"),
    (raw: string) => withoutChecksum(raw).replace(',"expiresAt":1000100', ""),
  ]) {
    for (const damageBackup of [
      unlinkSync,
      (path: string) => {
        writeFileSync(path, change(readFileSync(path, "utf8")));
      },
    ]) {
      const { index, directory, store, open, advance } = setup();
      const { reference } = await store.put("secret", { ttlMs: 100 });
      damageBackup(join(directory, "index.backup.json"));
      writeFileSync(index, change(readFileSync(index, "utf8")));
      advance(1_000);
      const refused = { name: "ContentExpiryUnknownError" };
      await expect(open().get(reference)).rejects.toMatchObject(refused);
      await open().put("a write must not make the damage look intact");
      await expect(open().get(reference)).rejects.toMatchObject(refused);
    }
  }
});

it("durable storage: does not take an unknown field of an alpha.1 index for no expiry", async () => {
  const { index, directory, store, advance } = setup();
  const { reference } = await store.put("secret", { ttlMs: 100 });
  unlinkSync(join(directory, "index.backup.json"));
  writeAsAlpha1(directory, () => undefined);
  writeFileSync(index, readFileSync(index, "utf8").replace("expiresAt", "expiresAu"));
  advance(1_000);
  await expect(store.get(reference)).rejects.toMatchObject({
    name: "ContentExpiryUnknownError",
  });
});

it("durable storage: a damaged index does not bring back what was being deleted", async () => {
  const { index, store } = setup();
  const { reference } = await store.put("deleted");
  crashAtIndexWrite(1);
  await expect(store.delete(reference)).rejects.toThrow("crashed");
  beforeRename = () => undefined;
  writeFileSync(index, readFileSync(index, "utf8").replace('"bytes":7', '"bytes":8'));
  expect((await store.listReferences()).entries).toEqual([]);
});

it("durable storage: content whose first write was interrupted is not found", async () => {
  const { store } = setup();
  await store.put("other");
  crashAtIndexWrite(1);
  await expect(store.put("interrupted")).rejects.toThrow("crashed");
  beforeRename = () => undefined;
  const digest = createHash("sha256").update("interrupted").digest("hex");
  const reference = `skimroom://v1/${digest}` as ContentReference;
  await expect(store.get(reference)).rejects.toMatchObject({ code: "not-found" });
});

it("durable storage: an interrupted first write after alpha.1 is not damage", async () => {
  const { directory, store, open } = setup();
  const { reference } = await store.put("original");
  writeAsAlpha1(directory, () => undefined);
  // The index gets its checksum first, then the backup, then the new entry.
  crashAtIndexWrite(2);
  await expect(store.put("interrupted")).rejects.toThrow("crashed");
  beforeRename = () => undefined;
  expect((await open().get(reference)).content).toBe("original");
  await open().put("next");
  expect(damagedCopies(directory)).toEqual([]);
});

describe("durable storage: expiry changes interrupted by a crash", () => {
  it("still refuses an unknown expiry after storing the content again failed", async () => {
    const { index, directory, store, open, advance } = setup();
    const { reference } = await store.put("secret", { ttlMs: 100 });
    unlinkSync(index);
    unlinkSync(join(directory, "index.backup.json"));
    advance(1_000);
    crashAtIndexWrite(1);
    await expect(store.put("secret")).rejects.toThrow("crashed");
    beforeRename = () => undefined;
    await expect(open().get(reference)).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });

    await store.put("secret");
    unlinkSync(index);
    expect((await open().get(reference)).content).toBe("secret");
  });

  it.each([
    ["extending", 100, 10_000],
    ["removing", 100, 0],
    ["shortening", 10_000, 100],
  ])("never keeps content for longer when %s a TTL fails", async (_name, from, to) => {
    const { index, store, advance } = setup();
    const { reference } = await store.put("content", { ttlMs: from });
    crashAtIndexWrite(1);
    await expect(store.put("content", { ttlMs: to })).rejects.toThrow("crashed");
    beforeRename = () => undefined;
    unlinkSync(index);
    expect((await store.get(reference)).expiresAt).toBe(1_000_100);
    advance(200);
    await expect(store.get(reference)).rejects.toMatchObject({ code: "expired" });
  });

  it.each([
    ["extended", 10_000, 1_010_000],
    ["removed", 0, undefined],
  ])("uses the new expiry after a TTL was %s", async (_name, ttlMs, expiresAt) => {
    const { index, store } = setup();
    const { reference } = await store.put("content", { ttlMs: 100 });
    await store.put("content", { ttlMs });
    unlinkSync(index);
    expect((await store.get(reference)).expiresAt).toBe(expiresAt);
  });
});

describe("durable storage: corrupt blobs", () => {
  it("replaces a corrupt blob when the same content is stored again", async () => {
    const { directory, store } = setup();
    const { reference } = await store.put("good content", { ttlMs: 500 });
    writeFileSync(blobPath(directory, reference), "bad content!");

    expect(await store.put("good content")).toMatchObject({
      reference,
      deduplicated: false,
    });
    // The repair must not drop the expiry that applies.
    expect(await store.get(reference)).toMatchObject({
      content: "good content",
      expiresAt: 1_000_500,
    });
    expect((await store.put("good content")).deduplicated).toBe(true);
  });

  it("repairs a corrupt blob once when many writers notice it", async () => {
    const { directory, store, open } = setup();
    const { reference } = await store.put("shared");
    writeFileSync(blobPath(directory, reference), "damaged");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => open().put("shared")),
    );
    expect(results.filter((result) => !result.deduplicated)).toHaveLength(1);
    expect((await store.get(reference)).content).toBe("shared");
  });

  it("reports a blob it cannot read instead of replacing it", async () => {
    const { directory, store } = setup();
    const { reference } = await store.put("unreadable for now");
    const path = blobPath(directory, reference);
    beforeOpen = (opened) => {
      if (opened === path) {
        throw Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
      }
    };
    await expect(store.put("unreadable for now")).rejects.toMatchObject({
      code: "storage-failure",
    });
    beforeOpen = () => undefined;
    expect((await store.get(reference)).content).toBe("unreadable for now");
  });
});

describe("durable storage: prune() and unlisted originals", () => {
  it("keeps every original when the index is missing", async () => {
    const { directory, index, store } = setup();
    const { reference } = await store.put("original");
    unlinkSync(index);
    expect((await store.prune()).removedOrphanBlobs).toBe(0);
    expect(existsSync(blobPath(directory, reference))).toBe(true);
    expect((await store.get(reference)).content).toBe("original");
  });

  it("keeps originals after alpha.1 replaced a damaged index", async () => {
    const { directory, store } = setup();
    const { reference } = await store.put("dropped by alpha.1");
    writeAsAlpha1(directory, (raw) => {
      raw.entries = {};
    });
    expect(await store.prune()).toMatchObject({
      removedOrphanBlobs: 0,
      preservedBlobs: 1,
    });
    await expect(store.get(reference)).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });
  });

  it("keeps an original that alpha.1 extended and then dropped", async () => {
    const { directory, store, advance } = setup();
    const { reference } = await store.put("extended by alpha.1", { ttlMs: 50 });
    writeAsAlpha1(directory, (raw) => {
      raw.entries = {};
    });
    advance(1_000);
    expect(await store.prune()).toMatchObject({ removedOrphanBlobs: 0 });
    expect(existsSync(blobPath(directory, reference))).toBe(true);
    await expect(store.get(reference)).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });
  });

  it("is not misled when alpha.1 stores an original again after dropping all", async () => {
    const { directory, store, advance } = setup();
    const { reference } = await store.put("extended by alpha.1", { ttlMs: 50 });
    const again = await store.put("stored again");
    writeAsAlpha1(directory, ({ entries }) => {
      Reflect.deleteProperty(entries, reference.slice(-64));
      Object.assign(entries[again.digest] ?? {}, { storedAt: 1_000_001 });
    });
    advance(1_000);
    expect(await store.prune()).toMatchObject({ removedOrphanBlobs: 0 });
    expect(existsSync(blobPath(directory, reference))).toBe(true);
  });

  it("does not mistake a new store, or a crash during its first write, for damage", async () => {
    const { directory, store } = setup();
    const nothing = {
      removedEntries: 0,
      removedOrphanBlobs: 0,
      removedTemporaryFiles: 0,
    };
    await store.initialize();
    expect(await store.size()).toBe(0);
    // The first write creates an empty index, then the blob, then its entry.
    crashAtIndexWrite(2);
    await expect(store.put("first")).rejects.toThrow("crashed");
    beforeRename = () => undefined;
    expect(await store.prune()).toEqual({ ...nothing, removedOrphanBlobs: 1 });
    expect(damagedCopies(directory)).toEqual([]);

    const empty = setup();
    expect(await empty.store.prune()).toEqual(nothing);
    expect(damagedCopies(empty.directory)).toEqual([]);
  });
});
