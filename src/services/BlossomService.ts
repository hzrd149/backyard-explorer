import mime from "mime";
import { getBlobPin } from "./BlobPins";
import {
  registerPinCandidate,
  registerProxiedSource,
  setCacheUrlResolver,
} from "./BlobRecovery";
import { getBlossomProxyUrl, isAutoPinEnabled } from "./ConfigService";

interface ParsedBud01Url {
  hash: string;
  ext: string | null;
  urlObj: URL;
}

function parseBud01Url(url: string): ParsedBud01Url | null {
  try {
    const urlObj = new URL(url);
    if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
      return null;
    }

    const pathParts = urlObj.pathname.split("/").filter(Boolean);
    if (pathParts.length === 0) return null;

    const filename = pathParts[pathParts.length - 1];
    const parts = filename.split(".");
    if (parts.length < 1) return null;

    const hash = parts[0]?.toLowerCase();
    if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;

    const ext =
      parts.length > 1 && /^[a-z0-9]{1,5}$/i.test(parts[parts.length - 1] || "")
        ? parts[parts.length - 1]!.toLowerCase()
        : null;

    return {
      hash,
      ext,
      urlObj,
    };
  } catch {
    return null;
  }
}

/**
 * Check if a URL matches the BUD-01 pattern with a SHA-256 filename.
 */
export function isBud01Url(url: string): boolean {
  return parseBud01Url(url) !== null;
}

/**
 * Check if a string is a BUD-10 URI: blossom:{sha256}.{ext}?xs={server}&as={pubkey}
 */
export function isBud10Uri(uri: string): boolean {
  return uri.startsWith("blossom:");
}

/**
 * Extract SHA-256 hash from a BUD-01 URL
 */
export function extractHashFromUrl(url: string): string | null {
  return parseBud01Url(url)?.hash ?? null;
}

/**
 * Get file extension from URL or MIME type
 */
export function getFileExtension(
  url: string | null,
  mimeType?: string,
): string | null {
  // Try to get extension from URL first
  if (url) {
    try {
      const urlObj = new URL(url);
      const pathParts = urlObj.pathname.split("/").filter(Boolean);
      if (pathParts.length > 0) {
        const filename = pathParts[pathParts.length - 1];
        const parts = filename.split(".");
        if (parts.length > 1) {
          const ext = parts[parts.length - 1].toLowerCase();
          // Only return if it's a reasonable extension (1-5 chars, alphanumeric)
          if (/^[a-z0-9]{1,5}$/i.test(ext)) {
            return ext;
          }
        }
      }
    } catch {
      // Invalid URL, fall back to MIME type
    }
  }

  // Use mime package to get extension from MIME type
  if (mimeType) {
    const ext = mime.getExtension(mimeType);
    if (ext) {
      return ext;
    }
  }

  return null;
}

/**
 * Construct a Blossom proxy URL from just the SHA-256 hash
 * Format: {proxyBase}/{sha256}.{ext}?as={pubkey}
 */
export function constructBlossomProxyUrl(
  sha256: string,
  ext?: string | null,
  pubkey?: string,
): string | null {
  const proxyBase = getBlossomProxyUrl();
  if (!proxyBase) return null;

  // Validate SHA-256 hash
  if (!/^[0-9a-f]{64}$/i.test(sha256)) return null;

  const hash = sha256.toLowerCase();
  const extension = ext ? `.${ext}` : "";
  const proxyUrl = new URL(`/${hash}${extension}`, proxyBase);

  // Add author pubkey as `as` parameter if provided
  if (pubkey) {
    proxyUrl.searchParams.append("as", pubkey);
  }

  return proxyUrl.toString();
}

/**
 * Transform a BUD-01 URL to Blossom proxy format
 */
function transformBud01Url(
  url: string,
  pubkey?: string,
  declaredSha256?: string,
): string | null {
  const proxyBase = getBlossomProxyUrl();
  if (!proxyBase) return null;

  const parsed = parseBud01Url(url);
  if (!parsed) return null;

  // NIP-96 servers (e.g. nostpic.com) name files by the hash of the original
  // upload but serve transcoded bytes, so prefer the imeta / NIP-94 `x` hash
  const declared =
    declaredSha256 && /^[0-9a-f]{64}$/i.test(declaredSha256)
      ? declaredSha256.toLowerCase()
      : undefined;
  // A pin means the user trusted bytes that don't match the declared hash
  const pin = getBlobPin(url);
  const hash = pin?.sha256 ?? declared ?? parsed.hash;

  try {
    const extension = parsed.ext ? `.${parsed.ext}` : "";
    const proxyUrl = new URL(`/${hash}${extension}`, proxyBase);

    parsed.urlObj.searchParams.forEach((value, key) => {
      proxyUrl.searchParams.append(key, value);
    });

    // Add server hint (sx parameter) - original hostname
    proxyUrl.searchParams.append("sx", parsed.urlObj.hostname);

    // Add author pubkey as `as` parameter if provided
    if (pubkey) {
      proxyUrl.searchParams.append("as", pubkey);
    }

    const proxied = proxyUrl.toString();
    // Lets a failed load fall back to the original URL, e.g. hosts that serve
    // the blob under a path Blossom servers don't use
    registerProxiedSource(proxied, {
      sha256: hash,
      acceptedHashes: [...new Set([declared ?? parsed.hash, parsed.hash])],
      source: url,
      proxyBase,
      ext: parsed.ext,
    });
    return proxied;
  } catch {
    return null;
  }
}

/**
 * Serve a URL without a hash in its path from the cache, by its declared
 * imeta / NIP-94 hash or by its pin. Without either it stays as is, and is
 * pinned once it loads if automatic pinning is on.
 */
function transformPlainUrl(
  url: string,
  pubkey?: string,
  declaredSha256?: string,
  type?: string,
): string | null {
  const proxyBase = getBlossomProxyUrl();
  if (!proxyBase) return null;

  let urlObj: URL;
  try {
    urlObj = new URL(url);
  } catch {
    return null;
  }
  if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") return null;

  const declared =
    declaredSha256 && /^[0-9a-f]{64}$/i.test(declaredSha256)
      ? declaredSha256.toLowerCase()
      : undefined;
  const pin = getBlobPin(url);
  const hash = pin?.sha256 ?? declared;
  if (!hash) {
    if (isAutoPinEnabled()) registerPinCandidate(url, proxyBase);
    return null;
  }

  const ext = getFileExtension(url, type);
  const proxyUrl = new URL(`/${hash}${ext ? `.${ext}` : ""}`, proxyBase);
  proxyUrl.searchParams.append("sx", urlObj.hostname);
  if (pubkey) proxyUrl.searchParams.append("as", pubkey);

  const proxied = proxyUrl.toString();
  registerProxiedSource(proxied, {
    sha256: hash,
    acceptedHashes: declared ? [declared] : [],
    source: url,
    proxyBase,
    ext,
  });
  return proxied;
}

/**
 * Transform a BUD-10 URI to Blossom proxy format
 */
function transformBud10Uri(uri: string, pubkey?: string): string | null {
  const proxyBase = getBlossomProxyUrl();
  if (!proxyBase) return null;

  try {
    // Remove "blossom:" prefix and build proxy URL
    const uriWithoutScheme = uri.replace(/^blossom:/, "");
    const proxyUrl = new URL(uriWithoutScheme, proxyBase);

    // Map xs (server hints) to sx parameter
    const xsValues = proxyUrl.searchParams.getAll("xs");
    proxyUrl.searchParams.delete("xs");
    xsValues.forEach((server) => {
      // Remove protocol if present
      const cleanServer = server.replace(/^https?:\/\//, "");
      proxyUrl.searchParams.append("sx", cleanServer);
    });

    // Add author pubkey as `as` parameter if provided (and not already present)
    if (pubkey && !proxyUrl.searchParams.has("as")) {
      proxyUrl.searchParams.append("as", pubkey);
    }

    return proxyUrl.toString();
  } catch {
    return null;
  }
}

/**
 * Check if a URL is already being served through the configured Blossom proxy.
 * Returns true when the URL's origin matches the configured proxy base URL.
 */
export function isBlossomProxiedUrl(url: string): boolean {
  const proxyBase = getBlossomProxyUrl();
  if (!proxyBase) return false;
  try {
    const urlObj = new URL(url);
    const proxyObj = new URL(proxyBase);
    return urlObj.origin === proxyObj.origin;
  } catch {
    return false;
  }
}

/**
 * Transform a Blossom URL (BUD-01 or BUD-10) to use the proxy server
 *
 * @param url - The URL to transform (can be null for hash-only construction)
 * @param metadata - Optional metadata with sha256, type, and pubkey
 * @returns Transformed URL or null if transformation is not possible/needed
 */
export function transformBlossomUrl(
  url: string | null,
  metadata?: {
    sha256?: string;
    type?: string;
    pubkey?: string;
  },
): string | null {
  const proxyBase = getBlossomProxyUrl();
  if (!proxyBase) {
    // If proxy not configured, return original URL or null
    return url;
  }

  // If URL is null but we have SHA-256 hash, construct from hash
  if (!url && metadata?.sha256) {
    const ext = getFileExtension(null, metadata.type);
    return constructBlossomProxyUrl(metadata.sha256, ext, metadata.pubkey);
  }

  if (!url) return null;

  // Check if it's a BUD-10 URI
  if (isBud10Uri(url)) {
    return transformBud10Uri(url, metadata?.pubkey);
  }

  // Check if it's a BUD-01 URL
  if (isBud01Url(url)) {
    return transformBud01Url(url, metadata?.pubkey, metadata?.sha256);
  }

  // No hash in the URL: use its declared hash or pin, if it has either
  return (
    transformPlainUrl(
      url,
      metadata?.pubkey,
      metadata?.sha256,
      metadata?.type,
    ) ?? url
  );
}

// Media shown before its pin was looked up is switched to the cache with this
setCacheUrlResolver((url) => transformBlossomUrl(url));
