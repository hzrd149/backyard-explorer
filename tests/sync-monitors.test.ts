import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  unixNow,
} from "applesauce-core/helpers";
import { EMPTY, NEVER, throwError } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { eventStore, localLiveness, pool } from "../src/services/Nostr";
import { defaultSyncConfig, parseSyncConfig } from "../src/services/SyncConfig";
import { syncAuthor } from "../src/services/SyncEngine";
import {
  configureSyncMonitors,
  isOfflineSyncRelay,
} from "../src/services/SyncMonitors";

describe("sync monitor selection", () => {
  it("leaves existing configs opted out and rejects more than two trusted keys", () => {
    const config = defaultSyncConfig();
    expect(
      parseSyncConfig({ ...config, monitorPubkeys: undefined }).monitorPubkeys,
    ).toEqual([]);
    expect(() =>
      parseSyncConfig({
        ...config,
        monitorPubkeys: ["1", "2", "3"].map((n) => n.repeat(64)),
      }),
    ).toThrow(/at most 2/);
  });

  it("backs off a failed source across authors without requiring monitors", async () => {
    const source = "wss://timeout.example/";
    const destination = "wss://inventory.example/";
    const config = {
      ...defaultSyncConfig(),
      destinations: [destination],
      extraRelays: [source],
    };
    const authors = [generateSecretKey(), generateSecretKey()].map((key) => {
      eventStore.add(
        finalizeEvent(
          {
            kind: 10002,
            created_at: unixNow(),
            tags: [["r", source]],
            content: "",
          },
          key,
        ),
      );
      return { pubkey: getPublicKey(key) };
    });
    for (const url of [source, destination]) {
      const relay = pool.relay(url);
      vi.spyOn(relay, "getSupported").mockResolvedValue([]);
      vi.spyOn(relay, "getLimitations").mockResolvedValue(null);
      vi.spyOn(relay, "request").mockReturnValue(EMPTY);
    }
    const request = vi.mocked(pool.relay(source).request);
    request.mockReturnValueOnce(throwError(() => new Error("timeout")));
    try {
      expect((await syncAuthor(config, authors[0], 42, 42)).status).toBe(
        "failed",
      );
      expect((await syncAuthor(config, authors[1], 42, 42)).status).toBe(
        "skipped",
      );
      expect(request).toHaveBeenCalledTimes(1);
      localLiveness.recordSuccess(source);
      expect((await syncAuthor(config, authors[1], 42, 42)).status).toBe(
        "success",
      );
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      localLiveness.recordSuccess(source);
      vi.restoreAllMocks();
    }
  });

  it("routes around offline sources before the cap and retries them after recovery", async () => {
    const monitor = generateSecretKey();
    const second = generateSecretKey();
    const authorKey = generateSecretKey();
    const author = { pubkey: getPublicKey(authorKey) };
    const now = unixNow();
    const dead = "wss://dead.example.com/";
    const unknown = "wss://unknown.example.com/";
    const local = "wss://local.example/";
    const report = (url: string, created_at: number, signer = monitor) =>
      eventStore.add(
        finalizeEvent(
          {
            kind: 30166,
            created_at,
            tags: [
              ["d", url],
              ["rtt-read", "10"],
            ],
            content: "",
          },
          signer,
        ),
      );
    const config = {
      ...defaultSyncConfig(),
      destinations: [local],
      extraRelays: [dead],
    };
    config.sync.maxRelaysPerUser = 1;
    vi.spyOn(pool, "subscription").mockReturnValue(NEVER);
    const recordRequests = (url: string) => {
      const relay = pool.relay(url);
      vi.spyOn(relay, "getSupported").mockResolvedValue([]);
      vi.spyOn(relay, "getLimitations").mockResolvedValue(null);
      return vi.spyOn(relay, "request").mockReturnValue(EMPTY);
    };
    const deadRequests = recordRequests(dead);
    const unknownRequests = recordRequests(unknown);
    const localRequests = recordRequests(local);
    try {
      configureSyncMonitors([getPublicKey(monitor), getPublicKey(second)]);
      report(dead, now - 3 * 86400);
      report(local, now - 3 * 86400);
      report("wss://live.example/", now);
      report("wss://live.example/", now, second);
      report(local, now - 3 * 86400, second);
      await vi.waitFor(() => expect(isOfflineSyncRelay(local)).toBe(true));
      expect(isOfflineSyncRelay(dead)).toBe(false);
      report(dead, now - 3 * 86400, second);
      await vi.waitFor(() => expect(isOfflineSyncRelay(dead)).toBe(true));
      const setOutboxes = (key: Uint8Array, urls: string[]) =>
        eventStore.add(
          finalizeEvent(
            {
              kind: 10002,
              created_at: now,
              tags: urls.map((url) => ["r", url]),
              content: "",
            },
            key,
          ),
        );
      const offlineAuthor = generateSecretKey();
      setOutboxes(offlineAuthor, [dead]);
      expect(
        await syncAuthor(
          config,
          { pubkey: getPublicKey(offlineAuthor) },
          42,
          42,
        ),
      ).toMatchObject({
        status: "skipped",
        cursor: 42,
        errors: ["All source relays reported offline"],
      });
      expect(localRequests).not.toHaveBeenCalled();
      setOutboxes(authorKey, [dead, unknown]);
      expect((await syncAuthor(config, author, 42, 42)).status).toBe("success");
      expect(unknownRequests).toHaveBeenCalled();
      expect(localRequests).toHaveBeenCalled();
      expect(deadRequests).not.toHaveBeenCalled();
      report(dead, now);
      await vi.waitFor(() => expect(isOfflineSyncRelay(dead)).toBe(false));
      await syncAuthor(config, author, 42, 42);
      expect(deadRequests).toHaveBeenCalled();
    } finally {
      configureSyncMonitors([]);
      vi.restoreAllMocks();
    }
  });
});
