import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  readReferencePage,
  readStorageSummary,
} from "../src/dashboard/storage-summary.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDurableStore(): DurableContentStore {
  const dir = mkdtempSync(join(tmpdir(), "skimroom-dashboard-storage-"));
  directories.push(dir);
  return new DurableContentStore({ directory: dir });
}

describe("readStorageSummary", () => {
  it("reports not configured when no store is given", async () => {
    const summary = await readStorageSummary(undefined, "durable-filesystem");
    expect(summary.configured).toBe(false);
  });

  it("reports entries, bytes, and listing availability for a durable store", async () => {
    const store = makeDurableStore();
    await store.initialize();
    await store.put("hello world, this is retained content for the dashboard test");
    const summary = await readStorageSummary(store, "durable-filesystem", "/some/dir");
    expect(summary.configured).toBe(true);
    if (summary.configured) {
      expect(summary.entries).toBe(1);
      expect(summary.bytes).toBeGreaterThan(0);
      expect(summary.listingAvailable).toBe(true);
    }
  });

  it("never exposes retained content in the summary", async () => {
    const store = makeDurableStore();
    await store.initialize();
    await store.put("super-secret-prompt-content");
    const summary = await readStorageSummary(store, "durable-filesystem");
    expect(JSON.stringify(summary)).not.toContain("super-secret-prompt-content");
  });
});

describe("readReferencePage", () => {
  it("returns an empty page when listing is unsupported", async () => {
    const store: { statistics: () => { entries: number; bytes: number } } = {
      statistics: () => ({ entries: 0, bytes: 0 }),
    };
    const page = await readReferencePage(store as never);
    expect(page).toEqual({ entries: [], hasMore: false });
  });

  it("lists durable store references newest-first with no content", async () => {
    const store = makeDurableStore();
    await store.initialize();
    const first = await store.put("first entry content, long enough to pass thresholds");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await store.put(
      "second entry content, long enough to pass thresholds too",
    );
    const page = await readReferencePage(store, { limit: 10 });
    expect(page.entries).toHaveLength(2);
    expect(page.entries[0]?.reference).toBe(second.reference);
    expect(page.entries[1]?.reference).toBe(first.reference);
    for (const entry of page.entries) {
      expect(Object.keys(entry)).not.toContain("content");
    }
  });

  it("paginates with hasMore correctly", async () => {
    const store = makeDurableStore();
    await store.initialize();
    for (let i = 0; i < 5; i += 1) {
      await store.put(
        `entry content number ${String(i)} padded to be long enough for storage`,
      );
    }
    const page1 = await readReferencePage(store, { limit: 2, offset: 0 });
    expect(page1.entries).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page3 = await readReferencePage(store, { limit: 2, offset: 4 });
    expect(page3.entries).toHaveLength(1);
    expect(page3.hasMore).toBe(false);
  });

  it("supports the in-memory store's listReferences the same way", async () => {
    const store = new InMemoryContentStore();
    store.put("in-memory content long enough to be meaningful for this test case");
    const page = await readReferencePage(store, { limit: 10 });
    expect(page.entries).toHaveLength(1);
    expect(Object.keys(page.entries[0] ?? {})).not.toContain("content");
  });
});
