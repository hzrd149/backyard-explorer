import {
  type FileMetadataFields,
  getFileMetadata,
  getMediaAttachments,
  getSha256FromURL,
  isSha256,
  parseBlossomURI,
} from "applesauce-common/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { Tokens } from "applesauce-core/helpers/regexp";
import {
  isAudioURL,
  isImageURL,
  isVideoURL,
} from "applesauce-core/helpers/url";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { loadBlobPin, normalizePinUrl, saveBlobPin } from "./BlobPins";
import type { BlobInventory } from "./BlobInventory";
import { fetchMediaBytes } from "./MediaCorsProxy";

/**
 * Mirrors the media synced events reference into the local Blossom cache,
 * ported from the nostr-sync CLI. Media URLs are trusted on first use: the
 * first time a URL is seen its bytes are hashed and pinned (in the app's
 * shared media pins), then the cache is asked to fetch it at that hash.
 */

const CACHE_CONCURRENCY = 4;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Where pins are read and written; the app's media pins by default */
export interface PinBook {
  /** The pinned hash; may reject when the pin can't be looked up */
  get(url: string): string | undefined | Promise<string | undefined>;
  set(url: string, sha256: string): void | Promise<void>;
}

const blobPins: PinBook = {
  // Lookups made while syncing are batched with each other (see KvLoader)
  get: async (url) => (await loadBlobPin(url))?.sha256,
  set: async (url, hash) => {
    await saveBlobPin(url, hash);
  },
};

export interface BlossomReference {
  sha256: string;
  urls: string[];
  servers: string[];
  authors: string[];
}

interface MutableReference {
  sha256: string;
  urls: Set<string>;
  servers: Set<string>;
  authors: Set<string>;
}

export interface MediaCacheStats {
  cached: number;
  failed: number;
  /** URLs pinned for the first time during this run */
  pinned: number;
  /** Unhashed media the browser couldn't read (usually CORS), so it wasn't pinned */
  unverifiable: number;
}

function validHash(value: string | undefined): string | undefined {
  const hash = value?.toLowerCase();
  return hash && isSha256(hash) ? hash : undefined;
}

function sourceUrl(value: string | undefined): string | undefined {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "http:" || url.protocol === "https:"
    ? url.toString()
    : undefined;
}

function hashFromUrl(value: string | undefined): string | undefined {
  const url = sourceUrl(value);
  return url ? validHash(getSha256FromURL(url)) : undefined;
}

function mergeReference(
  target: MutableReference,
  source: BlossomReference,
): void {
  for (const url of source.urls) target.urls.add(url);
  for (const server of source.servers) target.servers.add(server);
  for (const author of source.authors) target.authors.add(author);
}

function addReference(
  references: Map<string, MutableReference>,
  sha256: string | undefined,
  options: {
    urls?: (string | undefined)[];
    servers?: string[];
    authors?: string[];
  },
): void {
  const hash = validHash(sha256);
  if (!hash) return;

  let reference = references.get(hash);
  if (!reference) {
    reference = {
      sha256: hash,
      urls: new Set(),
      servers: new Set(),
      authors: new Set(),
    };
    references.set(hash, reference);
  }

  for (const value of options.urls ?? []) {
    const url = sourceUrl(value);
    if (url) reference.urls.add(url);
  }
  for (const server of options.servers ?? []) {
    if (server) reference.servers.add(server);
  }
  for (const author of options.authors ?? []) {
    if (/^[0-9a-f]{64}$/i.test(author))
      reference.authors.add(author.toLowerCase());
  }
}

function addMetadata(
  references: Map<string, MutableReference>,
  metadata: FileMetadataFields,
  author: string,
  fallbackHash?: string,
): void {
  const hash =
    validHash(metadata.sha256) ??
    validHash(fallbackHash) ??
    hashFromUrl(metadata.url);
  addReference(references, hash, {
    urls: [metadata.url, ...(metadata.fallback ?? [])],
    authors: [author],
  });

  for (const url of [
    metadata.thumbnail,
    metadata.image,
    ...(metadata.fallback ?? []),
  ]) {
    addReference(references, hashFromUrl(url), {
      urls: [url],
      authors: [author],
    });
  }
}

function addParsedString(
  references: Map<string, MutableReference>,
  value: string,
  author: string,
): void {
  for (const match of value.matchAll(Tokens.blossom)) {
    const blossom = parseBlossomURI(match[0]);
    if (!blossom) continue;
    addReference(references, blossom.sha256, {
      servers: blossom.servers,
      authors: [...blossom.authors, author],
    });
  }
  for (const match of value.matchAll(Tokens.link)) {
    addReference(references, hashFromUrl(match[0]), {
      urls: [match[0]],
      authors: [author],
    });
  }
}

/** Every blob an event references by hash: BUD-10 URIs, hashed URLs and NIP-92/94 metadata */
export function extractBlossomReferences(
  event: NostrEvent,
): BlossomReference[] {
  const references = new Map<string, MutableReference>();
  addParsedString(references, event.content, event.pubkey);

  for (const tag of event.tags) {
    for (const value of tag.slice(1))
      addParsedString(references, value, event.pubkey);

    if ((tag[0] === "thumb" || tag[0] === "image") && tag[1]) {
      addReference(references, validHash(tag[2]) ?? hashFromUrl(tag[1]), {
        urls: [tag[1]],
        authors: [event.pubkey],
      });
    }
  }

  const topLevelHashes = event.tags
    .filter((tag) => tag[0] === "x")
    .map((tag) => validHash(tag[1]))
    .filter((hash): hash is string => !!hash);
  getMediaAttachments(event).forEach((metadata, index) => {
    addMetadata(references, metadata, event.pubkey, topLevelHashes[index]);
  });

  const fileMetadata = getFileMetadata(event);
  if (fileMetadata) addMetadata(references, fileMetadata, event.pubkey);

  return [...references.values()].map((reference) => ({
    sha256: reference.sha256,
    urls: [...reference.urls],
    servers: [...reference.servers],
    authors: [...reference.authors],
  }));
}

function isMediaUrl(url: string): boolean {
  return isImageURL(url) || isVideoURL(url) || isAudioURL(url);
}

/**
 * Every HTTP(S) media URL an event references: URLs with a declared hash,
 * URLs from NIP-92/NIP-94 metadata and thumb/image tags, and content links
 * with a media file extension
 */
export function extractMediaUrls(event: NostrEvent): string[] {
  const urls = new Set<string>();
  const add = (value: string | undefined) => {
    const url = value && normalizePinUrl(value);
    if (url) urls.add(url);
  };
  const addLinks = (value: string) => {
    for (const match of value.matchAll(Tokens.link)) {
      if (hashFromUrl(match[0]) || isMediaUrl(match[0])) add(match[0]);
    }
  };
  const addMetadata = (metadata: FileMetadataFields) => {
    add(metadata.url);
    for (const url of metadata.fallback ?? []) add(url);
    add(metadata.thumbnail);
    add(metadata.image);
  };

  addLinks(event.content);
  for (const tag of event.tags) {
    for (const value of tag.slice(1)) addLinks(value);
    if (tag[0] === "thumb" || tag[0] === "image") add(tag[1]);
  }
  getMediaAttachments(event).forEach(addMetadata);
  const fileMetadata = getFileMetadata(event);
  if (fileMetadata) addMetadata(fileMetadata);
  return [...urls];
}

/** Content types that mean a server answered a media URL with an error or landing page */
function isErrorPage(response: Response): boolean {
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  return type === "text/html" || type === "application/xhtml+xml";
}

/** Thrown when the browser can't read a response, typically because of CORS */
class UnreadableError extends Error {}

type CacheJob =
  { type: "blob"; reference: MutableReference } | { type: "url"; url: string };

export interface MediaCacheOptions {
  fetch?: Fetch;
  log?: (message: string) => void;
  concurrency?: number;
  pins?: PinBook;
  /** Download and pin unhashed media on first use (the app's "pin media" setting) */
  pinUnhashed?: boolean;
  downloadTimeoutMs?: number;
  /**
   * The cache's BUD-14 inventory: blobs it (probably) holds are skipped
   * without asking the cache, and blobs stored here are recorded in it
   */
  inventory?: Pick<BlobInventory, "has" | "markStored">;
}

export class SyncMediaCache {
  readonly #base: string;
  readonly #fetch: Fetch;
  readonly #log: (message: string) => void;
  readonly #concurrency: number;
  readonly #pins: PinBook;
  readonly #pinUnhashed: boolean;
  readonly #downloadTimeoutMs: number;
  readonly #inventory: MediaCacheOptions["inventory"];
  readonly #queued = new Map<string, CacheJob>();
  readonly #inFlight = new Set<string>();
  readonly #cached = new Set<string>();
  /** Normalized URLs already handled this run, so each is downloaded at most once */
  readonly #seenUrls = new Set<string>();
  readonly #drainWaiters = new Set<() => void>();
  #active = 0;
  #failures = 0;
  #pinned = 0;
  #unverifiable = 0;

  constructor(base: string, options: MediaCacheOptions = {}) {
    this.#base = base;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#log = options.log ?? (() => {});
    this.#concurrency = options.concurrency ?? CACHE_CONCURRENCY;
    this.#pins = options.pins ?? blobPins;
    this.#pinUnhashed = options.pinUnhashed ?? true;
    this.#downloadTimeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    this.#inventory = options.inventory;
  }

  enqueue(event: NostrEvent): void {
    // References with source URLs are handled per URL through pins; the rest
    // are hash-only hints
    for (const reference of extractBlossomReferences(event)) {
      if (reference.urls.length === 0) this.enqueueReference(reference);
    }
    for (const url of extractMediaUrls(event)) this.enqueueUrl(url);
  }

  /** Caches a blob by hash, sending server and author hints */
  enqueueReference(reference: BlossomReference): void {
    if (reference.urls.length > 0) {
      for (const url of reference.urls) this.enqueueUrl(url);
      return;
    }
    if (this.#cached.has(reference.sha256)) return;
    const key = `blob:${reference.sha256}`;
    const queued = this.#queued.get(key);
    if (queued?.type === "blob") {
      mergeReference(queued.reference, reference);
    } else {
      const mutable: MutableReference = {
        sha256: reference.sha256,
        urls: new Set(),
        servers: new Set(),
        authors: new Set(),
      };
      mergeReference(mutable, reference);
      this.#queued.set(key, { type: "blob", reference: mutable });
    }
    if (!this.#inFlight.has(key)) this.#pump();
  }

  /** Pins a media URL on first use, then caches the pinned blob from that URL */
  enqueueUrl(value: string): void {
    const url = normalizePinUrl(value);
    if (!url || this.#seenUrls.has(url)) return;
    this.#seenUrls.add(url);
    this.#queued.set(`url:${url}`, { type: "url", url });
    this.#pump();
  }

  progress(): MediaCacheStats {
    return {
      cached: this.#cached.size,
      failed: this.#failures,
      pinned: this.#pinned,
      unverifiable: this.#unverifiable,
    };
  }

  async drain(): Promise<MediaCacheStats> {
    if (this.#active > 0 || this.#queued.size > 0) {
      await new Promise<void>((resolve) => this.#drainWaiters.add(resolve));
    }
    return this.progress();
  }

  #pump(): void {
    while (this.#active < this.#concurrency && this.#queued.size > 0) {
      const entry = this.#queued.entries().next().value as
        [string, CacheJob] | undefined;
      if (!entry) break;
      const [key, job] = entry;
      this.#queued.delete(key);
      if (this.#inFlight.has(key)) continue;
      if (job.type === "blob" && this.#cached.has(job.reference.sha256))
        continue;

      this.#active++;
      this.#inFlight.add(key);
      const work =
        job.type === "blob"
          ? this.#cacheBlob(job.reference)
          : this.#cacheUrl(job.url);
      void work.finally(() => {
        this.#active--;
        this.#inFlight.delete(key);
        this.#pump();
        if (this.#active === 0 && this.#queued.size === 0) {
          for (const resolve of this.#drainWaiters) resolve();
          this.#drainWaiters.clear();
        }
      });
    }
  }

  #fail(subject: string, error: unknown): void {
    this.#failures++;
    this.#log(
      `Blossom cache ${subject}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  /** Whether the inventory says the cache already holds a blob */
  #inInventory(hash: string): boolean {
    if (this.#inventory?.has(hash) !== true) return false;
    this.#cached.add(hash);
    return true;
  }

  async #cacheBlob(reference: MutableReference): Promise<void> {
    if (this.#inInventory(reference.sha256)) return;
    try {
      await this.#put(reference.sha256, (url) => {
        for (const server of reference.servers)
          url.searchParams.append("xs", server);
        for (const author of reference.authors)
          url.searchParams.append("as", author);
      });
    } catch (error) {
      this.#fail(reference.sha256, error);
    }
  }

  async #cacheUrl(url: string): Promise<void> {
    let hash: string | undefined;
    try {
      hash = await this.#pins.get(url);
      if (!hash) {
        const declared = hashFromUrl(url);
        if (!this.#pinUnhashed) {
          // Without first-use pinning only URLs that name their hash are cached
          if (!declared) return;
          hash = declared;
        } else {
          try {
            hash = await this.#download(url);
            await this.#pins.set(url, hash);
            this.#pinned++;
          } catch (error) {
            if (!(error instanceof UnreadableError)) throw error;
            // The browser can't read it, but the cache can still fetch and
            // verify a URL that names its own hash
            if (!declared) {
              this.#unverifiable++;
              return;
            }
            hash = declared;
          }
        }
      }
      if (this.#cached.has(hash) || this.#inInventory(hash)) return;
      // The cache re-fetches the URL and rejects bytes that don't match the
      // hash, so changed content is reported without replacing the pin
      await this.#put(hash, (target) => target.searchParams.append("url", url));
    } catch (error) {
      this.#fail(hash ? `${hash} from ${url}` : url, error);
    }
  }

  /** Downloads a URL and returns the SHA-256 of its exact bytes, streaming */
  async #download(url: string): Promise<string> {
    let response: Response;
    try {
      const signal = AbortSignal.timeout(this.#downloadTimeoutMs);
      response = await fetchMediaBytes(url, signal, this.#fetch);
    } catch (error) {
      // fetch rejects with a TypeError for CORS and network failures alike
      if (error instanceof TypeError) throw new UnreadableError(error.message);
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`download failed with ${response.status}`);
    }
    if (isErrorPage(response)) {
      await response.body?.cancel();
      throw new Error(
        `download returned ${response.headers.get("content-type")}, not media`,
      );
    }
    const hash = sha256.create();
    const reader = response.body?.getReader();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
      }
    }
    return bytesToHex(hash.digest());
  }

  async #put(hash: string, hints: (url: URL) => void): Promise<void> {
    const url = new URL(`/${hash}`, this.#base);
    hints(url);
    const response = await this.#fetch(url, {
      method: "PUT",
      credentials: "omit",
    });
    if (!response.ok) {
      const detail = (await response.text()).trim();
      throw new Error(`${response.status}${detail ? ` ${detail}` : ""}`);
    }
    await response.body?.cancel();
    this.#cached.add(hash);
    this.#inventory?.markStored(hash);
  }
}
