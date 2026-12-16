/** UTF-8 byte length of a string. */
export function byteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

/** Characters that benefit from measurement exclusion. */
export function characterLength(content: string): number {
  return content.length;
}

/** Fraction of bytes saved, clamped to [0, 1]; 0 when nothing was saved. */
export function reductionRatio(originalBytes: number, optimizedBytes: number): number {
  if (originalBytes <= 0 || optimizedBytes >= originalBytes) {
    return 0;
  }
  return (originalBytes - optimizedBytes) / originalBytes;
}
