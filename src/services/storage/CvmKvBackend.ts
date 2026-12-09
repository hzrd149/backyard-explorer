import { kvBatch } from "./KvDiagnostics";
import { milestone } from "../Diagnostics";
import {
  createKv,
  type KvCall,
  type KvHit,
  type KvPage,
} from "@hzrd149/cvm-kv";
import type { KvConnection } from "@hzrd149/cvm-kv/nostr";
import { PrivateKeySigner } from "@contextvm/sdk";
import { bytesToHex } from "@noble/hashes/utils.js";
import { getAppKey } from "./AppKey";
import {
  chunks,
  jsonBytes,
  MAX_BATCH,
  type JsonValue,
  type KvBackend,
  type KvNamespace,
} from "./KvBackend";

/** The relay ContextVM servers are usually reachable on */
export const DEFAULT_CVM_RELAYS = ["wss://relay.contextvm.org/"];

/**
 * What is needed to reconnect to a CVM KV server without asking the user
 * again. Each connection talks to the server with its own throwaway key, so
 * tabs never share one; the token binds each new key to the user's login.
 */
export interface CvmSession {
  /** The server's hex pubkey */
  pubkey: string;
  relays: string[];
  /**
   * Who the namespaces belong to: the user's window.nostr signer, or the key
   * the app keeps in this browser (see AppKey.ts). Absent means "signer".
   */
  identity?: CvmIdentity;
  /** The user's hex pubkey the namespaces belong to */
  userPubkey: string;
  /** Bearer token that resumes the login without a new signature */
  token?: string;
}

export type CvmIdentity = "signer" | "app";

interface UserSigner {
  getPublicKey(): Promise<string>;
  signEvent(template: {
    kind: number;
    content: string;
    created_at: number;
    tags: string[][];
  }): Promise<{
    id: string;
    pubkey: string;
    sig: string;
    kind: number;
    content: string;
    created_at: number;
    tags: string[][];
  }>;
}

/** The browser's window.nostr signer (NIP-07, or the window.nostr.js connect widget) */
export function windowSigner(): UserSigner {
  const signer = (globalThis as { nostr?: UserSigner }).nostr;
  if (!signer)
    throw new Error("Connect a Nostr signer to sign in to the storage server");
  return signer;
}

/** The app's own key, which must already exist */
export function appSigner(): UserSigner {
  const key = getAppKey();
  if (!key)
    throw new Error(
      "This browser no longer has the app's key; sign in again from Settings",
    );
  return new PrivateKeySigner(key) as unknown as UserSigner;
}

/** The signer that proves an identity */
export function signerFor(identity: CvmIdentity = "signer"): UserSigner {
  return identity === "app" ? appSigner() : windowSigner();
}

function newSessionKey(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Without a progress token, cvm-kv 0.1 calls can't use ContextVM's oversized
 * transfer, so every request and response has to fit in one event.
 */

/** Entries in the first scan page, before their size is known */
const FIRST_PAGE = 5;
/**
 * The most JSON a scan page should return. A response carries its result
 * twice (structured and as text) and grows about 3.5 times encrypted.
 */
const PAGE_BYTES = 28_000;
/** Entries are assumed at least this large when sizing pages */
const MIN_ENTRY_BYTES = 150;

function isTimeout(error: unknown): boolean {
  return /timed out/i.test(error instanceof Error ? error.message : "");
}

/** The most calls one connection has waiting on the server at once */
const MAX_CONCURRENT_CALLS = 4;

/**
 * A call that waits for a free slot, so however many namespaces read and
 * write at once, the server and relay see at most `max` requests in flight
 */
export function limitCalls(call: KvCall, max = MAX_CONCURRENT_CALLS): KvCall {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(name: string, args: Record<string, unknown>) => {
    if (active >= max) await new Promise<void>((go) => waiting.push(go));
    else active++;
    try {
      return await call<T>(name, args);
    } finally {
      // Hand the slot straight to the next call, or free it
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * The most JSON a write call carries. Encrypted and wrapped, a request grows
 * about 1.5 times, and the transport refuses events over 128 KiB.
 */
const MAX_CALL_BYTES = 60_000;

/** Entries split into calls of at most 128 items and {@link MAX_CALL_BYTES} */
export function sizedBatches<T extends readonly [string, JsonValue]>(
  entries: readonly T[],
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = jsonBytes(entry[1]) + entry[0].length * 3 + 32;
    if (
      batch.length &&
      (batch.length >= MAX_BATCH || bytes + size > MAX_CALL_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(entry);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

class CvmNamespace implements KvNamespace {
  private readonly kv;
  /** The largest entry seen, which sizes later pages and batches */
  private largest = MIN_ENTRY_BYTES;
  /** Lowered when a read doesn't arrive, so later reads ask for less */
  private ceiling = MAX_BATCH;

  private readonly name: string;
  constructor(call: KvCall, name: string) {
    this.name = name;
    this.kv = createKv(call, name);
  }

  private seen(key: string, value: JsonValue): void {
    this.largest = Math.max(
      this.largest,
      jsonBytes(value) + key.length * 3 + 32,
    );
  }

  /** How many entries one response should carry */
  private pageSize(): number {
    return Math.min(
      this.ceiling,
      Math.max(1, Math.floor(PAGE_BYTES / this.largest)),
    );
  }

  /**
   * Read keys in calls sized from the largest entry seen, so each encrypted
   * response fits in one Nostr event; a call that never answers is asked
   * again in smaller pieces.
   */
  async getMany(keys: readonly string[]) {
    const found = new Map<string, JsonValue>();
    let rest = [...new Set(keys)];
    while (rest.length) {
      const batch = rest.slice(0, this.pageSize());
      let hits: KvHit[];
      try {
        hits = await kvBatch("cvm", this.name, `get ${batch.length} keys`, () =>
          this.kv.getMany(batch),
        );
      } catch (error) {
        if (batch.length === 1 || !isTimeout(error)) throw error;
        this.ceiling = Math.max(1, Math.floor(batch.length / 4));
        milestone(
          "kv",
          `cvm ${this.name} · read timed out; retrying with at most ${this.ceiling} keys`,
          "warn",
        );
        continue;
      }
      rest = rest.slice(batch.length);
      hits.forEach((hit, i) => {
        if (!hit.found) return;
        this.seen(batch[i], hit.value);
        found.set(batch[i], hit.value);
      });
    }
    return keys.map((key) => found.get(key));
  }

  async hasEntries() {
    const page = await kvBatch("cvm", this.name, "scan up to 1 entry", () =>
      this.kv.scan({ limit: 1 }),
    );
    return page.entries.length > 0;
  }

  /**
   * Scan in pages sized from the largest entry seen so far, so each encrypted
   * response fits in one Nostr event; a page that never arrives is asked for
   * again in smaller pieces.
   */
  async *entries(): AsyncIterable<[string, JsonValue]> {
    let cursor: string | undefined;
    let limit = Math.min(FIRST_PAGE, this.pageSize());
    while (true) {
      let page: KvPage;
      try {
        page = await kvBatch(
          "cvm",
          this.name,
          `scan up to ${limit} entries`,
          () => this.kv.scan({ cursor, limit }),
        );
      } catch (error) {
        if (limit === 1 || !isTimeout(error)) throw error;
        limit = this.ceiling = Math.max(1, Math.floor(limit / 4));
        milestone(
          "kv",
          `cvm ${this.name} · scan timed out; retrying with at most ${limit} entries`,
          "warn",
        );
        continue;
      }
      for (const { key, value } of page.entries) {
        this.seen(key, value);
        yield [key, value];
      }
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
      limit = this.pageSize();
    }
  }

  async setMany(entries: readonly (readonly [string, JsonValue])[]) {
    for (const batch of sizedBatches(entries))
      await kvBatch("cvm", this.name, `set ${batch.length} keys`, () =>
        this.kv.setMany(batch.map(([key, value]) => ({ key, value }))),
      );
  }

  async deleteMany(keys: readonly string[]) {
    for (const batch of chunks(keys))
      await kvBatch("cvm", this.name, `delete ${batch.length} keys`, () =>
        this.kv.deleteMany(batch),
      );
  }

  async clear() {
    await kvBatch("cvm", this.name, "clear", () => this.kv.clear());
  }
}

export class CvmKvBackend implements KvBackend {
  readonly kind = "cvm";

  private readonly connection: KvConnection;
  /** Every namespace's calls, sharing one limit on requests in flight */
  private readonly call: KvCall;
  /** One client per namespace, so each keeps what it learned about sizes */
  private readonly namespaces = new Map<string, CvmNamespace>();
  /** The session as it is now, with the token the server last issued */
  readonly session: CvmSession;

  private constructor(connection: KvConnection, session: CvmSession) {
    this.connection = connection;
    this.call = limitCalls(connection.call);
    this.session = session;
  }

  /**
   * Connect and log in: with the saved token when there is one, otherwise (or
   * when the server rejects it) with a fresh signature from the user's signer.
   * Throws when the user's signer is a different key than the session's.
   */
  static async connect(
    session: Omit<CvmSession, "userPubkey"> & { userPubkey?: string },
    getSigner: () => UserSigner = () => signerFor(session.identity),
  ): Promise<CvmKvBackend> {
    const { connect, InvalidTokenError } =
      await import("@hzrd149/cvm-kv/nostr");
    const connection = await connect(
      session.pubkey,
      session.relays,
      new PrivateKeySigner(newSessionKey()),
    );
    try {
      let login: { pubkey: string; token: string } | undefined;
      if (session.token && session.userPubkey) {
        try {
          login = await connection.login(
            {
              getPublicKey: async () => session.userPubkey!,
              signEvent: () => {
                throw new Error("A token login needs no signature");
              },
            },
            session.token,
          );
        } catch (error) {
          if (!(error instanceof InvalidTokenError)) throw error;
        }
      }
      if (!login) {
        const signer = getSigner();
        const pubkey = await signer.getPublicKey();
        if (session.userPubkey && pubkey !== session.userPubkey)
          throw new Error(
            session.identity === "app"
              ? "This app's key is a different one than the one this storage was set up with"
              : "Your signer is a different key than the one this storage was set up with",
          );
        login = await connection.login(signer);
      }
      return new CvmKvBackend(connection, {
        pubkey: session.pubkey,
        relays: session.relays,
        identity: session.identity ?? "signer",
        userPubkey: login.pubkey,
        token: login.token,
      });
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }
  }

  namespace(name: string): KvNamespace {
    let ns = this.namespaces.get(name);
    if (!ns)
      this.namespaces.set(name, (ns = new CvmNamespace(this.call, name)));
    return ns;
  }

  /** End the login on the server, so the saved token no longer works */
  async logout(): Promise<void> {
    await this.connection.logout();
  }

  async close(): Promise<void> {
    await this.connection.close();
  }
}

/** Server pubkeys announcing the cvm-kv tools on these relays */
export async function discoverCvmServers(relays: string[]): Promise<string[]> {
  const { discover } = await import("@hzrd149/cvm-kv/nostr");
  return discover(relays);
}
