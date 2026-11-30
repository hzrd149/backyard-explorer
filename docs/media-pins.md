# Media pins

Media pins let media that can't be verified by hash be served from the local
Blossom cache. Pinning works like trusting an SSH host key on first use. The
first time such media is trusted, the sha256 of its bytes is pinned to its URL.
From then on the URL is served from the cache by that hash, and bytes fetched
from the URL must match the pin.

Implementation: `src/services/BlobPins.ts` (store), `src/services/BlobRecovery.ts`
(verification and pinning), `src/services/BlossomService.ts` (URL rewriting).

## Which media is pinned

Pinning applies only when a Blossom proxy is configured or detected.

| Media                                                                         | Without a pin                                                   | With a pin                                                              |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------- |
| URL with a sha256 in its path (BUD-01), or a declared imeta / NIP-94 `x` hash | Served from the cache by that hash; fetched bytes must match it | Served by the pinned hash; bytes may match the pin or the declared hash |
| URL with no hash at all                                                       | Loaded directly from its host                                   | Served by the pinned hash; bytes must match the pin                     |

A pin is created in one of these ways:

1. **Media without a hash** is pinned (`auto`) the first time it loads: an image
   on `load`, a video on `play`. Setting: _Pin media without hashes_, on by default.
2. **Media that doesn't match its hash**, but whose server answered with a
   non-4xx/5xx status, is pinned (`auto`) without asking, and the claimed hash
   is recorded in `declared`. Setting: _Trust media that loads successfully_,
   on by default.
3. **With setting 2 off**, a mismatch shows the error placeholder with a
   _Trust and pin this file_ button, which pins the file as `accepted`.

The following rules always apply, whatever the settings:

- A response with `Content-Type: text/html` is never pinned, since that's an
  error page served in place of the file.
- **A pinned URL that later serves different bytes is never re-pinned
  automatically.** The placeholder reports that the file changed since it was
  pinned and offers _Trust the new file_, which replaces the pin.

## How the hash is obtained

The browser fetches the URL and hashes the bytes, then uploads them to the
cache (`PUT /<sha256>`). If the browser can't read the URL (CORS), or the file
is over 64 MiB, the cache is asked to mirror it with BUD-04 `PUT /mirror`, and
the hash is read from the returned blob descriptor. Flower Cache doesn't
implement `/mirror` yet, so pins currently need hosts that allow CORS.

## Verification badge

The badge on cached media is shown only after the media has loaded:

- **Green check:** the bytes matched the hash the event or URL declared.
- **Blue pin:** the bytes matched a hash trusted through a pin.
- **No badge:** the media is loading, failed, or wasn't served by the cache.

## Storage

Pins are stored in IndexedDB database `backyard-explorer`, object store
`blob-pins`, with key path `url`, so a lookup is a single `get`. All pins are
loaded into memory at startup so URL rewriting stays synchronous; writes go to
memory first and IndexedDB second.

URLs are normalized before use as keys: parsed and re-serialized (lowercase
scheme and host, default port dropped), with the fragment removed and the query
kept. Only `http:` and `https:` URLs can be pinned.

## CSV format

Status: export and import aren't implemented yet. This section defines the
format they will use. Each pin record maps one-to-one onto a CSV row.

- UTF-8, RFC 4180: comma separated, CRLF line endings, fields containing a comma,
  quote or line break are wrapped in double quotes, and quotes are doubled.
- The first row is this header, in this order (`BLOB_PIN_COLUMNS`):

```csv
url,sha256,trust,declared,type,size,created,verified
```

| Column     | Required | Value                                                                               |
| ---------- | -------- | ----------------------------------------------------------------------------------- |
| `url`      | yes      | Normalized `http(s)` URL, the unique key                                            |
| `sha256`   | yes      | 64 lowercase hex characters: hash of the trusted bytes                              |
| `trust`    | yes      | `auto` (pinned without asking) or `accepted` (trusted by the user)                  |
| `declared` | no       | 64 lowercase hex: the hash the event or URL claimed, when the bytes didn't match it |
| `type`     | no       | MIME type the server reported                                                       |
| `size`     | no       | Size in bytes, a non-negative integer                                               |
| `created`  | yes      | Unix seconds when the pin was created                                               |
| `verified` | yes      | Unix seconds when the bytes were last seen matching the pin                         |

An empty field means the value is absent. Example:

```csv
url,sha256,trust,declared,type,size,created,verified
https://example.com/cat.jpg,57cda64cead0869cd5f90dfebb024f4bd9a922aaea91d513de6fa3e949d88921,auto,,image/jpeg,48213,1796074174,1796074174
https://nostpic.com/media/x/abababababababababababababababababababababababababababababababab.webp,5c1940856c064a85f1f158cd8926524a4b4710f3afc189817da17a18fa084b25,accepted,abababababababababababababababababababababababababababababababab,image/webp,9120,1796074200,1796074200
```

Import rules:

- URLs are normalized on import.
- A row with an invalid `url` or `sha256` is skipped and reported.
- An imported row replaces an existing pin for the same URL. Within one file,
  the last row for a URL wins.
- Importing pins doesn't download the files. They are fetched and verified
  against the pin the first time they're shown.
