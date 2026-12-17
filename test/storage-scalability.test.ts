import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DurableContentStore } from "../src/storage/durable-content-store.js";
import type { ContentReference } from "../src/storage/content-store.js";

const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-scalability-test-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function payload(index: number): string {
  return `entry-${String(index).padStart(5, "0")} ` + "abcdefghij0123456789".repeat(6);
}

interface StoreShape {
  readonly references: readonly ContentReference[];
  readonly indexBytes: number;
  readonly directory: string;
}

async function populate(directory: string, entries: number): Promise<StoreShape> {
  const store = new DurableContentStore({
    directory,
    maxEntries: entries + 10,
    maxBytes: 0,
  });
  const references: ContentReference[] = [];
  for (let i = 0; i < entries; i += 1) {
    const retained = await store.put(payload(i));
    expect(retained.deduplicated).toBe(false);
    references.push(retained.reference);
  }
  expect(await store.size()).toBe(entries);
  return {
    references,
    indexBytes: statSync(join(directory, "index.json")).size,
    directory,
  };
}

describe("durable storage: scaling behavior", () => {
  // Each put fsyncs a blob and rewrites the full index. That is deliberate durability
  // behavior, not a performance bug, so the tests that write hundreds of entries get a
  // generous timeout instead of a weaker store.
  const TIMEOUT_MS = 30_000;

  it(
    "keeps the index proportional to entries and consistent across reopen",
    { timeout: TIMEOUT_MS },
    async () => {
      const small = await populate(tempDirectory(), 20);
      const large = await populate(tempDirectory(), 120);

      // The single index grows linearly: same bytes-per-entry at both sizes.
      const smallPerEntry = small.indexBytes / 20;
      const largePerEntry = large.indexBytes / 120;
      expect(smallPerEntry).toBeGreaterThan(150);
      expect(smallPerEntry).toBeLessThan(300);
      expect(Math.abs(largePerEntry - smallPerEntry) / smallPerEntry).toBeLessThan(0.1);

      // A fresh instance parses the existing index and serves entries without
      // rewriting or losing any of them.
      const reopened = new DurableContentStore({
        directory: large.directory,
        maxEntries: 130,
        maxBytes: 0,
      });
      await reopened.initialize();
      expect(await reopened.size()).toBe(120);

      const middle = large.references[60];
      expect(middle).toBeDefined();
      if (middle === undefined) return;
      const stored = await reopened.get(middle);
      expect(stored.content).toBe(payload(60));
      expect(await reopened.has(middle)).toBe(true);
    },
  );

  it(
    "deduplicates repeated writes without growing the index or store",
    { timeout: TIMEOUT_MS },
    async () => {
      const directory = tempDirectory();
      const store = new DurableContentStore({ directory, maxEntries: 200, maxBytes: 0 });
      const content = payload(7);
      const first = await store.put(content);
      const indexAfterFirst = statSync(join(directory, "index.json")).size;

      for (let i = 0; i < 25; i += 1) {
        const again = await store.put(content);
        expect(again.deduplicated).toBe(true);
        expect(again.reference).toBe(first.reference);
        expect(again.bytes).toBe(first.bytes);
      }

      expect(await store.size()).toBe(1);
      expect(statSync(join(directory, "index.json")).size).toBe(indexAfterFirst);
    },
  );

  it(
    "deletes entries and keeps the reopened index accurate",
    { timeout: TIMEOUT_MS },
    async () => {
      const directory = tempDirectory();
      const store = new DurableContentStore({ directory, maxEntries: 200, maxBytes: 0 });
      const references: ContentReference[] = [];
      for (let i = 0; i < 30; i += 1) {
        references.push((await store.put(payload(i))).reference);
      }
      for (let i = 0; i < 30; i += 2) {
        const reference = references[i];
        if (reference !== undefined) {
          expect(await store.delete(reference)).toBe(true);
        }
      }
      expect(await store.size()).toBe(15);

      const reopened = new DurableContentStore({
        directory,
        maxEntries: 200,
        maxBytes: 0,
      });
      await reopened.initialize();
      expect(await reopened.size()).toBe(15);
      const kept = references[1];
      const removed = references[0];
      expect(kept).toBeDefined();
      expect(removed).toBeDefined();
      if (kept === undefined || removed === undefined) return;
      expect(await reopened.has(kept)).toBe(true);
      expect(await reopened.has(removed)).toBe(false);
    },
  );
});
