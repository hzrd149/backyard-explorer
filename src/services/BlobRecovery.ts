/**
 * Recovers media the local Blossom proxy could not find.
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
   * the hash in the URL, which differ on NIP-96 servers that transcode uploads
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
/** sha256 → object URL of verified bytes, or the in-flight recovery */
const recovered = new Map<string, Promise<string>>();
/** Elements whose current failure we already handled and let through */
const givenUp = new WeakMap<Element, string>();
/** Why recovery failed for an element's src, for the error placeholder */
const failureReasons = new WeakMap<Element, { src: string; reason: string }>();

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
  entry: ProxiedSource,
  sha256: string,
  query?: URLSearchParams,
): string {
  const url = new URL(`/${sha256}`, entry.proxyBase);
  if (query) url.search = query.toString();
  return url.toString();
}

/** Store verified bytes in the local cache. Failures only cost the next run a refetch. */
async function uploadToCache(
  entry: ProxiedSource,
  sha256: string,
  blob: Blob,
): Promise<void> {
  try {
    const res = await fetch(cacheUrl(entry, sha256), {
      method: "PUT",
      body: blob,
      headers: blob.type ? { "Content-Type": blob.type } : undefined,
      credentials: "omit",
    });
    if (!res.ok) {
      console.warn(
        `Blossom cache rejected ${sha256}: ${res.status} ${res.statusText}`,
      );
    }
  } catch (error) {
    console.warn(`Failed to upload ${sha256} to Blossom cache`, error);
  }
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
    res = await fetch(entry.source, { credentials: "omit" });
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
  if (!entry.acceptedHashes.includes(actual)) {
    throw new Error(
      `Not in the Blossom cache, and the file from ${host} doesn't match its hash ` +
        `(expected ${entry.acceptedHashes.map(short).join(" or ")}, got ${short(actual)})`,
    );
  }

  const blob = new Blob([data], {
    type: res.headers.get("Content-Type") ?? "",
  });
  void uploadToCache(entry, actual, blob);
  return URL.createObjectURL(blob);
}

async function mirrorThroughCache(entry: ProxiedSource): Promise<string> {
  const host = hostOf(entry.source);
  let res: Response;
  try {
    res = await fetch(
      cacheUrl(entry, entry.sha256, new URLSearchParams({ url: entry.source })),
      { method: "PUT", credentials: "omit" },
    );
  } catch {
    throw new Error(
      `Not in the Blossom cache, ${host} couldn't be reached (network or CORS), and the cache couldn't be asked to mirror it`,
    );
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Not in the Blossom cache, ${host} blocked the browser (network or CORS), ` +
        `and the cache couldn't mirror it: ${httpStatus(res)}${detail ? ` (${detail.trim().slice(0, 200)})` : ""}`,
    );
  }
  // A fresh URL, so the browser doesn't reuse the failed response
  const ext = entry.ext ? `.${entry.ext}` : "";
  return new URL(`/${entry.sha256}${ext}`, entry.proxyBase).toString();
}

function recoverOnce(entry: ProxiedSource): Promise<string> {
  let pending = recovered.get(entry.sha256);
  if (!pending) {
    pending = recover(entry);
    // Forget failures so a later render can try again
    pending.catch(() => recovered.delete(entry.sha256));
    recovered.set(entry.sha256, pending);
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
    return;
  }

  const entry = sources.get(stripFragment(src));
  if (!entry) return;

  // Hold the error back from the component until recovery has had a go
  event.stopImmediatePropagation();
  const fragment = src.slice(stripFragment(src).length);

  recoverOnce(entry).then(
    (url) => {
      // The component moved on to another source in the meantime
      if (el.getAttribute("src") !== src) return;
      el.setAttribute("src", url + fragment);
    },
    (error) => {
      console.warn(`Could not recover ${entry.source}`, error);
      if (el.getAttribute("src") !== src) return;
      failureReasons.set(el, {
        src,
        reason: error instanceof Error ? error.message : String(error),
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

let installed = false;

/** Listen for failed proxied media loads anywhere in the document */
export function installBlobRecovery(): void {
  if (installed) return;
  installed = true;
  // error doesn't bubble, so catch it on the way down
  document.addEventListener("error", onMediaError, true);
}
