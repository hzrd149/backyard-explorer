import { isHexKey, normalizeToPubkey } from "applesauce-core/helpers";

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** A hex or npub public key as lowercase hex, or null for anything else */
export function normalizeSyncPubkey(value: string): string | null {
  if (!isHexKey(value) && !value.startsWith("npub1")) return null;
  try {
    return normalizeToPubkey(value);
  } catch {
    return null;
  }
}

function parseNip05Identifier(
  value: string,
): { name: string; domain: string } | null {
  let name: string;
  let domain: string;
  const separator = value.indexOf("@");

  if (separator === -1) {
    name = "_";
    domain = value;
  } else {
    if (separator !== value.lastIndexOf("@")) return null;
    name = value.slice(0, separator) || "_";
    domain = value.slice(separator + 1);
  }

  domain = domain.toLowerCase();
  if (!/^[a-z0-9._-]+$/.test(name)) return null;
  if (
    !domain.includes(".") ||
    !domain
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return null;

  return { name, domain };
}

/**
 * Resolves a hex key, npub or NIP-05 identifier to a hex pubkey. Root
 * identifiers can be written `_@example.com`, `@example.com` or `example.com`.
 * Returns null when the value is none of those; throws when NIP-05 fails.
 */
export async function resolveSyncPubkey(
  value: string,
  fetcher: Fetch = (input, init) => fetch(input, init),
): Promise<string | null> {
  const pubkey = normalizeSyncPubkey(value);
  if (pubkey) return pubkey;

  const identifier = parseNip05Identifier(value);
  if (!identifier) return null;

  const url = new URL(`https://${identifier.domain}/.well-known/nostr.json`);
  url.searchParams.set("name", identifier.name);
  const response = await fetcher(url, {
    headers: { accept: "application/json" },
    redirect: "manual",
  });
  if (!response.ok) {
    throw new Error(
      `Failed to resolve NIP-05 identifier ${value}: HTTP ${response.status}`,
    );
  }

  let document: unknown;
  try {
    document = await response.json();
  } catch {
    throw new Error(
      `Failed to resolve NIP-05 identifier ${value}: invalid JSON response`,
    );
  }
  const names =
    document && typeof document === "object"
      ? (document as Record<string, unknown>).names
      : null;
  const resolved =
    names && typeof names === "object"
      ? (names as Record<string, unknown>)[identifier.name]
      : null;
  if (typeof resolved !== "string" || !/^[0-9a-f]{64}$/.test(resolved)) {
    throw new Error(
      `NIP-05 identifier ${value} did not resolve to a valid public key`,
    );
  }

  return resolved;
}
