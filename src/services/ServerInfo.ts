/**
 * Names and icons for the relays and HTTP servers shown in settings, and
 * normalizing the URLs typed for them.
 */
import { normalizeURL } from "applesauce-core/helpers";
import { Relay } from "applesauce-relay";
import { map, of, type Observable } from "rxjs";

/** A websocket relay, or an HTTP server such as a Blossom server */
export type ServerKind = "relay" | "http";

/** A DNS name or IPv4 address, or a bracketed IPv6 address */
const VALID_HOST = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+$|^\[[0-9a-f:.]+\]$/i;
const LOCAL_HOST = /^(localhost|127\.|\[::1\]|[^/]*\.local(?=[:/]|$))/i;

/**
 * The URL a user means by what they typed: `relay.example.com` becomes
 * `wss://relay.example.com/` (`ws://` for local hosts). Throws a readable error
 * when it isn't a URL of the right kind.
 */
export function normalizeServerURL(input: string, kind: ServerKind): string {
  let value = input.trim();
  if (!value) throw new Error("Enter a URL");

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const secure = !LOCAL_HOST.test(value);
    const scheme =
      kind === "relay" ? (secure ? "wss" : "ws") : secure ? "https" : "http";
    value = `${scheme}://${value}`;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`"${input.trim()}" isn't a valid URL`);
  }

  // Browsers percent-encode rather than reject some invalid hosts
  if (/\s/.test(value) || !VALID_HOST.test(url.hostname))
    throw new Error(`"${input.trim()}" isn't a valid URL`);

  const allowed = kind === "relay" ? ["ws:", "wss:"] : ["http:", "https:"];
  if (!allowed.includes(url.protocol))
    throw new Error(
      kind === "relay"
        ? "Relay URLs start with wss:// or ws://"
        : "Server URLs start with https:// or http://",
    );

  return kind === "relay" ? normalizeURL(url.toString()) : url.toString();
}

/** Relays are only created to read their NIP-11 documents; none connect */
const relays = new Map<string, Relay>();

function relay(url: string): Relay | undefined {
  try {
    let existing = relays.get(url);
    if (!existing) {
      existing = new Relay(url);
      relays.set(url, existing);
    }
    return existing;
  } catch {
    return undefined;
  }
}

/** The URL without its scheme or trailing slash */
export function shortURL(url: string): string {
  return url.replace(/^[a-z]+:\/\//i, "").replace(/\/$/, "");
}

/** The server's display name: a relay's NIP-11 name, or the host */
export function serverName$(url: string, kind: ServerKind): Observable<string> {
  if (kind === "relay") return relay(url)?.name$ ?? of(shortURL(url));
  try {
    return of(new URL(url).host);
  } catch {
    return of(url);
  }
}

/** The server's icon: a relay's NIP-11 icon, or the site's favicon */
export function serverIcon$(
  url: string,
  kind: ServerKind,
): Observable<string | undefined> {
  if (kind === "relay")
    return relay(url)?.icon$.pipe(map((icon) => icon || undefined)) ?? of();
  try {
    return of(new URL("/favicon.ico", url).toString());
  } catch {
    return of(undefined);
  }
}
