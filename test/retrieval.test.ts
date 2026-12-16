import { describe, expect, it } from "vitest";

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
