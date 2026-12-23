import { decodeProfilePointer, relaySet } from "applesauce-core/helpers";

const HEX64 = /^[0-9a-f]{64}$/i;

export interface CvmServerAddress {
  /** The server's hex pubkey */
  pubkey: string;
  /** Where an nprofile says the server is reached; empty for a bare key */
  relays: string[];
}

/** Valid relay URLs only, normalized and without duplicates */
function validRelays(relays: readonly string[]): string[] {
  return relaySet(
    relays.filter((relay) => {
      try {
        return /^wss?:$/.test(new URL(relay).protocol);
      } catch {
        return false;
      }
    }),
  );
}

/** A CVM server's address: a hex pubkey, npub or nprofile, with or without "nostr:" */
export function parseCvmServer(input: string): CvmServerAddress | undefined {
  const value = input.trim().replace(/^nostr:/i, "");
  if (HEX64.test(value)) return { pubkey: value.toLowerCase(), relays: [] };
  if (!/^(npub|nprofile)1/i.test(value)) return undefined;
  try {
    const pointer = decodeProfilePointer(value);
    return pointer
      ? { pubkey: pointer.pubkey, relays: validRelays(pointer.relays ?? []) }
      : undefined;
  } catch {
    // Still being typed
    return undefined;
  }
}
