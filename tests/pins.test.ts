import { beforeEach, describe, expect, it } from "vitest";
import {
  BLOB_PIN_COLUMNS,
  clearBlobPins,
  getBlobPin,
  listBlobPins,
  normalizePinUrl,
  saveBlobPin,
  type BlobPin,
} from "../src/services/BlobPins";

const HASH = "f4153a3d388eda4688c9b05cf2e5d11ecbd8d0909ddc706470c62741764aabcd";

function pin(overrides: Partial<BlobPin> = {}): BlobPin {
  return {
    url: "https://Example.com/cat.jpg",
    sha256: HASH.toUpperCase(),
    trust: "auto",
    created: 1,
    verified: 1,
    ...overrides,
  };
}

// The node test environment has no IndexedDB, so pins stay in memory
describe("blob pins", () => {
  beforeEach(() => clearBlobPins());

  it("normalizes URLs to the key they are pinned under", () => {
    expect(normalizePinUrl("HTTPS://Example.COM:443/a.png?w=1#frag")).toBe(
      "https://example.com/a.png?w=1",
    );
    expect(normalizePinUrl("blossom:abc")).toBeUndefined();
    expect(normalizePinUrl("not a url")).toBeUndefined();
  });

  it("looks pins up by any spelling of the URL", async () => {
    await saveBlobPin(pin());
    const found = getBlobPin("https://example.com/cat.jpg#t=1");
    expect(found?.sha256).toBe(HASH);
    expect(found?.url).toBe("https://example.com/cat.jpg");
    expect(getBlobPin("https://example.com/cat.jpg?v=2")).toBeUndefined();
  });

  it("replaces a URL's pin rather than keeping two", async () => {
    await saveBlobPin(pin());
    await saveBlobPin(pin({ trust: "accepted", declared: HASH }));
    expect(listBlobPins()).toHaveLength(1);
    expect(getBlobPin("https://example.com/cat.jpg")?.trust).toBe("accepted");
  });

  it("rejects pins without a valid hash or URL", async () => {
    expect(await saveBlobPin(pin({ sha256: "nope" }))).toBeUndefined();
    expect(await saveBlobPin(pin({ url: "ftp://x/y" }))).toBeUndefined();
    expect(listBlobPins()).toHaveLength(0);
  });

  it("keeps records flat so each maps onto a CSV row", async () => {
    const saved = await saveBlobPin(pin({ declared: HASH, size: 10 }));
    for (const value of Object.values(saved!)) {
      expect(typeof value === "object" && value !== null).toBe(false);
    }
    for (const key of Object.keys(saved!)) {
      expect(BLOB_PIN_COLUMNS).toContain(key);
    }
  });
});
