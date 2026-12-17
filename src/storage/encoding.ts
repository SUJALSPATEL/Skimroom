import { createHash } from "node:crypto";

/**
 * Whether every UTF-16 code unit forms valid Unicode.
 *
 * Buffer-based UTF-8 encoding replaces lone surrogates with U+FFFD, so two
 * distinct strings would otherwise hash to the same reference and bytes.
 */
export function isWellFormedUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** SHA-256 hex digest of a string's UTF-8 bytes or a raw byte buffer. */
export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** UTF-8 byte length of a string. */
export function utf8ByteLength(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

/** Whether a string is exactly 64 lowercase hexadecimal characters. */
export function isSha256Hex(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}
