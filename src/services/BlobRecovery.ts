import { createSignal, type Signal } from "solid-js";
import { createStore } from "solid-js/store";
import {
  type BlobPin,
  getBlobPin,
  hashPinUrl,
  loadBlobPin,
  normalizePinUrl,
  observeBlobPin,
  onBlobPinFound,
  saveBlobPin,
} from "./BlobPins";
import { getBlobInventory } from "./BlobInventory";
import { isAutoTrustEnabled } from "./ConfigService";
import { fetchMediaBytes } from "./MediaCorsProxy";

/**
 * Recovers media the local Blossom proxy could not find, and pins media that
 * can't be verified by hash (see BlobPins).
 *
 * Media URLs are rewritten to the local Blossom cache, which looks for the blob
 * on known Blossom servers. Some hosts (e.g. nostpic.com/media/<id>/<sha256>.webp)
 * serve blobs at paths no Blossom server uses, so the cache misses them. When a
 * proxied <img> or <video> fails, this fetches the original URL, checks the
 * bytes hash to the sha256 in the URL, shows them, and uploads them to the cache
 * so the proxied URL works on the next run.
 */

interface ProxiedSource {
  /** Lowercase hex sha256 the proxied URL asks the cache for */
  sha256: string;
  /**
   * Hashes the original bytes may verify against: the declared imeta `x` and
   * the hash in the URL, which differ on NIP-96 servers that transcode uploads.
   * A pin for the source URL is accepted too. Empty for URLs without a hash.
   */
  acceptedHashes: string[];
  /** The URL the event actually referenced */
  source: string;
  /** Base URL of the Blossom cache the proxied URL points at */
  proxyBase: string;
  ext: string | null;
}

/** Proxied URL (without fragment) → where it came from */
const sources = new Map<string, ProxiedSource>();
/** Source URL → object URL of verified bytes, or the in-flight recovery */
const recovered = new Map<string, Promise<string>>();
/** Elements showing recovered bytes: the proxied src they replaced, and the URL now shown */
const recoveredFrom = new WeakMap<Element, { from: string; to: string }>();

/**
 * Pin progress for a URL: `pinning` while it is downloaded and hashed
 * (including while queued), `pinned` once it is trusted at a hash
 */
export type PinState = "none" | "pinning" | "pinned";
/** Normalized URLs with a queued or running pin attempt */
const [pinning, setPinning] = createStore<Record<string, true | undefined>>({});

/** Whether a URL is unpinned, being pinned, or pinned, reactively */
export function getPinState(url: string): PinState {
  if (pinning[normalizePinUrl(url) ?? url]) return "pinning";
  return observeBlobPin(url) ? "pinned" : "none";
}

export type MediaStatus = "loading" | "loaded" | "failed";
interface MediaLoad {
  requested: string;
  displayed: string;
  status: MediaStatus;
}
// Multiple elements can request the same URL with different outcomes.
const statuses = new WeakMap<Element, Signal<MediaLoad | undefined>>();

function statusSignal(el: Element): Signal<MediaLoad | undefined> {
  let signal = statuses.get(el);
  if (!signal) {
    signal = createSignal<MediaLoad>();
    statuses.set(el, signal);
  }
  return signal;
}

/**
 * Whether media at a src has loaded, reactively. Recovered media counts
 * toward the proxied src it replaced.
 */
export function getMediaLoad(el: Element | undefined, src: string) {
  const load = el && statusSignal(el)[0]();
  return load?.requested === stripFragment(src) ? load : undefined;
}

/** The src an element's load state is tracked under */
function statusKey(el: Element): string | undefined {
  const src = el.getAttribute("src");
  if (!src) return undefined;
  const recovered = recoveredFrom.get(el);
  return recovered?.to === src ? recovered.from : stripFragment(src);
}

function setStatus(el: Element, status: MediaStatus): void {
  const key = statusKey(el);
  if (key)
    statusSignal(el)[1]({
      requested: key,
      displayed: el.getAttribute("src")!,
      status,
    });
}

/** Elements whose current failure we already handled and let through */
const givenUp = new WeakMap<Element, string>();
/** Why recovery failed for an element's src, for the error placeholder */
const failureReasons = new WeakMap<
  Element,
  { src: string; reason: string; offer?: PinOffer }
>();

/**
 * Media whose hash couldn't be verified, which the user may choose to trust
 * and pin (like accepting an unknown SSH host key)
 */
export interface PinOffer {
  /** The URL the event referenced */
  url: string;
  proxyBase: string;
  /** Hashes the bytes were expected to match */
  expected: string[];
  /** sha256 of the bytes the URL served, when the browser could read them */
  actual?: string;
  /** True when the URL was pinned and now serves different bytes */
  changed: boolean;
}

class RecoveryError extends Error {
  readonly offer?: PinOffer;
  constructor(message: string, offer?: PinOffer) {
    super(message);
    this.offer = offer;
  }
}

/** Bytes that failed verification, kept so trusting them needs no refetch */
const unverifiedBytes = new Map<string, Blob>();
const MAX_UNVERIFIED = 16;

function keepUnverified(url: string, blob: Blob): void {
  unverifiedBytes.delete(url);
  unverifiedBytes.set(url, blob);
  while (unverifiedBytes.size > MAX_UNVERIFIED) {
    unverifiedBytes.delete(unverifiedBytes.keys().next().value!);
  }
}

const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * An error page served with a success status (e.g. an SPA fallback) must not
 * be pinned as the file
 */
function looksLikeErrorPage(type: string | undefined): boolean {
  return !!type && /^text\/html\b/i.test(type);
}

/**
 * Pin unverified bytes without asking: only for URLs that weren't pinned
 * before (a pinned file that changed always asks), when the setting is on
 */
function canAutoTrust(offer: PinOffer): boolean {
  return !offer.changed && isAutoTrustEnabled();
}

function stripFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

/** Remember where a proxied URL came from, so a failed load can be recovered */
export function registerProxiedSource(
  proxiedUrl: string,
  source: ProxiedSource,
): void {
  sources.set(stripFragment(proxiedUrl), {
    ...source,
    sha256: source.sha256.toLowerCase(),
    acceptedHashes: source.acceptedHashes.map((h) => h.toLowerCase()),
  });
}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function cacheUrl(
  proxyBase: string,
  sha256: string,
  query?: URLSearchParams,
): string {
  const url = new URL(`/${sha256}`, proxyBase);
  if (query) url.search = query.toString();
  return url.toString();
}

/** Store verified bytes in the local cache. Failures only cost the next run a refetch. */
async function uploadToCache(
  proxyBase: string,
  sha256: string,
  blob: Blob,
): Promise<void> {
  try {
    const res = await fetch(cacheUrl(proxyBase, sha256), {
      method: "PUT",
      body: blob,
      headers: blob.type ? { "Content-Type": blob.type } : undefined,
      credentials: "omit",
    });
    if (res.ok) getBlobInventory(proxyBase).markStored(sha256);
    else {
      console.warn(
        `Blossom cache rejected ${sha256}: ${res.status} ${res.statusText}`,
      );
    }
  } catch (error) {
    console.warn(`Failed to upload ${sha256} to Blossom cache`, error);
  }
}

/** Hashes the original bytes may match: the URL's pin, then its declared hashes */
function acceptedHashes(
  entry: ProxiedSource,
  pin: BlobPin | undefined,
): string[] {
  return [...new Set([...(pin ? [pin.sha256] : []), ...entry.acceptedHashes])];
}

/**
 * Fetch the original URL, verify it, show it from memory and cache it.
 * If the browser can't read the original (usually CORS), ask the cache to
 * mirror it instead; the cache verifies the hash itself.
 */
async function recover(entry: ProxiedSource): Promise<string> {
  const host = hostOf(entry.source);
  let res: Response;
  try {
    res = await fetchMediaBytes(entry.source);
  } catch {
    return mirrorThroughCache(entry);
  }
  if (!res.ok) {
    throw new Error(
      `Not in the Blossom cache, and ${host} returned ${httpStatus(res)}`,
    );
  }

  const data = await res.arrayBuffer();
  const actual = await sha256Hex(data);
  const blob = new Blob([data], {
    type: res.headers.get("Content-Type") ?? "",
  });
  // Wait for the pin: trusting these bytes must not replace one not yet looked up
  const pin = await loadBlobPin(entry.source);
  const accepted = acceptedHashes(entry, pin);
  if (!accepted.includes(actual)) {
    keepUnverified(entry.source, blob);
    const offer: PinOffer = {
      url: entry.source,
      proxyBase: entry.proxyBase,
      expected: accepted,
      actual,
      changed: !!pin,
    };
    // The server answered successfully, so trust what it served
    if (canAutoTrust(offer) && !looksLikeErrorPage(blob.type)) {
      return acceptPinOffer(offer);
    }
    throw new RecoveryError(
      pin
        ? `The file from ${host} changed since it was pinned ` +
            `(pinned ${short(pin.sha256)}, got ${short(actual)})`
        : `Not in the Blossom cache, and the file from ${host} doesn't match its hash ` +
            `(expected ${accepted.map(short).join(" or ")}, got ${short(actual)})`,
      offer,
    );
  }
  void uploadToCache(entry.proxyBase, actual, blob);
  return URL.createObjectURL(blob);
}

async function mirrorThroughCache(entry: ProxiedSource): Promise<string> {
  const host = hostOf(entry.source);
  const pin = await loadBlobPin(entry.source);
  const sha256 = pin?.sha256 ?? entry.sha256;
  let res: Response;
  try {
    res = await fetch(
      cacheUrl(
        entry.proxyBase,
        sha256,
        new URLSearchParams({ url: entry.source }),
      ),
      { method: "PUT", credentials: "omit" },
    );
  } catch {
    throw new Error(
      `Not in the Blossom cache, ${host} couldn't be reached (network or CORS), and the cache couldn't be asked to mirror it`,
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    // 409: the cache fetched the file but it didn't match the hash
    const offer: PinOffer | undefined =
      res.status === 409
        ? {
            url: entry.source,
            proxyBase: entry.proxyBase,
            expected: acceptedHashes(entry, pin),
            changed: !!pin,
          }
        : undefined;
    if (offer && canAutoTrust(offer)) {
      try {
        return await acceptPinOffer(offer);
      } catch {
        // Fall through to let the user decide
      }
    }
    throw new RecoveryError(
      `Not in the Blossom cache, ${host} blocked the browser (network or CORS), ` +
        `and the cache couldn't mirror it: ${httpStatus(res)}${detail ? ` (${detail.trim().slice(0, 200)})` : ""}`,
      offer,
    );
  }
  getBlobInventory(entry.proxyBase).markStored(sha256);
  // A fresh URL, so the browser doesn't reuse the failed response
  const ext = entry.ext ? `.${entry.ext}` : "";
  return new URL(`/${sha256}${ext}`, entry.proxyBase).toString();
}

function recoverOnce(entry: ProxiedSource): Promise<string> {
  let pending = recovered.get(entry.source);
  if (!pending) {
    pending = recover(entry);
    // Forget failures so a later render can try again
    pending.catch(() => {
      if (recovered.get(entry.source) === pending) {
        recovered.delete(entry.source);
      }
    });
    recovered.set(entry.source, pending);
  }
  return pending;
}

function onMediaError(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLImageElement || el instanceof HTMLMediaElement)) {
    return;
  }

  const src = el.getAttribute("src");
  if (!src) return;
  if (givenUp.get(el) === src) {
    givenUp.delete(el);
    setStatus(el, "failed");
    return;
  }

  const entry = sources.get(stripFragment(src));
  if (!entry) {
    setStatus(el, "failed");
    return;
  }

  // The cache couldn't serve it, with server hints or not
  getBlobInventory(entry.proxyBase).record(entry.sha256, false);

  // Hold the error back from the component until recovery has had a go
  event.stopImmediatePropagation();
  const fragment = src.slice(stripFragment(src).length);

  recoverOnce(entry).then(
    (url) => {
      // The component moved on to another source in the meantime
      if (el.getAttribute("src") !== src) return;
      recoveredFrom.set(el, { from: stripFragment(src), to: url + fragment });
      el.setAttribute("src", url + fragment);
    },
    (error) => {
      console.warn(`Could not recover ${entry.source}`, error);
      if (el.getAttribute("src") !== src) return;
      failureReasons.set(el, {
        src,
        reason: error instanceof Error ? error.message : String(error),
        offer: error instanceof RecoveryError ? error.offer : undefined,
      });
      givenUp.set(el, src);
      el.dispatchEvent(new Event("error"));
    },
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function short(hash: string): string {
  return `${hash.slice(0, 8)}…`;
}

function httpStatus(res: Response): string {
  return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
}

/** The URL the event referenced, for a src that may point at the Blossom cache */
export function getOriginalUrl(src: string): string {
  return sources.get(stripFragment(src))?.source ?? src;
}

const MEDIA_ERROR_CODES: Record<number, string> = {
  1: "Loading was aborted",
  2: "Network error while loading",
  3: "The file could not be decoded",
  4: "The file is missing or in an unsupported format",
};

const PROBE_TIMEOUT = 5_000;

/** Ask the server why a URL failed, since <img> errors carry no detail */
async function probe(src: string): Promise<string | undefined> {
  if (!/^https?:/i.test(src)) return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT);
  try {
    const res = await fetch(src, {
      method: "HEAD",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return `${hostOf(src)} returned ${httpStatus(res)}`;
    const type = res.headers.get("Content-Type");
    return `${hostOf(src)} returned the file${type ? ` (${type})` : ""}, but the browser couldn't display it`;
  } catch {
    return controller.signal.aborted
      ? `${hostOf(src)} didn't respond within ${PROBE_TIMEOUT / 1000}s`
      : `${hostOf(src)} couldn't be reached (network error or blocked by CORS)`;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The best explanation available for why an <img> or <video> failed: the
 * recovery failure, the media element's error, or what the server says.
 */
export async function describeMediaError(
  el: HTMLImageElement | HTMLMediaElement,
): Promise<string> {
  const src = el.getAttribute("src") ?? "";
  const recovery = failureReasons.get(el);
  if (recovery?.src === src) return recovery.reason;

  const parts: string[] = [];
  if (el instanceof HTMLMediaElement && el.error) {
    const { code, message } = el.error;
    parts.push(message || MEDIA_ERROR_CODES[code] || `Media error ${code}`);
  }
  const probed = await probe(stripFragment(src));
  if (probed) parts.push(probed);
  return parts.join(". ") || "The file could not be loaded";
}

/** The pin offer for an element's failed src, if its hash couldn't be verified */
export function getPinOffer(
  el: HTMLImageElement | HTMLMediaElement,
): PinOffer | undefined {
  const failure = failureReasons.get(el);
  return failure?.src === el.getAttribute("src") ? failure.offer : undefined;
}

interface FetchedBlob {
  sha256: string;
  type?: string;
  /** The bytes, when the browser downloaded them itself */
  blob?: Blob;
}

/** Larger files are left to the cache to download instead of the browser */
const MAX_BROWSER_HASH_BYTES = 64 * 1024 * 1024;

/**
 * Download a URL and hash it, with no expected hash. Falls back to asking the
 * cache to mirror it (BUD-04 PUT /mirror) when the browser can't read it,
 * which also reports the hash.
 */
async function fetchAndHash(
  url: string,
  proxyBase: string,
): Promise<FetchedBlob> {
  let res: Response | undefined;
  try {
    res = await fetchMediaBytes(url);
  } catch {
    res = undefined;
  }
  if (res) {
    if (!res.ok) throw new Error(`${hostOf(url)} returned ${httpStatus(res)}`);
    const length = Number(res.headers.get("Content-Length"));
    if (!(length > MAX_BROWSER_HASH_BYTES)) {
      const data = await res.arrayBuffer();
      const type = res.headers.get("Content-Type") ?? "";
      return {
        sha256: await sha256Hex(data),
        type: type || undefined,
        blob: new Blob([data], { type }),
      };
    }
    void res.body?.cancel();
  }
  return mirrorWithoutHash(url, proxyBase, !res);
}

async function mirrorWithoutHash(
  url: string,
  proxyBase: string,
  blocked: boolean,
): Promise<FetchedBlob> {
  const host = hostOf(url);
  const why = blocked
    ? `${host} blocked the browser (network or CORS)`
    : `the file from ${host} is too large to check in the browser`;
  let res: Response;
  try {
    res = await fetch(new URL("/mirror", proxyBase), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      credentials: "omit",
    });
  } catch {
    throw new Error(`${why}, and the Blossom cache couldn't be reached`);
  }
  if (!res.ok) {
    throw new Error(
      `${why}, and the Blossom cache can't mirror it: ${httpStatus(res)}`,
    );
  }
  const descriptor = (await res.json().catch(() => undefined)) as
    { sha256?: unknown; type?: unknown } | undefined;
  if (typeof descriptor?.sha256 !== "string" || !HEX64.test(descriptor.sha256))
    throw new Error(`${why}, and the Blossom cache's mirror gave no hash`);
  return {
    sha256: descriptor.sha256.toLowerCase(),
    type: typeof descriptor.type === "string" ? descriptor.type : undefined,
  };
}

/**
 * Trust the bytes a URL serves: pin their hash, cache them, and serve them to
 * the next attempt to load the URL. Reuses the bytes that failed verification
 * when the browser still has them. Returns the URL to show them from.
 */
export async function acceptPinOffer(offer: PinOffer): Promise<string> {
  const key = normalizePinUrl(offer.url) ?? offer.url;
  setPinning(key, true);
  try {
    return await pinOffer(offer);
  } finally {
    setPinning(key, undefined);
  }
}

async function pinOffer(offer: PinOffer): Promise<string> {
  const kept = unverifiedBytes.get(offer.url);
  const fetched: FetchedBlob =
    kept && offer.actual
      ? {
          sha256: offer.actual,
          type: kept.type || undefined,
          blob: kept,
        }
      : await fetchAndHash(offer.url, offer.proxyBase);
  if (looksLikeErrorPage(fetched.type)) {
    throw new Error(`${hostOf(offer.url)} served a web page, not the file`);
  }

  const pin = await saveBlobPin(offer.url, fetched.sha256);
  if (!pin) throw new Error(`Couldn't pin ${offer.url}`);
  unverifiedBytes.delete(offer.url);

  // Shown from memory when the browser has the bytes; otherwise the cache
  // mirrored them, so it can serve them by hash
  const url = fetched.blob
    ? URL.createObjectURL(fetched.blob)
    : cacheUrl(offer.proxyBase, fetched.sha256);
  if (fetched.blob) {
    void uploadToCache(offer.proxyBase, fetched.sha256, fetched.blob);
  }
  recovered.set(offer.url, Promise.resolve(url));
  return url;
}

/** Load an element's src again, e.g. after its URL was pinned */
export function retryMedia(el: HTMLImageElement | HTMLMediaElement): void {
  givenUp.delete(el);
  failureReasons.delete(el);
  setStatus(el, "loading");
  // Components that re-create the element on retry already load it afresh
  if (!el.isConnected) return;
  const src = el.getAttribute("src");
  if (!src) return;
  if (el instanceof HTMLMediaElement) el.load();
  // Setting src, even to the same value, makes an <img> fetch it again
  else el.setAttribute("src", src);
}

/** Normalized URL → Blossom cache, for media without a hash to pin once it loads */
const pinCandidates = new Map<string, string>();
/** URLs already pinned, being pinned, or that failed this session */
const pinAttempted = new Set<string>();
const pinQueue: (() => Promise<void>)[] = [];
const PIN_CONCURRENCY = 2;
let pinsRunning = 0;

/**
 * Pin a URL without a hash the first time it loads, so later views are served
 * from the cache and changes to it are noticed
 */
export function registerPinCandidate(url: string, proxyBase: string): void {
  const key = normalizePinUrl(url);
  if (key) pinCandidates.set(key, proxyBase);
}

function runPinQueue(): void {
  while (pinsRunning < PIN_CONCURRENCY && pinQueue.length) {
    const job = pinQueue.shift()!;
    pinsRunning++;
    job().finally(() => {
      pinsRunning--;
      runPinQueue();
    });
  }
}

async function autoPin(url: string, proxyBase: string): Promise<void> {
  try {
    const fetched = await fetchAndHash(url, proxyBase);
    if (looksLikeErrorPage(fetched.type)) return;
    if (fetched.blob) {
      await uploadToCache(proxyBase, fetched.sha256, fetched.blob);
    }
    // The user may have accepted other bytes for it meanwhile
    if (await loadBlobPin(url)) return;
    await saveBlobPin(url, fetched.sha256);
  } catch (error) {
    console.debug(`Could not pin ${url}`, error);
  } finally {
    setPinning(url, undefined);
  }
}

/** An image loaded or a video started playing: pin it if it has no hash */
function onMediaLoaded(event: Event): void {
  const el = event.target;
  if (!(el instanceof HTMLImageElement || el instanceof HTMLMediaElement)) {
    return;
  }
  if (event.type !== "play") setStatus(el, "loaded");
  // A proxied load means the cache now has the blob
  const proxied = sources.get(stripFragment(el.getAttribute("src") ?? ""));
  if (proxied) getBlobInventory(proxied.proxyBase).record(proxied.sha256, true);
  // Videos are pinned when played, not when their metadata loads
  if (event.type === "loadedmetadata") return;
  const key = normalizePinUrl(el.currentSrc || el.getAttribute("src") || "");
  if (!key) return;
  // Rendered before its pin was looked up: show the pinned bytes instead.
  // Only for pins a lookup found, never one just saved for what is showing.
  const urlHash = hashPinUrl(key);
  if (!proxied && urlHash && pinsFound.has(urlHash) && showPinned(el)) return;
  if (pinAttempted.has(key)) return;
  const proxyBase = pinCandidates.get(key);
  if (!proxyBase || getBlobPin(key)) return;
  pinAttempted.add(key);
  setPinning(key, true);
  pinQueue.push(() => autoPin(key, proxyBase));
  runPinQueue();
}

/** Rewrites a media URL to the cache; BlossomService provides it */
let cacheUrlFor: (url: string) => string | null = () => null;

/** Set how media URLs are rewritten to the cache (BlossomService does) */
export function setCacheUrlResolver(resolve: (url: string) => string | null) {
  cacheUrlFor = resolve;
}

/**
 * Point a media element rendered from its original URL (because its pin
 * wasn't known yet) at the cache by the pinned hash, where the bytes are
 * verified. Returns whether it changed.
 */
function showPinned(el: HTMLImageElement | HTMLMediaElement): boolean {
  if (recoveredFrom.has(el)) return false;
  const src = el.getAttribute("src");
  if (!src || sources.has(stripFragment(src))) return false;
  const cached = cacheUrlFor(src);
  if (!cached || cached === src) return false;
  el.src = cached;
  return true;
}

/** URL hashes whose pin a lookup found (rather than this tab saving it) */
const pinsFound = new Set<string>();
/** Pins found by lookups since the last sweep */
const foundPins = new Set<string>();

/** Switch media already on the page whose pin a lookup just found */
function sweepFoundPins(): void {
  const found = new Set(foundPins);
  foundPins.clear();
  for (const el of document.querySelectorAll<
    HTMLImageElement | HTMLMediaElement
  >("img[src], video[src], audio[src]")) {
    const urlHash = hashPinUrl(el.getAttribute("src") ?? "");
    if (urlHash && found.has(urlHash)) showPinned(el);
  }
}

let installed = false;

/** Listen for failed proxied media loads anywhere in the document */
export function installBlobRecovery(): void {
  if (installed) return;
  installed = true;
  // Lookups answer in batches: sweep the page once per batch
  onBlobPinFound((pin) => {
    pinsFound.add(pin.urlHash);
    if (!foundPins.size) queueMicrotask(sweepFoundPins);
    foundPins.add(pin.urlHash);
  });
  // error, load and play don't bubble, so catch them on the way down
  document.addEventListener("error", onMediaError, true);
  document.addEventListener("load", onMediaLoaded, true);
  document.addEventListener("loadedmetadata", onMediaLoaded, true);
  document.addEventListener(
    "loadstart",
    (event) => {
      if (event.target instanceof HTMLMediaElement)
        setStatus(event.target, "loading");
    },
    true,
  );
  document.addEventListener("play", onMediaLoaded, true);
}
