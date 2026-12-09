import { createHash } from "node:crypto";
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BLOB_PIN_COLUMNS,
  blobPinsToCsv,
  clearBlobPins,
  getBlobPin,
  hashPinUrl,
  listBlobPins,
  normalizePinUrl,
  parseBlobPinsCsv,
  saveBlobPin,
  saveBlobPins,
} from "../src/services/BlobPins";
import { flushStorage } from "../src/services/storage/StorageManager";

const HASH = "f4153a3d388eda4688c9b05cf2e5d11ecbd8d0909ddc706470c62741764aabcd";
const OTHER =
  "273b4069e7a36d13b80ca1e8a98276b24d91232958ce037acb4a5ed749433e85";
const URL = "https://Example.com/cat.jpg";
const URL_HASH = createHash("sha256")
  .update("https://example.com/cat.jpg")
  .digest("hex");

describe("blob pins", () => {
  beforeEach(() => clearBlobPins());

  it("normalizes URLs before hashing them", () => {
    expect(normalizePinUrl("HTTPS://Example.COM:443/a.png?w=1#frag")).toBe(
      "https://example.com/a.png?w=1",
    );
    expect(normalizePinUrl("blossom:abc")).toBeUndefined();
    expect(normalizePinUrl("not a url")).toBeUndefined();
    expect(hashPinUrl(URL)).toBe(URL_HASH);
    expect(hashPinUrl("https://example.com/cat.jpg#t=1")).toBe(URL_HASH);
  });

  it("stores the URL's hash, not the URL", async () => {
    await saveBlobPin(URL, HASH.toUpperCase());
    expect(await listBlobPins()).toEqual([{ urlHash: URL_HASH, sha256: HASH }]);
  });

  it("looks pins up by any spelling of the URL", async () => {
    await saveBlobPin(URL, HASH);
    expect(getBlobPin("https://example.com:443/cat.jpg#t=1")?.sha256).toBe(
      HASH,
    );
    expect(getBlobPin("https://example.com/cat.jpg?v=2")).toBeUndefined();
  });

  it("replaces a URL's pin rather than keeping two", async () => {
    await saveBlobPin(URL, HASH);
    await saveBlobPin(URL, OTHER);
    expect(await listBlobPins()).toEqual([
      { urlHash: URL_HASH, sha256: OTHER },
    ]);
  });

  it("rejects pins without a valid hash or URL", async () => {
    expect(await saveBlobPin(URL, "nope")).toBeUndefined();
    expect(await saveBlobPin("ftp://x/y", HASH)).toBeUndefined();
    expect(await listBlobPins()).toHaveLength(0);
  });

  it("stores exactly the CSV columns", async () => {
    const saved = await saveBlobPin(URL, HASH);
    expect(Object.keys(saved!).sort()).toEqual([...BLOB_PIN_COLUMNS].sort());
  });
});

describe("blob pin CSV", () => {
  beforeEach(() => clearBlobPins());

  it("writes a header and one fixed-width row per pin", async () => {
    await saveBlobPin(URL, HASH);
    const csv = blobPinsToCsv(await listBlobPins());
    expect(csv).toBe(`urlHash,sha256\r\n${URL_HASH},${HASH}\r\n`);
    expect(csv.split("\r\n")[1]).toHaveLength(129);
  });

  it("round-trips through import", async () => {
    await saveBlobPin(URL, HASH);
    await saveBlobPin("https://example.com/dog.png", OTHER);
    const csv = blobPinsToCsv(await listBlobPins());
    await clearBlobPins();
    const { pins, skipped } = parseBlobPinsCsv(csv);
    await saveBlobPins(pins);
    expect(skipped).toEqual([]);
    vi.resetModules();
    const reloaded = await import("../src/services/BlobPins");
    // Nothing is loaded up front: a pin is unknown until looked up
    expect(reloaded.getBlobPin(URL)).toBeUndefined();
    expect(reloaded.isBlobPinKnown(URL)).toBe(false);
    expect((await reloaded.loadBlobPin(URL))?.sha256).toBe(HASH);
    expect(reloaded.isBlobPinKnown(URL)).toBe(true);
    await reloaded.loadBlobPin("https://example.com/dog.png");
    expect(reloaded.getBlobPin(URL)?.sha256).toBe(HASH);
    expect(reloaded.getBlobPin("https://example.com/dog.png")?.sha256).toBe(
      OTHER,
    );
  });

  it("rejects an aborted import and preserves the previous pins after reload", async () => {
    await saveBlobPin(URL, HASH);
    // Single pins are written in the background; make sure this one landed
    await flushStorage();
    const put = IDBObjectStore.prototype.put;
    const abort = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementationOnce(function (this: IDBObjectStore, value) {
        const req = put.call(this, value);
        req.onsuccess = () => this.transaction.abort();
        return req;
      });
    try {
      await expect(
        saveBlobPins([
          { urlHash: URL_HASH, sha256: OTHER },
          { urlHash: OTHER, sha256: HASH },
        ]),
      ).rejects.toThrow();
    } finally {
      abort.mockRestore();
    }
    const original = [{ urlHash: URL_HASH, sha256: HASH }];
    expect(await listBlobPins()).toEqual(original);
    vi.resetModules();
    const reloaded = await import("../src/services/BlobPins");
    expect(await reloaded.listBlobPins()).toEqual(original);
  });

  it("skips invalid rows, ignores blank lines and lets the last row win", () => {
    const csv = [
      "urlHash,sha256",
      `${URL_HASH.toUpperCase()},${HASH}`,
      "",
      "not,hashes",
      `${URL_HASH},${OTHER},extra`,
      `${URL_HASH},${OTHER}`,
    ].join("\n");
    expect(parseBlobPinsCsv(csv)).toEqual({
      pins: [{ urlHash: URL_HASH, sha256: OTHER }],
      skipped: [4, 5],
    });
  });

  it("accepts files without a header", () => {
    expect(parseBlobPinsCsv(`${URL_HASH},${HASH}`).pins).toHaveLength(1);
  });
});
