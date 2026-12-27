import { ContentStoreConfigurationError } from "./content-store.js";

/** Validated capacity and retention settings shared by content stores. */
export interface CapacityOptions {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
  readonly maxEntryBytesExplicit: boolean;
  readonly defaultTtlMs: number;
}

/** Whether a value is a safe non-negative integer. */
export function isNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates capacity and retention settings, throwing
 * `ContentStoreConfigurationError` for unusable or contradictory values.
 */
export function validateCapacityOptions(options: CapacityOptions): void {
  if (!isNonNegativeInteger(options.maxEntries) || options.maxEntries === 0) {
    throw new ContentStoreConfigurationError("maxEntries must be a positive integer");
  }
  if (!isNonNegativeInteger(options.maxBytes)) {
    throw new ContentStoreConfigurationError(
      "maxBytes must be a non-negative integer (0 disables the byte cap)",
    );
  }
  if (!isNonNegativeInteger(options.maxEntryBytes) || options.maxEntryBytes === 0) {
    throw new ContentStoreConfigurationError("maxEntryBytes must be a positive integer");
  }
  if (!Number.isFinite(options.defaultTtlMs) || options.defaultTtlMs < 0) {
    throw new ContentStoreConfigurationError(
      "defaultTtlMs must be a finite non-negative number",
    );
  }
  if (
    options.maxBytes !== 0 &&
    options.maxEntryBytesExplicit &&
    options.maxEntryBytes > options.maxBytes
  ) {
    throw new ContentStoreConfigurationError(
      "maxEntryBytes must not exceed maxBytes; an entry larger than the aggregate limit could never be stored",
    );
  }
}

/**
 * The largest single entry the store can accept, accounting for both the
 * per-entry limit and the aggregate byte capacity.
 */
export function effectiveEntryLimit(maxBytes: number, maxEntryBytes: number): number {
  return maxBytes === 0 ? maxEntryBytes : Math.min(maxEntryBytes, maxBytes);
}

/** Rejects a TTL that is not a number: it must not silently mean "never expires". */
export function validateTtl(ttlMs: unknown): void {
  if (ttlMs !== undefined && (typeof ttlMs !== "number" || Number.isNaN(ttlMs))) {
    throw new ContentStoreConfigurationError("ttlMs must be a number");
  }
}

/** When content expires; undefined for never, which an infinite TTL means too. */
export function expiryAfter(storedAt: number, ttlMs: number): number | undefined {
  const expiresAt = storedAt + ttlMs;
  return ttlMs > 0 && Number.isFinite(expiresAt) ? expiresAt : undefined;
}
