import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * The canonical form of a URL: parsed and re-serialized (lowercase host,
 * default port dropped) without the fragment. The query is kept, since signed
 * URLs and size variants serve different bytes.
 */
export function normalizePinUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** The key a URL is pinned under: the sha256 of its normalized form */
export function hashPinUrl(url: string): string | undefined {
  const normalized = normalizePinUrl(url);
  return normalized && bytesToHex(sha256(utf8ToBytes(normalized)));
}
