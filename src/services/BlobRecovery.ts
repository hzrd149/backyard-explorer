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
  let res: Response;
  try {
    res = await fetch(entry.source, { credentials: "omit" });
  } catch {
    return mirrorThroughCache(entry);
  }
  if (!res.ok) {
    throw new Error(`${entry.source} returned ${res.status}`);
  }

  const data = await res.arrayBuffer();
  const actual = await sha256Hex(data);
  if (!entry.acceptedHashes.includes(actual)) {
    throw new Error(
      `${entry.source} does not match its hash (expected ${entry.acceptedHashes.join(" or ")}, got ${actual})`,
    );
  }

  const blob = new Blob([data], {
    type: res.headers.get("Content-Type") ?? "",
  });
  void uploadToCache(entry, actual, blob);
  return URL.createObjectURL(blob);
}

async function mirrorThroughCache(entry: ProxiedSource): Promise<string> {
  const res = await fetch(
    cacheUrl(entry, entry.sha256, new URLSearchParams({ url: entry.source })),
    { method: "PUT", credentials: "omit" },
  );
  if (!res.ok) {
    throw new Error(
      `Blossom cache could not mirror ${entry.source}: ${res.status}`,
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
      givenUp.set(el, src);
      el.dispatchEvent(new Event("error"));
    },
  );
}

let installed = false;

/** Listen for failed proxied media loads anywhere in the document */
export function installBlobRecovery(): void {
  if (installed) return;
  installed = true;
  // error doesn't bubble, so catch it on the way down
  document.addEventListener("error", onMediaError, true);
}
