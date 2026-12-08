import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  unixNow,
} from "applesauce-core/helpers";
import { EMPTY, NEVER } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { eventStore, pool } from "../src/services/Nostr";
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

  it("routes around offline sources before the cap and retries them after recovery", async () => {
    const monitor = generateSecretKey();
    const authorKey = generateSecretKey();
    const author = { pubkey: getPublicKey(authorKey) };
    const now = unixNow();
    const dead = "wss://dead.example.com/";
    const unknown = "wss://unknown.example.com/";
    const local = "wss://local.example/";
    const report = (url: string, created_at: number) =>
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
          monitor,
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
      configureSyncMonitors([getPublicKey(monitor)]);
      report(dead, now - 3 * 86400);
      report(local, now - 3 * 86400);
      report("wss://live.example/", now);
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
