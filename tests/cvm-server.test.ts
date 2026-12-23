import { npubEncode, nprofileEncode } from "applesauce-core/helpers";
import { describe, expect, it } from "vitest";
import { parseCvmServer } from "../src/services/CvmServer";

const PUBKEY =
  "750682303c9f0ddad75941b49edc9d46e3ed306b9ee3335338a21a3e404c5fa3";

describe("parseCvmServer", () => {
  it("reads bare keys without relays", () => {
    const bare = { pubkey: PUBKEY, relays: [] };
    expect(parseCvmServer(` ${PUBKEY.toUpperCase()} `)).toEqual(bare);
    expect(parseCvmServer(npubEncode(PUBKEY))).toEqual(bare);
  });

  it("reads an nprofile's usable relays", () => {
    const address = nprofileEncode({
      pubkey: PUBKEY,
      relays: [
        "wss://one.example",
        "wss://one.example/",
        "junk",
        "https://web.example",
        "ws://localhost:4869",
      ],
    });
    const expected = {
      pubkey: PUBKEY,
      relays: ["wss://one.example/", "ws://localhost:4869/"],
    };
    expect(parseCvmServer(address)).toEqual(expected);
    expect(parseCvmServer(`nostr:${address}`)).toEqual(expected);
  });

  it("refuses anything else", () => {
    for (const input of ["", "abc", "npub1", "nprofile1abc", "nsec1abc"])
      expect(parseCvmServer(input)).toBeUndefined();
  });
});
