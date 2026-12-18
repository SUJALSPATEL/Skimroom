import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  ContentEncodingError,
  ContentExpiredError,
  ContentIntegrityError,
  ContentLimitError,
  ContentNotFoundError,
  ContentStoreConfigurationError,
  contentReferenceFromDigest,
  parseContentReference,
  type ContentReference,
  type ContentStore,
} from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";

function fixedClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe("content reference format", () => {
  it("round-trips a digest to a branded reference and back", () => {
    const digest = "a".repeat(64);
    const reference = contentReferenceFromDigest(digest);
    expect(reference).toBe(`skimroom://v1/${digest}`);
    expect(parseContentReference(reference)).toBe(reference);
  });

  it("rejects malformed reference strings", () => {
    for (const value of [
      "",
      "skimroom://v1/",
      "skimroom://v1/short",
      "skimroom://v2/" + "a".repeat(64),
      "https://example.com/" + "a".repeat(64),
      "skimroom://v1/" + "A".repeat(64),
    ]) {
      expect(parseContentReference(value)).toBeUndefined();
    }
  });

  it("refuses to build a reference from a malformed digest", () => {
    expect(() => contentReferenceFromDigest("nope")).toThrow(/Invalid content digest/);
  });
});

describe("InMemoryContentStore: put and get", () => {
  it("stores and returns content with integrity metadata", () => {
    const store = new InMemoryContentStore();
    const content = '{"hello":"world"}';
    const retained = store.put(content);

    expect(retained.reference).toBe("skimroom://v1/" + createHashHex(content));
    expect(retained.bytes).toBe(Buffer.byteLength(content, "utf8"));

    const stored = store.get(retained.reference);
    expect(stored.content).toBe(content);
    expect(stored.digest).toBe(retained.digest);
    expect(stored.bytes).toBe(retained.bytes);
    expect(stored.storedAt).toBeGreaterThan(0);
    expect(stored.expiresAt).toBeUndefined();
  });

  it("is content-addressed and deduplicates identical content", () => {
    const store = new InMemoryContentStore();
    const first = store.put("same");
    const second = store.put("same");

    expect(second.reference).toBe(first.reference);
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(store.size).toBe(1);
    expect(store.bytes).toBe(4);
  });

  it("distinguishes different content by reference", () => {
    const store = new InMemoryContentStore();
    const a = store.put("a");
    const b = store.put("b");
    expect(a.reference).not.toBe(b.reference);
    expect(store.size).toBe(2);
  });

  it("measures multi-byte content in UTF-8 bytes", () => {
    const store = new InMemoryContentStore();
    const retained = store.put("日本語");
    expect(retained.bytes).toBe(9);
    expect(store.bytes).toBe(9);
  });

  it("accounts bytes correctly when the same content is re-put", () => {
    const store = new InMemoryContentStore();
    store.put("abc");
    store.put("abc");
    expect(store.bytes).toBe(3);
  });

  it("rejects strings that are not well-formed Unicode", () => {
    const store = new InMemoryContentStore();
    // Lone surrogates encode as U+FFFD, so accepting them would let distinct
    // strings collapse onto the same content reference.
    expect(() => store.put("\uD800")).toThrow(ContentEncodingError);
    expect(() => store.put("a\uDC00b")).toThrow(ContentEncodingError);
    expect(store.size).toBe(0);
    expect(() => store.put("�")).not.toThrow();
    expect(() => store.put("😀")).not.toThrow();
  });
});

describe("InMemoryContentStore: missing and invalid references", () => {
  it("throws ContentNotFoundError for an unknown reference", () => {
    const store = new InMemoryContentStore();
    const reference = contentReferenceFromDigest("b".repeat(64));
    expect(() => store.get(reference)).toThrow(ContentNotFoundError);
    expect(store.has(reference)).toBe(false);
  });

  it("reports false rather than throwing from has()", () => {
    const store = new InMemoryContentStore();
    expect(store.has(contentReferenceFromDigest("c".repeat(64)))).toBe(false);
  });

  it("delete reports whether an entry was removed", () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put("x");
    expect(store.delete(reference)).toBe(true);
    expect(store.delete(reference)).toBe(false);
    expect(store.has(reference)).toBe(false);
    expect(() => store.get(reference)).toThrow(ContentNotFoundError);
  });

  it("get after delete does not resurrect bytes", () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put("xyz");
    store.delete(reference);
    expect(store.bytes).toBe(0);
    expect(store.size).toBe(0);
  });
});

describe("InMemoryContentStore: expiry", () => {
  it("honours a per-entry TTL", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now });
    const { reference } = store.put("payload", { ttlMs: 500 });

    expect(store.has(reference)).toBe(true);
    clock.advance(500);
    expect(store.has(reference)).toBe(false);
    expect(() => store.get(reference)).toThrow(ContentExpiredError);
  });

  it("honours the store default TTL", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now, defaultTtlMs: 100 });
    const { reference } = store.put("payload");
    clock.advance(99);
    expect(store.has(reference)).toBe(true);
    clock.advance(1);
    expect(store.has(reference)).toBe(false);
  });

  it("an explicit zero TTL keeps an entry after the default would expire", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now, defaultTtlMs: 100 });
    const { reference } = store.put("payload", { ttlMs: 0 });
    clock.advance(10_000);
    expect(store.has(reference)).toBe(true);
  });

  it("re-putting refreshes expiry when a TTL is supplied", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now });
    const { reference } = store.put("payload", { ttlMs: 100 });
    clock.advance(80);
    store.put("payload", { ttlMs: 100 });
    clock.advance(40);
    expect(store.has(reference)).toBe(true);
  });

  it("does not count expired bytes toward the total", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now });
    store.put("payload", { ttlMs: 10 });
    clock.advance(11);
    expect(store.bytes).toBe(0);
    expect(store.size).toBe(0);
  });
});

describe("InMemoryContentStore: limits and eviction", () => {
  it("rejects a single value larger than maxEntryBytes", () => {
    const store = new InMemoryContentStore({ maxEntryBytes: 4, maxBytes: 16 });
    expect(() => store.put("12345")).toThrow(ContentLimitError);
    try {
      store.put("12345");
    } catch (error) {
      expect(error).toBeInstanceOf(ContentLimitError);
      expect((error as ContentLimitError).bytes).toBe(5);
      expect((error as ContentLimitError).limit).toBe(4);
    }
  });

  it("rejects a configuration whose entry limit exceeds aggregate capacity", () => {
    expect(() => new InMemoryContentStore({ maxBytes: 10, maxEntryBytes: 20 })).toThrow(
      ContentStoreConfigurationError,
    );
  });

  it("rejects invalid capacity values", () => {
    expect(() => new InMemoryContentStore({ maxEntries: 0 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => new InMemoryContentStore({ maxEntries: 1.5 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => new InMemoryContentStore({ maxBytes: -1 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => new InMemoryContentStore({ maxEntryBytes: 0 })).toThrow(
      ContentStoreConfigurationError,
    );
    expect(() => new InMemoryContentStore({ defaultTtlMs: -5 })).toThrow(
      ContentStoreConfigurationError,
    );
  });

  it("rejects an entry that cannot fit the aggregate capacity", () => {
    const store = new InMemoryContentStore({ maxBytes: 4 });
    expect(() => store.put("12345")).toThrow(ContentLimitError);
    try {
      store.put("12345");
    } catch (error) {
      expect(error).toBeInstanceOf(ContentLimitError);
      expect((error as ContentLimitError).bytes).toBe(5);
      expect((error as ContentLimitError).limit).toBe(4);
    }
    expect(store.size).toBe(0);
    expect(store.bytes).toBe(0);
  });

  it("never partially inserts an entry rejected for aggregate capacity", () => {
    const store = new InMemoryContentStore({ maxBytes: 6 });
    const existing = store.put("aaa");
    expect(() => store.put("1234567")).toThrow(ContentLimitError);
    expect(store.size).toBe(1);
    expect(store.bytes).toBe(3);
    expect(store.has(existing.reference)).toBe(true);
  });

  it("evicts least-recently-used entries when maxEntries is exceeded", () => {
    const store = new InMemoryContentStore({ maxEntries: 2 });
    const a = store.put("a");
    const b = store.put("b");
    store.get(a.reference); // touch a so b is least recently used
    const c = store.put("c");

    expect(store.size).toBe(2);
    expect(store.has(a.reference)).toBe(true);
    expect(store.has(b.reference)).toBe(false);
    expect(store.has(c.reference)).toBe(true);
  });

  it("evicts least-recently-used entries to respect maxBytes", () => {
    const store = new InMemoryContentStore({ maxBytes: 10 });
    const a = store.put("aaaa");
    const b = store.put("bbbb");
    const c = store.put("cccc");

    expect(store.has(c.reference)).toBe(true);
    expect(store.has(a.reference)).toBe(false);
    expect(store.has(b.reference)).toBe(true);
    expect(store.bytes).toBeLessThanOrEqual(10);
  });

  it("keeps the just-stored entry when it exactly fills aggregate capacity", () => {
    const store = new InMemoryContentStore({ maxBytes: 4 });
    const a = store.put("abcd");
    expect(store.has(a.reference)).toBe(true);
    expect(store.bytes).toBe(4);
  });

  it("rejects a replacement entry that would exceed aggregate capacity", () => {
    const store = new InMemoryContentStore({ maxBytes: 4 });
    const a = store.put("abcd");
    expect(() => store.put("abcde")).toThrow(ContentLimitError);
    // The rejected write neither evicted the existing entry nor changed totals.
    expect(store.has(a.reference)).toBe(true);
    expect(store.bytes).toBe(4);
  });

  it("deleting frees aggregate capacity for a new entry", () => {
    const store = new InMemoryContentStore({ maxBytes: 4 });
    const a = store.put("abcd");
    expect(store.delete(a.reference)).toBe(true);
    const b = store.put("wxyz");
    expect(store.has(b.reference)).toBe(true);
    expect(store.bytes).toBe(4);
  });

  it("maxBytes of zero disables the byte cap", () => {
    const store = new InMemoryContentStore({ maxBytes: 0, maxEntries: 100 });
    store.put("x".repeat(100_000));
    expect(store.size).toBe(1);
  });

  it("clear removes everything and resets the byte total", () => {
    const store = new InMemoryContentStore();
    store.put("a");
    store.put("b");
    store.clear();
    expect(store.size).toBe(0);
    expect(store.bytes).toBe(0);
  });
});

describe("InMemoryContentStore: integrity", () => {
  it("detects tampering and refuses to serve corrupt content", () => {
    const store = new InMemoryContentStore();
    const { reference } = store.put('{"value":1}');

    // Reach into the private map to simulate corruption from a buggy adapter
    // or a compromised backing store.
    const internals = store as unknown as {
      entries: Map<ContentReference, { content: string }>;
    };
    const entry = internals.entries.get(reference);
    if (entry === undefined) throw new Error("entry missing");
    entry.content = '{"value":2}';

    expect(() => store.get(reference)).toThrow(ContentIntegrityError);
    // The corrupt entry is dropped rather than left reachable.
    expect(store.has(reference)).toBe(false);
  });
});

describe("InMemoryContentStore: statistics", () => {
  it("reports live entry count and byte total, excluding expired entries", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now });
    expect(store.statistics()).toEqual({ entries: 0, bytes: 0 });

    const first = store.put("hello");
    const second = store.put("héllo 🌍");
    store.put("hello"); // duplicate content is not a second entry
    const expiring = store.put("gone soon", { ttlMs: 10 });
    expect(store.statistics()).toEqual({
      entries: 3,
      bytes: first.bytes + second.bytes + expiring.bytes,
    });

    clock.advance(10);
    expect(store.statistics()).toEqual({
      entries: 2,
      bytes: first.bytes + second.bytes,
    });
    expect(store.size).toBe(2);
    expect(store.bytes).toBe(first.bytes + second.bytes);
  });

  it("does not mutate content or recency while reporting statistics", () => {
    const store = new InMemoryContentStore({ maxEntries: 2 });
    const first = store.put("first");
    store.put("second");
    expect(store.statistics()).toEqual({ entries: 2, bytes: 11 });

    store.put("third"); // evicts the least-recently used entry, "first"
    expect(store.has(first.reference)).toBe(false);
  });

  it("does not prune expired entries while reporting statistics", () => {
    const clock = fixedClock();
    const store = new InMemoryContentStore({ now: clock.now });
    const expiring = store.put("gone soon", { ttlMs: 10 });
    clock.advance(10);
    expect(store.statistics()).toEqual({ entries: 0, bytes: 0 });
    expect(() => store.get(expiring.reference)).toThrow(ContentExpiredError);
  });
});

describe("InMemoryContentStore: asynchronous store compatibility", () => {
  it("works through the ContentStore contract via an async wrapper", async () => {
    const sync = new InMemoryContentStore();
    // Mirrors a future filesystem or SQLite adapter, which returns promises.
    const asyncStore: ContentStore = {
      put: (content) => Promise.resolve(sync.put(content)),
      get: (reference) => Promise.resolve(sync.get(reference)),
      has: (reference) => Promise.resolve(sync.has(reference)),
      delete: (reference) => Promise.resolve(sync.delete(reference)),
      clear: () => {
        sync.clear();
        return Promise.resolve();
      },
    };

    const retained = await asyncStore.put("async");
    expect((await asyncStore.get(retained.reference)).content).toBe("async");
    expect(await asyncStore.has(retained.reference)).toBe(true);
  });
});

function createHashHex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
