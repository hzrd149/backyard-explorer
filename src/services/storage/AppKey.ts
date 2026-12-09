import {
  generateSecretKey,
  getPublicKey,
  normalizeToSecretKey,
  npubEncode,
  nsecEncode,
} from "applesauce-core/helpers";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

/**
 * A Nostr key the app generates and keeps in this browser, so it can sign in
 * to a storage server with an identity of its own instead of the user's
 * signer. It stays in localStorage and is never copied to a storage backend.
 */

const APP_KEY_STORAGE_KEY = "storage-app-key";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** The app's hex secret key, if it has one */
export function getAppKey(): string | undefined {
  const stored = storage()?.getItem(APP_KEY_STORAGE_KEY);
  return stored && /^[0-9a-f]{64}$/.test(stored) ? stored : undefined;
}

function saveAppKey(secret: Uint8Array): string {
  const store = storage();
  if (!store) throw new Error("localStorage is unavailable to keep the key");
  const hex = bytesToHex(secret);
  store.setItem(APP_KEY_STORAGE_KEY, hex);
  return hex;
}

/** The app's hex secret key, generating one the first time */
export function getOrCreateAppKey(): string {
  return getAppKey() ?? saveAppKey(generateSecretKey());
}

/** Replace the app's key with a new random one */
export function regenerateAppKey(): string {
  return saveAppKey(generateSecretKey());
}

/** Use an existing key (nsec or hex) as the app's key; throws if it isn't one */
export function importAppKey(input: string): string {
  const secret = normalizeToSecretKey(input.trim().replace(/^nostr:/, ""));
  if (!secret)
    throw new Error("Enter an nsec or a 64-character hex secret key");
  return saveAppKey(secret);
}

/** The hex pubkey of a hex secret key */
export function appPubkey(secret: string): string {
  return getPublicKey(hexToBytes(secret));
}

export function appNpub(secret: string): string {
  return npubEncode(appPubkey(secret));
}

export function appNsec(secret: string): string {
  return nsecEncode(hexToBytes(secret));
}
