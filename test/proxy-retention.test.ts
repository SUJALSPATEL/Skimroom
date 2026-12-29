import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRetainingStore, retainingStore } from "../src/proxy/retention.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";

const HOUR = 60 * 60_000;

describe("retaining store", () => {
  let directory: string;
  let store: DurableContentStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "skimroom-retention-"));
    store = new DurableContentStore({ directory });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it("writes resent content once and keeps it retrievable", async () => {
    const put = vi.spyOn(store, "put");
    const retaining = createRetainingStore(store);
    const first = await retaining.put("tool output");
    const second = await retaining.put("tool output");
    expect(put).toHaveBeenCalledTimes(1);
    expect(second).toEqual({ ...first, deduplicated: true });
    expect((await store.get(first.reference)).content).toBe("tool output");
  });

  it("writes again when the original is gone", async () => {
    const retaining = createRetainingStore(store);
    const { reference } = await retaining.put("tool output");
    await store.delete(reference);
    expect(await store.has(reference)).toBe(false);
    await retaining.put("tool output");
    expect((await store.get(reference)).content).toBe("tool output");
  });

  it("notices within about a second that an original is gone", async () => {
    let time = 1_000;
    const retaining = createRetainingStore(store, () => time);
    const { reference } = await retaining.put("tool output");
    expect(await retaining.has(reference)).toBe(true);
    await store.delete(reference);
    time += 1_001;
    expect(await retaining.has(reference)).toBe(false);
    await retaining.put("tool output");
    expect((await store.get(reference)).content).toBe("tool output");
  });

  it("repairs a corrupt copy at the next full write", async () => {
    let time = 1_000;
    const retaining = createRetainingStore(store, () => time);
    const { reference, digest } = await retaining.put("tool output");
    const entries = await readdir(directory, { recursive: true });
    const blob = entries.find((entry) => entry.includes(digest));
    expect(blob).toBeDefined();
    const path = join(directory, blob ?? "");
    expect((await stat(path)).isFile()).toBe(true);
    await writeFile(path, "damaged");
    time += 2 * HOUR;
    await retaining.put("tool output");
    expect((await store.get(reference)).content).toBe("tool output");
  });

  it("does not remember a failed write", async () => {
    const put = vi.spyOn(store, "put").mockRejectedValueOnce(new Error("disk full"));
    const retaining = createRetainingStore(store);
    await expect(retaining.put("tool output")).rejects.toThrow("disk full");
    await retaining.put("tool output");
    expect(put).toHaveBeenCalledTimes(2);
  });

  it("keeps using a readable original when it cannot be written again", async () => {
    let time = 0;
    const retaining = createRetainingStore(store, () => time);
    const first = await retaining.put("tool output");
    const put = vi.spyOn(store, "put").mockRejectedValue(new Error("disk full"));
    time += HOUR;
    expect(await retaining.put("tool output")).toEqual({ ...first, deduplicated: true });
    // The failed write is not tried again at once.
    await retaining.put("tool output");
    expect(put).toHaveBeenCalledTimes(1);
    // The same holds after a restart.
    const restarted = createRetainingStore(store, () => time);
    expect((await restarted.put("tool output")).reference).toBe(first.reference);
  });

  it("does not use an original that is damaged and cannot be written again", async () => {
    let time = 0;
    const retaining = createRetainingStore(store, () => time);
    const { digest } = await retaining.put("tool output");
    await writeFile(join(directory, "blobs", digest.slice(0, 2), digest), "damaged");
    vi.spyOn(store, "put").mockRejectedValue(new Error("disk full"));
    time += HOUR;
    await expect(retaining.put("tool output")).rejects.toThrow("disk full");
  });

  it("does not read an expired original back", async () => {
    let time = Date.now();
    store = new DurableContentStore({ directory, defaultTtlMs: HOUR, now: () => time });
    const retaining = createRetainingStore(store, () => time);
    await retaining.put("tool output");
    vi.spyOn(store, "put").mockRejectedValue(new Error("disk full"));
    const get = vi.spyOn(store, "get");
    time += 2 * HOUR;
    await expect(retaining.put("tool output")).rejects.toThrow("disk full");
    expect(get).not.toHaveBeenCalled();
  });

  it("passes an explicit lifetime on to the store", async () => {
    const put = vi.spyOn(store, "put");
    const retaining = createRetainingStore(store);
    await retaining.put("tool output");
    await retaining.put("tool output", { ttlMs: 5_000 });
    expect(put).toHaveBeenLastCalledWith("tool output", { ttlMs: 5_000 });
  });

  it("shares one wrapper per store", () => {
    expect(retainingStore(store)).toBe(retainingStore(store));
  });
});
