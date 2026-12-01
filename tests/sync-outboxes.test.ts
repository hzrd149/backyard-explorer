import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { describe, expect, it } from "vitest";
import { defaultSyncConfig } from "../src/services/SyncConfig";
import {
  configureSyncNostr,
  loadSyncOutboxes,
  syncEventStore,
} from "../src/services/SyncNostr";

describe("loadSyncOutboxes", () => {
  it("reads outboxes through the User cast and gives up on missing lists", async () => {
    // No relays to ask, and a short wait for lists that never arrive
    const config = defaultSyncConfig();
    config.lookupRelays = [];
    config.sync.timeoutMs = 50;
    configureSyncNostr({ ...config, destinations: [] });

    const key = generateSecretKey();
    const listed = getPublicKey(key);
    syncEventStore.add(
      finalizeEvent(
        {
          kind: 10002,
          created_at: 1,
          content: "",
          tags: [
            ["r", "wss://relay.damus.io/"],
            ["r", "wss://nos.lol/", "read"],
          ],
        },
        key,
      ),
    );
    const unlisted = getPublicKey(generateSecretKey());

    const outboxes = await loadSyncOutboxes([listed, unlisted]);
    expect(outboxes.get(listed)).toEqual(["wss://relay.damus.io/"]);
    expect(outboxes.get(unlisted)).toEqual([]);
  });
});
