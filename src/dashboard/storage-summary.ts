/**
 * Storage explorer data built directly on the existing `ContentStore`
 * contract (`statistics()`/`listReferences()`). Never parses index files or
 * any on-disk format itself; everything comes through the store's own API.
 */
import type { ContentReferenceSummary, ContentStore } from "../storage/content-store.js";

/** Storage summary returned when a durable store is configured. */
export interface StorageSummary {
  readonly configured: true;
  readonly backend: string;
  readonly directory?: string;
  readonly entries: number;
  readonly bytes: number;
  readonly listingAvailable: boolean;
}

/** Storage summary returned when no durable store is configured. */
export interface StorageNotConfigured {
  readonly configured: false;
}

/** Reads a content-free summary from any {@link ContentStore} implementation. */
export async function readStorageSummary(
  store: ContentStore | undefined,
  backendLabel: string,
  directory?: string,
): Promise<StorageSummary | StorageNotConfigured> {
  if (store === undefined) {
    return { configured: false };
  }
  let entries = 0;
  let bytes = 0;
  if (typeof store.statistics === "function") {
    try {
      const stats = await store.statistics();
      entries = stats.entries;
      bytes = stats.bytes;
    } catch {
      // Degrade to zeros rather than throwing the dashboard request.
    }
  }
  return {
    configured: true,
    backend: backendLabel,
    ...(directory === undefined ? {} : { directory }),
    entries,
    bytes,
    listingAvailable: typeof store.listReferences === "function",
  };
}

/** Reads one bounded page of reference metadata, or an empty page if unsupported. */
export async function readReferencePage(
  store: ContentStore | undefined,
  options: { readonly limit?: number; readonly offset?: number } = {},
): Promise<{
  readonly entries: readonly ContentReferenceSummary[];
  readonly hasMore: boolean;
}> {
  if (store === undefined || typeof store.listReferences !== "function") {
    return { entries: [], hasMore: false };
  }
  try {
    return await store.listReferences(options);
  } catch {
    return { entries: [], hasMore: false };
  }
}
