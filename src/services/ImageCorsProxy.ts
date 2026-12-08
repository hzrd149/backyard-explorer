import { createSignal } from "solid-js";
import { getConfig } from "./ConfigService";

const PREFIX = "image-cors-proxy:";
const WEEK = 7 * 24 * 60 * 60 * 1000;
const firstImage = new Map<string, string>();
const [revision, setRevision] = createSignal(0);

/** The placeholder must be in the path or query of a fixed HTTP(S) endpoint. */
export function validProxyTemplate(template: string): boolean {
  if (template.split("{url}").length !== 2) return false;
  try {
    const endpoint = new URL(template.replace("{url}", "image-placeholder"));
    return (
      /^https?:$/.test(endpoint.protocol) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.hash &&
      new URL(template.replace("{url}", "other-placeholder")).origin ===
        endpoint.origin
    );
  } catch {
    return false;
  }
}

export function learnedImageOrigins(): string[] {
  revision();
  try {
    return Object.keys(localStorage)
      .filter((key) => key.startsWith(PREFIX))
      .map((key) => key.slice(PREFIX.length))
      .sort();
  } catch {
    return [];
  }
}

export function forgetImageOrigin(origin: string): void {
  firstImage.delete(origin);
  localStorage.removeItem(PREFIX + origin);
  setRevision((n) => n + 1);
}

function learnedAt(origin: string): number {
  try {
    return Number(localStorage.getItem(PREFIX + origin)) || 0;
  } catch {
    return 0;
  }
}

type MediaFetch = (url: string, init: RequestInit) => Promise<Response>;

function usableProxyResponse(response: Response): boolean {
  return (
    response.ok &&
    response.body !== null &&
    !/html/i.test(response.headers.get("content-type") ?? "")
  );
}

/** Read image bytes; the proxy URL never becomes the identity used for pins. */
export async function fetchImageBytes(
  source: string,
  signal?: AbortSignal | null,
  request: MediaFetch = fetch,
): Promise<Response> {
  const init: RequestInit = { credentials: "omit", signal };
  const template = getConfig().corsProxyTemplate;
  if (!template || !validProxyTemplate(template) || !URL.canParse(source))
    return request(source, init);
  const url = new URL(source);
  if (
    !/^https?:$/.test(url.protocol) ||
    url.username ||
    url.password ||
    url.origin === globalThis.location?.origin ||
    url.origin === new URL(template).origin
  )
    return request(source, init);

  url.hash = "";
  const proxy = template.replace("{url}", encodeURIComponent(url.href));
  const learned = learnedAt(url.origin);
  if (learned > Date.now() - WEEK) {
    try {
      const response = await request(proxy, init);
      if (usableProxyResponse(response)) return response;
      await response.body?.cancel();
    } catch (error) {
      if (!(error instanceof TypeError) || signal?.aborted) throw error;
    }
    const response = await request(source, init);
    if (response.ok) forgetImageOrigin(url.origin);
    return response;
  }

  let direct: Response;
  try {
    direct = await request(source, init);
  } catch (error) {
    if (!(error instanceof TypeError) || signal?.aborted) throw error;
    const response = await request(proxy, init);
    if (!usableProxyResponse(response)) {
      await response.body?.cancel();
      throw error; // Keep the existing Blossom recovery path available.
    }
    const first = firstImage.get(url.origin);
    if (learned || (first && first !== url.href)) {
      try {
        localStorage.setItem(PREFIX + url.origin, String(Date.now()));
        setRevision((n) => n + 1);
      } catch {
        // Storage being unavailable must not prevent reading the image.
      }
      firstImage.delete(url.origin);
    } else {
      if (firstImage.size >= 256)
        firstImage.delete(firstImage.keys().next().value!);
      firstImage.set(url.origin, url.href);
    }
    return response;
  }
  if (direct.ok) {
    firstImage.delete(url.origin);
    if (learned) forgetImageOrigin(url.origin);
  }
  return direct;
}
