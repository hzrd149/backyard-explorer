# Media pins

Media pins let media that can't be verified by hash be served from the local
Blossom cache. Pinning works like trusting an SSH host key on first use. The
first time such media is trusted, the sha256 of its bytes is pinned to its URL.
From then on the URL is served from the cache by that hash, and bytes fetched
from the URL must match the pin.

A pin means one thing only: this URL was downloaded, hashed, and trusted at
this hash. There's no trust level, timestamp or other state. A URL is trusted
if and only if it has a pin, whether that pin lives in the database or in an
exported CSV. Pins store the sha256 of the URL rather than the URL itself, so
every record is the same size and a pin list doesn't reveal where media came
from.

Implementation: `src/services/BlobPins.ts` (store), `src/services/BlobRecovery.ts`
(verification and pinning), `src/services/BlossomService.ts` (URL rewriting).

## Which media is pinned

Pinning applies only when a Blossom proxy is configured or detected.

| Media                                                                         | Without a pin                                                   | With a pin                                                              |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------- |
| URL with a sha256 in its path (BUD-01), or a declared imeta / NIP-94 `x` hash | Served from the cache by that hash; fetched bytes must match it | Served by the pinned hash; bytes may match the pin or the declared hash |
| URL with no hash at all                                                       | Loaded directly from its host                                   | Served by the pinned hash; bytes must match the pin                     |

A pin is created in one of these ways:

1. **Media without a hash** is pinned the first time it loads: an image
   on `load`, a video on `play`. Setting: _Pin media without hashes_, on by default.
2. **Media that doesn't match its hash**, but whose server answered with a
   non-4xx/5xx status, is pinned without asking. Setting: _Trust media that loads successfully_,
   on by default.
3. **With setting 2 off**, a mismatch shows the error placeholder with a
   _Trust and pin this file_ button, which pins it.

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

## Status badge

The badge in the top-right corner of media shows its pin and verification
status:

- **Spinner:** the media is being pinned, meaning it's queued or being
  downloaded and hashed, or the user just trusted it.
- **Green pin:** the media has loaded and its URL is pinned, so it's trusted
  at the hash it had when it was pinned.
- **Green check:** the media has loaded from the cache and matched the hash the
  event or URL declared.
- **No badge:** the media is loading, failed, or isn't verified or pinned
  (e.g. media without a hash while pinning is off, or no Blossom proxy).

The spinner starts as soon as pinning starts. For media whose bytes don't
match their declared hash, that's only once the download finishes and the
mismatch is known.

## URL hash

A pin is keyed by the URL hash: the lowercase hex sha256 of the UTF-8 bytes of
the normalized URL. To normalize, parse the URL and re-serialize it (WHATWG URL:
lowercase scheme and host, default port dropped), remove the fragment, and keep
the query. Only `http:` and `https:` URLs can be pinned. For example,
`HTTPS://Example.com:443/cat.jpg#t=1` normalizes to
`https://example.com/cat.jpg`, whose URL hash is `777460dbe029a0d171d01bdff9684f5c270ae311343cc87465e9de0dfdc900f8`.

The hash hides the URL from anyone who doesn't already know it, but it doesn't
hide it from someone who does: anyone holding a URL can hash it and check
whether a pin list contains it.

## Storage

Pins are stored in IndexedDB database `backyard-explorer`, object store
`blob-pins`, with key path `urlHash`, so a lookup is a single `get`. Each
record is `{ urlHash, sha256 }`, the same two fields as a CSV row. All pins
are loaded into memory at startup so URL rewriting stays synchronous; writes go
to memory first and IndexedDB second.

Version 1 of the database stored `{ url, sha256, trust, created, … }` keyed by
URL. Upgrading to version 2 re-keys each record by URL hash and drops the other
fields.

## CSV format

Status: export and import aren't implemented yet. This section defines the
format they will use. Each pin maps one-to-one onto a CSV row, so every row is
exactly 129 characters: two 64-character hashes and a comma.

- UTF-8, RFC 4180, comma separated, CRLF line endings. No field ever needs
  quoting.
- The first row is this header (`BLOB_PIN_COLUMNS`):

```csv
urlHash,sha256
```

| Column    | Value                                                       |
| --------- | ----------------------------------------------------------- |
| `urlHash` | 64 lowercase hex characters: the URL hash, the unique key   |
| `sha256`  | 64 lowercase hex characters: the hash the URL is trusted at |

Both columns are required. Example (the pins for
`https://example.com/cat.jpg` and a nostpic.com URL):

```csv
urlHash,sha256
777460dbe029a0d171d01bdff9684f5c270ae311343cc87465e9de0dfdc900f8,57cda64cead0869cd5f90dfebb024f4bd9a922aaea91d513de6fa3e949d88921
3e545cdb1c5a23596cd91c5349dbe9c336a1ee4d4531e0828cc30ed25138c8e7,5c1940856c064a85f1f158cd8926524a4b4710f3afc189817da17a18fa084b25
```

Import rules:

- Hashes are lowercased on import.
- A row where either column isn't 64 hex characters is skipped and reported.
- An imported row replaces an existing pin with the same URL hash. Within one
  file, the last row for a URL hash wins.
- Importing pins doesn't download the files. They are fetched and checked
  against the pin the first time they're shown.
