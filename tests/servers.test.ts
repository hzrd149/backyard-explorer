import { describe, expect, it } from "vitest";
import { normalizeServerURL } from "../src/services/ServerInfo";

describe("normalizeServerURL", () => {
  it("adds a secure scheme to bare hosts", () => {
    expect(normalizeServerURL("relay.damus.io", "relay")).toBe(
      "wss://relay.damus.io/",
    );
    expect(normalizeServerURL(" blossom.example.com ", "http")).toBe(
      "https://blossom.example.com/",
    );
  });

  it("uses plain schemes for local hosts", () => {
    expect(normalizeServerURL("localhost:4869", "relay")).toBe(
      "ws://localhost:4869/",
    );
    expect(normalizeServerURL("127.0.0.1:24242", "http")).toBe(
      "http://127.0.0.1:24242/",
    );
    expect(normalizeServerURL("umbrel.local", "relay")).toBe(
      "ws://umbrel.local/",
    );
  });

  it("keeps an explicit scheme and path", () => {
    expect(normalizeServerURL("wss://cache2.primal.net/v1", "relay")).toBe(
      "wss://cache2.primal.net/v1",
    );
    expect(normalizeServerURL("ws://localhost:4869", "relay")).toBe(
      "ws://localhost:4869/",
    );
  });

  it("rejects URLs of the wrong kind", () => {
    expect(() => normalizeServerURL("https://relay.damus.io", "relay")).toThrow(
      /wss:\/\//,
    );
    expect(() => normalizeServerURL("wss://blossom.example", "http")).toThrow(
      /https:\/\//,
    );
  });

  it("rejects text that isn't a URL", () => {
    expect(() => normalizeServerURL("", "relay")).toThrow();
    expect(() => normalizeServerURL("not a url !!", "relay")).toThrow(
      /valid URL/,
    );
    expect(() => normalizeServerURL("wss://bad_host!", "relay")).toThrow(
      /valid URL/,
    );
  });
});
