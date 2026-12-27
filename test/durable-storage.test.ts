import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ContentEncodingError,
  ContentExpiredError,
  ContentIntegrityError,
  ContentLimitError,
  ContentNotFoundError,
  ContentStorageError,
  ContentStoreConfigurationError,
  type ContentReference,
} from "../src/storage/content-store.js";
import {
  DurableContentStore,
  type DurableContentStoreOptions,
} from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

const directories: string[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-durable-"));
  directories.push(directory);
  return directory;
}

function openStore(
  directory: string,
  options: Omit<DurableContentStoreOptions, "directory"> = {},
): DurableContentStore {
  return new DurableContentStore({ directory, ...options });
}

function fixedClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function digestOf(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function blobPath(directory: string, content: string): string {
  const digest = digestOf(content);
  return join(directory, "blobs", digest.slice(0, 2), digest);
}

function indexPath(directory: string): string {
  return join(directory, "index.json");
}

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("DurableContentStore: configuration and initialization", () => {
  it("does not touch the filesystem until first use", async () => {
    const directory = join(makeDirectory(), "not-created-yet");
    const store = openStore(directory);
    expect(store.directory).toBe(directory);
    // Construction is lazy; initialize creates the layout explicitly.
    await store.initialize();
    expect(await store.size()).toBe(0);
    expect(await store.bytes()).toBe(0);
  });

  it("rejects an empty or invalid directory", () => {
    expect(() => new DurableContentStore({ directory: "" })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => new DurableContentStore({ directory: "   " })).toThrow(
      ContentStoreConfigurationError,
    );
  });

  it("validates capacity and lock settings like the in-memory store", () => {
    const directory = makeDirectory();
    expect(() => openStore(directory, { maxEntries: 0 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => openStore(directory, { maxBytes: -1 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => openStore(directory, { maxEntryBytes: 0 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => openStore(directory, { maxBytes: 10, maxEntryBytes: 20 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => openStore(directory, { defaultTtlMs: -5 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => openStore(directory, { lockTimeoutMs: -1 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => openStore(directory, { staleLockMs: 0 })).toThrow(
      ContentStoreConfigurationError,
    );
  });

  it("rejects a storage root that is an existing regular file", async () => {
    const directory = join(makeDirectory(), "file");
    writeFileSync(directory, "not a directory");
    const store = openStore(directory);
    await expect(store.initialize()).rejects.toThrow(ContentStorageError);
    await expect(store.put("content")).rejects.toThrow(ContentStorageError);
  });

  it("rejects a storage root whose parent is a regular file", async () => {
    const parent = join(makeDirectory(), "parent");
    writeFileSync(parent, "not a directory");
    const store = openStore(join(parent, "store"));
    await expect(store.initialize()).rejects.toThrow(ContentStorageError);
  });

  it("allows a symlinked storage root that resolves to a directory", async () => {
    const target = makeDirectory();
    const linkParent = makeDirectory();
    const link = join(linkParent, "link");
    try {
      symlinkSync(target, link, "junction");
    } catch {
      // Platforms without symlink permission: nothing to assert.
      return;
    }
    const store = openStore(link);
    const retained = await store.put("through a link");
    expect((await store.get(retained.reference)).content).toBe("through a link");
  });

  it("refuses a symlinked managed directory inside the store", async () => {
    const directory = makeDirectory();
    const elsewhere = makeDirectory();
    try {
      mkdirSync(directory);
      symlinkSync(elsewhere, join(directory, "blobs"), "junction");
    } catch {
      return;
    }
    const store = openStore(directory);
    await expect(store.put("content")).rejects.toThrow(/symbolic link/);
  });

  it("refuses a symlink planted at a blob path", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const content = "sensitive original";
    const retained = await store.put(content);
    const target = blobPath(directory, content);
    const outside = join(makeDirectory(), "outside.txt");
    writeFileSync(outside, content);
    await rm(target);
    try {
      symlinkSync(outside, target, "file");
    } catch {
      return;
    }
    await expect(store.get(retained.reference)).rejects.toThrow(ContentStorageError);
    await expect(store.delete(retained.reference)).resolves.toBe(true);
    // The symlink itself must not have been removed by the delete attempt.
    expect(await readFile(outside, "utf8")).toBe(content);
  });

  it("does not delete through a link in the place of a blob directory", async () => {
    const directory = makeDirectory();
    let time = 1_000;
    const store = openStore(directory, { now: () => time });
    const { digest, reference } = await store.put("original", { ttlMs: 100 });
    const outside = makeDirectory();
    writeFileSync(join(outside, digest), "original");
    const shard = join(directory, "blobs", digest.slice(0, 2));
    await rm(shard, { recursive: true });
    symlinkSync(outside, shard, "junction");
    time += 1_000;
    await expect(store.get(reference)).rejects.toThrow(ContentExpiredError);
    await store.delete(reference);
    await store.prune();
    expect(readdirSync(outside)).toEqual([digest]);
  });

  it("refuses to write a blob over a directory planted at its path", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const content = "directory target";
    const target = blobPath(directory, content);
    await store.initialize();
    mkdirSync(target, { recursive: true });
    await expect(store.put(content)).rejects.toThrow(ContentStorageError);
  });
});

describe("DurableContentStore: persistence across restarts", () => {
  it("keeps originals retrievable after reopening the directory", async () => {
    const directory = makeDirectory();
    const content = '{"log":"first line\\nsecond line"}';
    let reference: ContentReference;
    {
      const first = openStore(directory);
      const retained = await first.put(content);
      reference = retained.reference;
      expect((await first.get(reference)).content).toBe(content);
    }

    // Simulated restart: a brand-new instance on the same directory.
    const second = openStore(directory);
    const stored = await second.get(reference);
    expect(stored.content).toBe(content);
    expect(stored.reference).toBe(reference);
    expect(stored.digest).toBe(digestOf(content));
    expect(stored.bytes).toBe(Buffer.byteLength(content, "utf8"));
    expect(stored.storedAt).toBeGreaterThan(0);
    expect(await second.has(reference)).toBe(true);
    expect(await second.size()).toBe(1);
    expect(await second.bytes()).toBe(Buffer.byteLength(content, "utf8"));
  });

  it("persists several entries and multi-byte content", async () => {
    const directory = makeDirectory();
    const entries = ["plain", "日本語のログ", "emoji 😀 content", ""];
    const refs: ContentReference[] = [];
    for (const content of entries) {
      refs.push((await openStore(directory).put(content)).reference);
    }
    const reopened = openStore(directory);
    for (let i = 0; i < entries.length; i += 1) {
      const ref = refs[i];
      if (ref === undefined) throw new Error("missing reference");
      expect((await reopened.get(ref)).content).toBe(entries[i]);
    }
    expect(await reopened.size()).toBe(entries.length);
  });

  it("keeps content alive when the same process creates a second instance", async () => {
    const directory = makeDirectory();
    const first = openStore(directory);
    const second = openStore(directory);
    const retained = await first.put("shared directory");
    expect((await second.get(retained.reference)).content).toBe("shared directory");
    // A write through the second instance is visible to the first.
    const other = await second.put("second writer");
    expect((await first.get(other.reference)).content).toBe("second writer");
  });
});

describe("DurableContentStore: deduplication and metadata", () => {
  it("deduplicates identical content and stores one blob", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const first = await store.put("same content");
    const second = await store.put("same content");

    expect(second.reference).toBe(first.reference);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(await store.size()).toBe(1);
    expect(await store.bytes()).toBe(Buffer.byteLength("same content", "utf8"));
  });

  it("distinguishes different content by reference", async () => {
    const store = openStore(makeDirectory());
    const a = await store.put("a");
    const b = await store.put("b");
    expect(a.reference).not.toBe(b.reference);
    expect(await store.size()).toBe(2);
  });

  it("rejects strings that are not well-formed Unicode", async () => {
    const store = openStore(makeDirectory());
    await expect(store.put("\uD800")).rejects.toThrow(ContentEncodingError);
    await expect(store.put("a\uDC00b")).rejects.toThrow(ContentEncodingError);
    expect(await store.size()).toBe(0);
    await expect(store.put("�")).resolves.toBeDefined();
    await expect(store.put("😀")).resolves.toBeDefined();
  });

  it("re-stores content when the index entry exists but its blob vanished", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const retained = await store.put("recover me");
    await unlink(blobPath(directory, "recover me"));
    expect(await store.has(retained.reference)).toBe(false);

    const again = await store.put("recover me");
    expect(again.reference).toBe(retained.reference);
    expect(again.deduplicated).toBe(false);
    expect((await store.get(retained.reference)).content).toBe("recover me");
  });
});

describe("DurableContentStore: missing, invalid, and corrupt data", () => {
  it("throws ContentNotFoundError for an unknown reference", async () => {
    const store = openStore(makeDirectory());
    const reference = ("skimroom://v1/" + "b".repeat(64)) as ContentReference;
    await expect(store.get(reference)).rejects.toThrow(ContentNotFoundError);
    expect(await store.has(reference)).toBe(false);
  });

  it("reports false and does not throw from has() for unknown references", async () => {
    const store = openStore(makeDirectory());
    expect(await store.has(("skimroom://v1/" + "c".repeat(64)) as ContentReference)).toBe(
      false,
    );
  });

  it("detects a modified blob and refuses to serve it", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const original = "original payload";
    const retained = await store.put(original);

    // Simulate tampering or on-disk corruption.
    await writeFile(blobPath(directory, original), "tampered payload!", "utf8");

    await expect(store.get(retained.reference)).rejects.toThrow(ContentIntegrityError);
    // The corrupt entry is dropped, not left reachable.
    expect(await store.has(retained.reference)).toBe(false);
    expect(await store.size()).toBe(0);
    // And it does not come back after a reopen.
    const reopened = openStore(directory);
    await expect(reopened.get(retained.reference)).rejects.toThrow(ContentNotFoundError);
  });

  it("detects truncated content as corruption", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const original = "a long original payload for truncation";
    const retained = await store.put(original);
    await writeFile(blobPath(directory, original), "a long", "utf8");
    await expect(store.get(retained.reference)).rejects.toThrow(ContentIntegrityError);
  });

  it("treats a deleted blob as missing rather than integrity failure", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const original = "external deletion";
    const retained = await store.put(original);
    await unlink(blobPath(directory, original));
    await expect(store.get(retained.reference)).rejects.toThrow(ContentNotFoundError);
    expect(await store.has(retained.reference)).toBe(false);
    // prune({ removeMissing: true }) forgets the dangling index entry.
    const report = await store.prune({ removeMissing: true });
    expect(report.removedEntries).toBe(1);
    expect(await store.size()).toBe(0);
  });

  it("keeps every entry when some index entries are damaged", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    await store.put("intact", { ttlMs: 60_000 });
    const damaged = await store.put("damaged", { ttlMs: 90_000 });
    const before = (await store.listReferences()).entries;
    const index = JSON.parse(await readFile(indexPath(directory), "utf8")) as {
      entries: Record<string, { bytes: unknown }>;
    };
    Object.assign(index.entries[damaged.digest] ?? {}, { bytes: "not-a-number" });
    Object.assign(index.entries, { "not-a-digest": {} });
    await writeFile(indexPath(directory), JSON.stringify(index));

    await store.put("written afterwards");
    const after = (await store.listReferences()).entries;
    expect(after).toHaveLength(3);
    expect(after).toEqual(expect.arrayContaining([...before]));
    expect((await store.get(damaged.reference)).content).toBe("damaged");
  });

  it("treats an infinite TTL as no expiry and rejects one that is not a number", async () => {
    const directory = makeDirectory();
    for (const store of [openStore(directory), new InMemoryContentStore()]) {
      const { reference } = await store.put("kept", { ttlMs: Infinity });
      const original = await store.get(reference);
      expect(original.content).toBe("kept");
      expect(original.expiresAt).toBeUndefined();
      for (const ttlMs of [NaN, "1000", null, new Date(1_000)] as number[]) {
        await expect(async () => store.put("x", { ttlMs })).rejects.toThrow(
          "ttlMs must be a number",
        );
      }
      expect((await store.statistics()).entries).toBe(1);
    }
    expect((await openStore(directory).prune()).preservedBlobs).toBeUndefined();
  });

  it("does not take a damaged expiry for no expiry", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const { reference } = await store.put("secret", { ttlMs: 60_000 });
    const raw = await readFile(indexPath(directory), "utf8");
    await writeFile(indexPath(directory), raw.replace("expiresAt", "expiresBt") + "x");
    await rm(join(directory, "index.backup.json"), { force: true });
    await expect(store.get(reference)).rejects.toMatchObject({
      name: "ContentExpiryUnknownError",
    });
  });

  it.each([
    ["unreadable", "{ not json"],
    ["written by a newer version", JSON.stringify({ version: 2, entries: {} })],
  ])("preserves an index that is %s until the store is cleared", async (_name, raw) => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const { reference } = await store.put("kept");
    await writeFile(indexPath(directory), raw);
    await store.put("written afterwards");
    expect((await store.get(reference)).content).toBe("kept");

    const copies = readdirSync(directory).filter((name) => name.startsWith("index.d"));
    expect(copies).toHaveLength(1);
    expect(await readFile(join(directory, copies[0] ?? ""), "utf8")).toBe(raw);
    await store.clear();
    expect(readdirSync(directory).sort()).toEqual([
      "blobs",
      "index.backup.json",
      "index.json",
      "staging",
      "tmp",
    ]);
    expect(await store.has(reference)).toBe(false);
  });

  it("reads a store written by 0.1.0-alpha.1 and keeps its index format", async () => {
    const directory = makeDirectory();
    const content = "written by alpha.1";
    const digest = digestOf(content);
    const entry = { digest, bytes: 18, storedAt: 1_000, lastAccessedAt: 1_000 };
    mkdirSync(join(directory, "blobs", digest.slice(0, 2)), { recursive: true });
    writeFileSync(blobPath(directory, content), content);
    writeFileSync(
      indexPath(directory),
      JSON.stringify({ version: 1, entries: { [digest]: entry } }),
    );

    const store = openStore(directory, { now: () => 2_000 });
    const reference = `skimroom://v1/${digest}` as ContentReference;
    expect((await store.get(reference)).content).toBe(content);
    expect(JSON.parse(await readFile(indexPath(directory), "utf8"))).toEqual({
      version: 1,
      checksum: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      entries: { [digest]: { ...entry, lastAccessedAt: 2_000 } },
    });
  });
});

describe("DurableContentStore: TTL persistence and expired references", () => {
  it("persists expiry across a restart and reports ContentExpiredError", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const first = openStore(directory, { now: clock.now });
    const retained = await first.put("expiring", { ttlMs: 500 });
    expect((await first.get(retained.reference)).expiresAt).toBe(1_500);

    clock.advance(500);
    // A fresh instance must honour the persisted expiry.
    const second = openStore(directory, { now: clock.now });
    await expect(second.get(retained.reference)).rejects.toThrow(ContentExpiredError);
    // get() removes the expired entry, so a second lookup is a plain miss.
    await expect(second.get(retained.reference)).rejects.toThrow(ContentNotFoundError);
    await expect(second.has(retained.reference)).resolves.toBe(false);
  });

  it("honours the store default TTL across a restart", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const first = openStore(directory, { now: clock.now, defaultTtlMs: 100 });
    const retained = await first.put("default ttl");
    clock.advance(99);
    let second = openStore(directory, { now: clock.now, defaultTtlMs: 100 });
    expect(await second.has(retained.reference)).toBe(true);
    clock.advance(1);
    second = openStore(directory, { now: clock.now, defaultTtlMs: 100 });
    expect(await second.has(retained.reference)).toBe(false);
    await expect(second.get(retained.reference)).rejects.toThrow(ContentExpiredError);
  });

  it("lets an explicit zero TTL override a finite default and persist", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const first = openStore(directory, { now: clock.now, defaultTtlMs: 100 });
    const retained = await first.put("never expires", { ttlMs: 0 });
    clock.advance(10_000);
    const second = openStore(directory, { now: clock.now, defaultTtlMs: 100 });
    expect((await second.get(retained.reference)).content).toBe("never expires");
  });

  it("re-putting with a TTL refreshes expiry and persists it", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const first = openStore(directory, { now: clock.now });
    const retained = await first.put("refresh me", { ttlMs: 100 });
    clock.advance(80);
    await first.put("refresh me", { ttlMs: 100 });
    const second = openStore(directory, { now: clock.now });
    clock.advance(40);
    expect((await second.get(retained.reference)).content).toBe("refresh me");
    clock.advance(60);
    await expect(second.get(retained.reference)).rejects.toThrow(ContentExpiredError);
  });

  it("does not count expired entries toward size or bytes", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const store = openStore(directory, { now: clock.now });
    await store.put("transient", { ttlMs: 10 });
    clock.advance(11);
    expect(await store.size()).toBe(0);
    expect(await store.bytes()).toBe(0);
  });

  it("does not delete an original that was stored again while get() saw it expired", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const store = openStore(directory, { now: clock.now });
    const { reference } = await store.put("renewed", { ttlMs: 10 });
    clock.advance(20);
    // The write is queued first; the read decides from the index before it.
    const renewal = store.put("renewed", { ttlMs: 1_000 });
    await store.get(reference).catch(() => undefined);
    await renewal;
    expect((await store.get(reference)).content).toBe("renewed");
  });

  it("removes the blobs of expired entries when the next write drops them", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const store = openStore(directory, { now: clock.now });
    await store.put("short-lived", { ttlMs: 10 });
    clock.advance(20);
    await store.put("next");
    await expect(readFile(blobPath(directory, "short-lived"))).rejects.toThrow();
  });

  it("prune removes expired entries and their blobs", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const store = openStore(directory, { now: clock.now });
    const dead = await store.put("expired one", { ttlMs: 10 });
    const alive = await store.put("alive one", { ttlMs: 10_000 });
    clock.advance(50);

    const report = await store.prune();
    expect(report.removedEntries).toBe(1);
    await expect(store.get(dead.reference)).rejects.toThrow(ContentNotFoundError);
    expect((await store.get(alive.reference)).content).toBe("alive one");
    const reopened = openStore(directory, { now: clock.now });
    expect(await reopened.size()).toBe(1);
  });

  it("prune also removes orphaned blobs and abandoned temporary files", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    await store.put("kept");
    // A blob on disk with no index entry.
    const orphan = digestOf("orphan content");
    mkdirSync(join(directory, "blobs", orphan.slice(0, 2)), { recursive: true });
    writeFileSync(join(directory, "blobs", orphan.slice(0, 2), orphan), "orphan content");
    // A leftover temporary file from an interrupted write.
    writeFileSync(join(directory, "staging", "leftover.tmp"), "partial");

    const report = await store.prune();
    expect(report.removedOrphanBlobs).toBe(1);
    expect(report.removedTemporaryFiles).toBe(1);
    const cleaned = openStore(directory);
    expect(await cleaned.size()).toBe(1);
  });
});

describe("DurableContentStore: capacity limits and LRU eviction", () => {
  it("rejects content larger than maxEntryBytes", async () => {
    const store = openStore(makeDirectory(), { maxEntryBytes: 4, maxBytes: 16 });
    await expect(store.put("12345")).rejects.toThrow(ContentLimitError);
    try {
      await store.put("12345");
    } catch (error) {
      expect(error).toBeInstanceOf(ContentLimitError);
      expect((error as ContentLimitError).bytes).toBe(5);
      expect((error as ContentLimitError).limit).toBe(4);
    }
    expect(await store.size()).toBe(0);
  });

  it("rejects an entry that cannot fit aggregate capacity without writing", async () => {
    const directory = makeDirectory();
    const store = openStore(directory, { maxBytes: 4 });
    await expect(store.put("12345")).rejects.toThrow(ContentLimitError);
    expect(await store.size()).toBe(0);
    expect(await store.bytes()).toBe(0);
    // No blob file should exist for the rejected entry.
    await expect(readFile(blobPath(directory, "12345"))).rejects.toThrow();
  });

  it("keeps the just-stored entry when it exactly fills aggregate capacity", async () => {
    const store = openStore(makeDirectory(), { maxBytes: 4 });
    const retained = await store.put("abcd");
    expect(await store.has(retained.reference)).toBe(true);
    expect(await store.bytes()).toBe(4);
  });

  it("rejects a replacement write that would exceed capacity without evicting", async () => {
    const store = openStore(makeDirectory(), { maxBytes: 4 });
    const existing = await store.put("abcd");
    await expect(store.put("abcde")).rejects.toThrow(ContentLimitError);
    expect(await store.has(existing.reference)).toBe(true);
    expect(await store.bytes()).toBe(4);
  });

  it("evicts least-recently-used entries when maxEntries is exceeded", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const store = openStore(directory, { maxEntries: 2, now: clock.now });
    const a = await store.put("a");
    clock.advance(1);
    const b = await store.put("b");
    clock.advance(1);
    // Touch a so b becomes least recently used.
    await store.get(a.reference);
    clock.advance(1);
    const c = await store.put("c");

    expect(await store.size()).toBe(2);
    expect(await store.has(a.reference)).toBe(true);
    expect(await store.has(b.reference)).toBe(false);
    expect(await store.has(c.reference)).toBe(true);
    // The evicted blob was removed from disk too.
    await expect(readFile(blobPath(directory, "b"))).rejects.toThrow();
    // Eviction state survives a restart.
    const reopened = openStore(directory, { maxEntries: 2, now: clock.now });
    expect(await reopened.size()).toBe(2);
    expect(await reopened.has(c.reference)).toBe(true);
  });

  it("evicts by persisted recency after a restart", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const first = openStore(directory, { maxEntries: 2, now: clock.now });
    const a = await first.put("a");
    clock.advance(1);
    const b = await first.put("b");
    clock.advance(1);
    // Reading through a new instance must persist recency for a.
    const second = openStore(directory, { maxEntries: 2, now: clock.now });
    await second.get(a.reference);
    clock.advance(1);
    await second.put("c");
    expect(await second.has(a.reference)).toBe(true);
    expect(await second.has(b.reference)).toBe(false);
  });

  it("evicts least-recently-used entries to respect maxBytes", async () => {
    const directory = makeDirectory();
    const clock = fixedClock();
    const store = openStore(directory, { maxBytes: 10, now: clock.now });
    const a = await store.put("aaaa");
    clock.advance(1);
    await store.put("bbbb");
    clock.advance(1);
    const c = await store.put("cccc");

    expect(await store.has(a.reference)).toBe(false);
    expect(await store.has(c.reference)).toBe(true);
    expect(await store.bytes()).toBeLessThanOrEqual(10);
  });

  it("deleting frees aggregate capacity for a new entry", async () => {
    const store = openStore(makeDirectory(), { maxBytes: 4 });
    const a = await store.put("abcd");
    expect(await store.delete(a.reference)).toBe(true);
    const b = await store.put("wxyz");
    expect(await store.has(b.reference)).toBe(true);
    expect(await store.bytes()).toBe(4);
  });

  it("maxBytes of zero disables the byte cap", async () => {
    const store = openStore(makeDirectory(), { maxBytes: 0, maxEntries: 100 });
    await store.put("x".repeat(100_000));
    expect(await store.size()).toBe(1);
  });
});

describe("DurableContentStore: delete and clear", () => {
  it("deletes an entry and reports whether it existed", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const retained = await store.put("delete me");
    expect(await store.delete(retained.reference)).toBe(true);
    expect(await store.delete(retained.reference)).toBe(false);
    expect(await store.has(retained.reference)).toBe(false);
    await expect(store.get(retained.reference)).rejects.toThrow(ContentNotFoundError);
    await expect(readFile(blobPath(directory, "delete me"))).rejects.toThrow();
    expect(await store.size()).toBe(0);
    expect(await store.bytes()).toBe(0);
  });

  it("clear removes all entries, blobs, and index data", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    await store.put("one");
    await store.put("two");
    await store.clear();
    expect(await store.size()).toBe(0);
    expect(await store.bytes()).toBe(0);
    let reopened = openStore(directory);
    expect(await reopened.size()).toBe(0);
    // The directory remains usable.
    const retained = await reopened.put("after clear");
    reopened = openStore(directory);
    expect((await reopened.get(retained.reference)).content).toBe("after clear");
  });
});

describe("DurableContentStore: statistics", () => {
  it("reports live entries and bytes from one index snapshot", async () => {
    const clock = fixedClock();
    const store = openStore(makeDirectory(), { now: clock.now });
    expect(await store.statistics()).toEqual({ entries: 0, bytes: 0 });

    const first = await store.put("hello");
    const second = await store.put("héllo 🌍");
    await store.put("hello");
    const expiring = await store.put("gone soon", { ttlMs: 10 });
    const expected = {
      entries: 3,
      bytes: first.bytes + second.bytes + expiring.bytes,
    };
    expect(await store.statistics()).toEqual(expected);
    expect(await store.size()).toBe(3);
    expect(await store.bytes()).toBe(expected.bytes);

    clock.advance(10);
    expect(await store.statistics()).toEqual({
      entries: 2,
      bytes: first.bytes + second.bytes,
    });
    // Statistics are read-only and do not prune expired entries.
    expect(await store.size()).toBe(2);
    expect(await store.bytes()).toBe(first.bytes + second.bytes);
  });

  it("sees entries written by another store instance for the same directory", async () => {
    const directory = makeDirectory();
    const first = openStore(directory);
    const second = openStore(directory);
    const retained = await first.put("shared durable content");
    expect(await second.statistics()).toEqual({
      entries: 1,
      bytes: retained.bytes,
    });
  });
});

describe("DurableContentStore: concurrency and interrupted writes", () => {
  it(
    "serializes many concurrent puts and reads on one instance",
    async () => {
      const store = openStore(makeDirectory());
      const values = Array.from(
        { length: 25 },
        (_, i) => `concurrent value ${String(i)}`,
      );
      const retained = await Promise.all(values.map((value) => store.put(value)));
      expect(new Set(retained.map((entry) => entry.reference)).size).toBe(values.length);
      expect(await store.size()).toBe(25);

      const reads = await Promise.all(
        retained.map((entry) => store.get(entry.reference)),
      );
      for (let i = 0; i < values.length; i += 1) {
        expect(reads[i]?.content).toBe(values[i]);
      }
    },
    // This test deliberately serializes 25 puts and 25 recency touches, each
    // with a synced temporary file and atomic rename (about 75 fsyncs). On
    // Windows CI runners fsync latency is several times slower than on Linux,
    // so the default 5s budget leaves too little headroom and produces
    // intermittent timeouts despite no lock wait or logical race. Only this
    // fsync-bound test gets a larger budget.
    30_000,
  );

  it("serializes concurrent puts of identical content into one entry", async () => {
    const store = openStore(makeDirectory());
    const results = await Promise.all(
      Array.from({ length: 10 }, () => store.put("same at once")),
    );
    expect(new Set(results.map((result) => result.reference)).size).toBe(1);
    expect(results.filter((result) => !result.deduplicated)).toHaveLength(1);
    expect(await store.size()).toBe(1);
  });

  it("serializes interleaved puts, reads, and deletes without corruption", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const a = await store.put("alpha");
    const b = await store.put("beta");
    await Promise.all([
      store.put("gamma"),
      store.get(a.reference),
      store.put("alpha"),
      store.has(b.reference),
      store.put("delta"),
    ]);
    const reopened = openStore(directory);
    expect(await reopened.size()).toBe(4);
    expect((await reopened.get(a.reference)).content).toBe("alpha");
    expect((await reopened.get(b.reference)).content).toBe("beta");
  });

  it("keeps two instances on one directory consistent under concurrent writes", async () => {
    const directory = makeDirectory();
    const first = openStore(directory);
    const second = openStore(directory);
    const values = Array.from({ length: 12 }, (_, i) => `shared writer ${String(i)}`);
    await Promise.all(
      values.map((value, i) => (i % 2 === 0 ? first : second).put(value)),
    );
    const reopened = openStore(directory);
    expect(await reopened.size()).toBe(values.length);
    for (const value of values) {
      expect(await reopened.has((await reopened.put(value)).reference)).toBe(true);
    }
  });

  it("ignores a leftover temporary file from an interrupted write", async () => {
    const directory = makeDirectory();
    const store = openStore(directory);
    const retained = await store.put("complete body");
    // Simulate a crash mid-write: a temp file exists but was never renamed.
    writeFileSync(join(directory, "staging", "interrupted-123"), "partial body");

    const reopened = openStore(directory);
    expect((await reopened.get(retained.reference)).content).toBe("complete body");
    expect(await reopened.size()).toBe(1);
    // A later prune sweeps the leftover.
    const report = await reopened.prune();
    expect(report.removedTemporaryFiles).toBe(1);
  });

  it("times out with a typed error when another holder keeps a fresh lock", async () => {
    const directory = makeDirectory();
    const store = openStore(directory, { lockTimeoutMs: 60, staleLockMs: 60_000 });
    await store.initialize();
    // A live-looking lock owned by this process but a different token: the
    // stale check must not reclaim it while its heartbeat is fresh.
    writeFileSync(
      join(directory, "store.lock"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "another-holder",
        heartbeatAt: Date.now(),
      }),
    );
    await expect(store.put("blocked")).rejects.toThrow(ContentStorageError);
    await rm(join(directory, "store.lock"));
  });

  it("fails a queued batch after one lock timeout, not one per item", async () => {
    const directory = makeDirectory();
    const lockTimeoutMs = 1_000;
    const store = openStore(directory, { lockTimeoutMs });
    await store.initialize();
    const lock = { pid: process.pid, host: hostname(), token: "busy" };
    writeFileSync(
      join(directory, "store.lock"),
      JSON.stringify({ ...lock, heartbeatAt: Date.now() }),
    );
    const startedAt = performance.now();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => store.put(`batch ${String(i)}`)),
    );
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    // Waiting separately would take at least 8 times the timeout.
    expect(performance.now() - startedAt).toBeLessThan(lockTimeoutMs * 5);
  });

  it("reclaims a stale lock left behind by a crashed process", async () => {
    const directory = makeDirectory();
    const store = openStore(directory, { lockTimeoutMs: 5_000, staleLockMs: 100 });
    await store.initialize();
    writeFileSync(
      join(directory, "store.lock"),
      JSON.stringify({
        pid: 999_999_999,
        host: "crashed-host",
        token: "dead",
        heartbeatAt: Date.now() - 10_000,
      }),
    );
    const retained = await store.put("after the crash");
    expect((await store.get(retained.reference)).content).toBe("after the crash");
  });

  it("reclaims an unparseable lock once its file is old enough", async () => {
    const directory = makeDirectory();
    const store = openStore(directory, { lockTimeoutMs: 5_000, staleLockMs: 50 });
    await store.initialize();
    writeFileSync(join(directory, "store.lock"), "garbage");
    // Fresh garbage is not reclaimed immediately; the wait loop then times
    // out or reclaims it once the age passes staleLockMs.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const retained = await store.put("after garbage lock");
    expect((await store.get(retained.reference)).content).toBe("after garbage lock");
  });

  it("recovers when a lock is left behind and the next operation proceeds", async () => {
    const directory = makeDirectory();
    const store = openStore(directory, { lockTimeoutMs: 5_000, staleLockMs: 50 });
    await store.initialize();
    writeFileSync(
      join(directory, "store.lock"),
      JSON.stringify({
        pid: 123_456_789,
        host: "other-host",
        token: "orphan",
        heartbeatAt: Date.now() - 500,
      }),
    );
    await store.put("recovered");
    expect(await store.size()).toBe(1);
    // The lock is released after the operation.
    await expect(readFile(join(directory, "store.lock"))).rejects.toThrow();
  });
});
