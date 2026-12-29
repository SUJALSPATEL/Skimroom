/**
 * Avoids rewriting originals that this process has just retained.
 *
 * Agents resend their whole history, so the same originals come back with every
 * request. A durable write takes a lock and synchronizes to disk each time, which
 * adds up to seconds per request in a long session. This wrapper lets a repeated
 * `put` return without writing while both of these hold:
 *
 * - this process completed a full `put` of the same content recently, and
 * - the store still reports it as available right now, so an original that expired,
 *   was evicted, or was deleted in the meantime is written again.
 *
 * A full `put` also repairs a corrupt copy and refreshes the entry's recency, so
 * it is repeated every few minutes: with stale recency, a full store could evict an
 * original that is still being referenced.
 *
 * If a write fails but the exact original can still be read, its reference is as good
 * as before and stays in use. Falling back to the full text would change what was
 * already sent, and the provider's prompt cache would be useless from there on.
 */
import {
  CONTENT_REFERENCE_PREFIX,
  contentReferenceFromDigest,
  type ContentReference,
  type ContentStore,
  type RetainedContent,
} from "../storage/content-store.js";
import { sha256Hex } from "../storage/encoding.js";

/** Shortest time between two full writes of the same content. */
const REWRITE_AFTER_MS = 5 * 60_000;
/**
 * How long a positive availability check stays valid. The engine asks again right
 * after retaining; this only spares that second look at the same moment.
 */
const AVAILABLE_FOR_MS = 1_000;
/** Pause before a failed rewrite of a readable original is tried again. */
const RETRY_AFTER_MS = 60_000;
/** Entries remembered per store; the oldest are forgotten first. */
const MAX_REMEMBERED = 10_000;

interface RecentWrite {
  readonly retained: RetainedContent;
  readonly rewriteAt: number;
  availableUntil: number;
}

function digestOf(reference: ContentReference): string {
  return reference.slice(CONTENT_REFERENCE_PREFIX.length);
}

const wrappers = new WeakMap<ContentStore, ContentStore>();

/** The store to retain live tool outputs with. One wrapper exists per store. */
export function retainingStore(store: ContentStore): ContentStore {
  let wrapper = wrappers.get(store);
  if (wrapper === undefined) {
    wrapper = createRetainingStore(store);
    wrappers.set(store, wrapper);
  }
  return wrapper;
}

/** Uncached form of {@link retainingStore}; `now` is replaceable for tests. */
export function createRetainingStore(
  store: ContentStore,
  now: () => number = Date.now,
): ContentStore {
  const recent = new Map<string, RecentWrite>();
  const remember = (digest: string, write: RecentWrite): void => {
    recent.set(digest, write);
    for (const oldest of recent.keys()) {
      if (recent.size <= MAX_REMEMBERED) {
        break;
      }
      recent.delete(oldest);
    }
  };
  /** The entry for `content` if the store still returns exactly that. */
  const readBack = async (
    digest: string,
    content: string,
  ): Promise<RetainedContent | undefined> => {
    const reference = contentReferenceFromDigest(digest);
    try {
      // Asked first because reading an expired original waits for the lock again.
      if (
        !(await store.has(reference)) ||
        (await store.get(reference)).content !== content
      ) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    return { reference, digest, bytes, deduplicated: true };
  };
  const isAvailable = async (reference: ContentReference): Promise<boolean> => {
    const known = recent.get(digestOf(reference));
    if (known !== undefined && now() < known.availableUntil) {
      return true;
    }
    const available = await store.has(reference);
    if (known !== undefined) {
      known.availableUntil = available ? now() + AVAILABLE_FOR_MS : 0;
    }
    return available;
  };
  return {
    async put(content, options) {
      if (options !== undefined) {
        // An explicit lifetime must reach the store.
        return store.put(content, options);
      }
      const digest = sha256Hex(content);
      const known = recent.get(digest);
      if (
        known !== undefined &&
        now() < known.rewriteAt &&
        (await isAvailable(contentReferenceFromDigest(digest)))
      ) {
        return { ...known.retained, deduplicated: true };
      }
      recent.delete(digest);
      let retained: RetainedContent;
      try {
        retained = await store.put(content);
      } catch (error) {
        const readable = await readBack(digest, content);
        if (readable === undefined) {
          throw error;
        }
        const rewriteAt = now() + RETRY_AFTER_MS;
        remember(digest, { retained: readable, rewriteAt, availableUntil: 0 });
        return readable;
      }
      if (retained.digest === digest) {
        // Spread the next full writes out, so that originals first seen in one
        // request do not all fall due in the same later request.
        const spread = Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000;
        remember(digest, {
          retained,
          rewriteAt: now() + REWRITE_AFTER_MS * (1 + spread),
          // Not assumed: some stores may evict what they were just given.
          availableUntil: 0,
        });
      }
      return retained;
    },
    get: (reference) => store.get(reference),
    has: isAvailable,
    delete(reference) {
      recent.delete(digestOf(reference));
      return store.delete(reference);
    },
    clear() {
      recent.clear();
      return store.clear();
    },
  };
}
