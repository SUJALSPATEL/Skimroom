import { describe, expect, it } from "vitest";

import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { hasOriginal, retrieveOriginal } from "../src/storage/retrieval.js";

describe("retrieval: original content", () => {
  it("retrieves exactly what was retained", async () => {
    const store = new InMemoryContentStore();
    const retained = store.put("  exact \n bytes  ");
    const result = await retrieveOriginal(store, retained.reference);
    expect(result.content).toBe("  exact \n bytes  ");
    expect(result.bytes).toBe(Buffer.byteLength("  exact \n bytes  ", "utf8"));
  });

  it("reports an invalid reference", async () => {
    const store = new InMemoryContentStore();
    await expect(retrieveOriginal(store, "not-a-reference")).rejects.toMatchObject({
      code: "invalid-reference",
    });
  });

  it("reports a missing reference", async () => {
    const store = new InMemoryContentStore();
    const reference = `skimroom://v1/${"a".repeat(64)}`;
    await expect(retrieveOriginal(store, reference)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("reports an expired reference", async () => {
    let now = 0;
    const store = new InMemoryContentStore({ now: () => now });
    const { reference } = store.put("soon-gone", { ttlMs: 10 });
    now = 20;
    await expect(retrieveOriginal(store, reference)).rejects.toMatchObject({
      code: "expired",
    });
  });

  it("reports corrupted content as an integrity failure", async () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put("original");
    const internals = store as unknown as {
      entries: Map<string, { content: string }>;
    };
    const entry = internals.entries.get(reference);
    if (entry !== undefined) entry.content = "tampered";
    await expect(retrieveOriginal(store, reference)).rejects.toMatchObject({
      code: "integrity",
    });
  });

  it("wraps unexpected store failures", async () => {
    const store = new InMemoryContentStore();
    store.get = () => {
      throw new Error("socket closed");
    };
    await expect(
      retrieveOriginal(store, `skimroom://v1/${"b".repeat(64)}`),
    ).rejects.toMatchObject({ code: "storage-failure" });
  });

  it("hasOriginal is false for malformed references and true otherwise", async () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put("here");
    expect(await hasOriginal(store, "garbage")).toBe(false);
    expect(await hasOriginal(store, reference)).toBe(true);
    store.delete(reference);
    expect(await hasOriginal(store, reference)).toBe(false);
  });
});

describe("retrieval: durable store integration", () => {
  it("retrieves originals from a durable store through the same API", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-retrieval-"));
    try {
      const store = new DurableContentStore({ directory });
      const retained = await store.put("  durable \n bytes  ");
      const result = await retrieveOriginal(store, retained.reference);
      expect(result.content).toBe("  durable \n bytes  ");
      expect(result.reference).toBe(retained.reference);
      expect(result.bytes).toBe(Buffer.byteLength("  durable \n bytes  ", "utf8"));
      expect(result.digest).toBe(retained.digest);
      expect(await hasOriginal(store, retained.reference)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("maps durable store failures to typed retrieval error codes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skimroom-retrieval-"));
    try {
      let now = 1_000;
      const store = new DurableContentStore({ directory, now: () => now });
      const expiring = await store.put("soon-gone", { ttlMs: 10 });
      const tampered = await store.put("original");
      const digest = tampered.digest;
      const blob = join(directory, "blobs", digest.slice(0, 2), digest);
      writeFileSync(blob, "tampered", "utf8");

      await expect(retrieveOriginal(store, tampered.reference)).rejects.toMatchObject({
        code: "integrity",
      });
      now = 2_000;
      await expect(retrieveOriginal(store, expiring.reference)).rejects.toMatchObject({
        code: "expired",
      });

      const missing = await store.put("delete me");
      unlinkSync(join(directory, "blobs", missing.digest.slice(0, 2), missing.digest));
      await expect(retrieveOriginal(store, missing.reference)).rejects.toMatchObject({
        code: "not-found",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
