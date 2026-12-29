/** Seeded pseudo-random helpers. No Math.random, clock, or locale dependence. */
export class Random {
  private state: number;

  constructor(seed: string) {
    // FNV-1a turns the textual seed into the 32-bit initial state.
    let hash = 0x811c9dc5;
    for (const byte of Buffer.from(seed, "utf8")) {
      hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    }
    this.state = hash;
  }

  /** mulberry32: a float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [min, max], both inclusive. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  pick<T>(values: readonly T[]): T {
    const value = values[this.int(0, values.length - 1)];
    if (value === undefined) {
      throw new Error("pick() needs a non-empty list");
    }
    return value;
  }

  /** Distinct picks, in shuffled order. */
  sample<T>(values: readonly T[], count: number): T[] {
    const pool = [...values];
    const chosen: T[] = [];
    while (chosen.length < count && pool.length > 0) {
      chosen.push(...pool.splice(this.int(0, pool.length - 1), 1));
    }
    return chosen;
  }

  hex(length: number): string {
    let out = "";
    while (out.length < length) {
      out += this.int(0, 15).toString(16);
    }
    return out;
  }

  /** Mixed-case identifier text as used in tool-call ids. */
  token(length: number): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    let out = "";
    while (out.length < length) {
      out += alphabet.charAt(this.int(0, alphabet.length - 1));
    }
    return out;
  }

  /** A decimal with exactly `digits` fraction digits, as text. */
  decimal(min: number, max: number, digits: number): string {
    let fraction = "";
    while (fraction.length < digits) {
      fraction += String(this.int(0, 9));
    }
    return digits === 0
      ? String(this.int(min, max))
      : `${String(this.int(min, max))}.${fraction}`;
  }
}

/** Left-pads a number with zeros. */
export function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** ISO timestamp `offsetMs` after a fixed base instant. */
export function timestamp(offsetMs: number): string {
  return new Date(Date.UTC(2026, 2, 9, 8, 0, 0) + offsetMs).toISOString();
}
