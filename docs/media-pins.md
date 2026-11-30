# Media pins

A media pin records that a URL was downloaded, hashed, and trusted at that
hash. Pins let content that has no verifiable hash, or whose declared hash
doesn't match its bytes, be treated like content-addressed data. Once a URL is
pinned it can be fetched by hash from any content-addressed store (such as a
Blossom server), and bytes fetched from the URL itself can be checked.

The model is trust on first use, like SSH host keys. The first time a URL is
trusted, the hash of its bytes is pinned. From then on, the URL is expected to
serve exactly those bytes. Different bytes mean the content changed, whether
intentionally or not, and must not be trusted silently.

Nothing in this spec is specific to one application. Any client that fetches
media by URL can create, use, and exchange pins.

## Definitions

- **Content hash:** the lowercase hex SHA-256 of the exact bytes the URL
  served, as stored (no decoding or transcoding). This is the same hash
  Blossom uses to address a blob.
- **Normalized URL:** the URL in canonical form (see below).
- **URL hash:** the lowercase hex SHA-256 of the UTF-8 bytes of the normalized
  URL.
- **Pin:** a pair `(urlHash, sha256)`. A URL has at most one pin.
- **Declared hash:** a hash the content claims for itself, such as a sha256 in
  the URL path (BUD-01) or an `x` tag in NIP-92 `imeta` or NIP-94 metadata.

## URL normalization and hashing

1. Parse the URL with a WHATWG URL parser. Only `http:` and `https:` URLs can
   be pinned.
2. Remove the fragment (`#…`). Keep the query, since signed URLs and size
   variants serve different bytes.
3. Serialize it again. The parser lowercases the scheme and host, drops the
   default port, and normalizes percent-encoding and the path.
4. The URL hash is the SHA-256 of the UTF-8 bytes of that string, as 64
   lowercase hex characters.

Test vector: `HTTPS://Example.com:443/cat.jpg#t=1` normalizes to
`https://example.com/cat.jpg`, whose URL hash is
`777460dbe029a0d171d01bdff9684f5c270ae311343cc87465e9de0dfdc900f8`.

Pins store only the URL hash, so every pin has the same size and a pin list
doesn't reveal where content came from. The hash only hides URLs from someone
who doesn't already know them: anyone holding a URL can hash it and check
whether a pin list contains it.

## Trust rules

A pin carries no trust level, timestamp, or other state. A URL is trusted at a
hash if and only if it has a pin.

**Creating a pin.** A client may pin a URL after downloading it and hashing
the bytes, when either:

- the URL has no declared hash, or
- the bytes don't match the URL's declared hash (common with servers that
  transcode uploads but keep the original hash in the name).

A client decides whether a pin needs the user's consent or happens
automatically. In either case it must not pin:

- a response with a 4xx or 5xx status, or one that failed;
- an error page served with a success status, such as `text/html` returned
  for a media URL.

**Using a pin.** To load a URL:

1. Look up its URL hash. If it has a pin, request the pinned content hash
   from a content-addressed store. Otherwise use the declared hash, if any.
2. When fetching from the URL itself, accept the bytes only if their hash
   matches the pin or the declared hash.
3. Without a pin or a declared hash, the content can't be verified. Loading it
   directly is the same as trusting it unchecked; pinning it is the alternative.

**Changed content.** If a pinned URL later serves bytes that match neither its
pin nor its declared hash, the content has changed. A client must not replace
the pin without an explicit decision, and should keep treating the pinned
bytes as the trusted version until then. Trusting the new bytes replaces the
pin.

**Revoking trust.** Deleting a pin returns the URL to its unpinned state; the
next download is a first use again.

## Exchanging pins

A pin depends only on the normalized URL and the bytes, not on the
application, device, or store that created it. So pins can be exported from
one client and imported into another, shared between devices, or kept as a
backup. An imported pin is trusted exactly like one the client created: the
content is fetched by its hash, or from its URL and checked against it, the
first time it's needed. Importing never downloads anything by itself.

### CSV format

- UTF-8, RFC 4180, comma separated, CRLF line endings. No field ever needs
  quoting.
- The first row is the header `urlHash,sha256`.
- Each following row is one pin: two 64-character lowercase hex hashes, so
  every row is exactly 129 characters.

| Column    | Value                              |
| --------- | ---------------------------------- |
| `urlHash` | URL hash, the unique key           |
| `sha256`  | Content hash the URL is trusted at |

Example:

```csv
urlHash,sha256
777460dbe029a0d171d01bdff9684f5c270ae311343cc87465e9de0dfdc900f8,57cda64cead0869cd5f90dfebb024f4bd9a922aaea91d513de6fa3e949d88921
3e545cdb1c5a23596cd91c5349dbe9c336a1ee4d4531e0828cc30ed25138c8e7,5c1940856c064a85f1f158cd8926524a4b4710f3afc189817da17a18fa084b25
```

When importing:

- Accept the file with or without the header row, and ignore blank lines and
  LF-only line endings, so hand-edited files still import.
- Lowercase both hashes.
- Skip and report any row where either column isn't 64 hex characters.
- A row replaces any existing pin with the same URL hash. Within one file, the
  last row for a URL hash wins.

## Reference implementation

In this repository, `src/services/BlobPins.ts` implements the store,
normalization and URL hashing, `src/services/BlobRecovery.ts` creates and
checks pins, and `src/services/BlossomService.ts` rewrites pinned URLs to the
Blossom cache. Pins are kept in IndexedDB (database `backyard-explorer`, store
`blob-pins`, key path `urlHash`) as `{ urlHash, sha256 }` records, the same
shape as a CSV row. The settings dialog exports all pins as
`media-pins-<date>.csv` and imports a CSV into the existing pins.
