import { finalizeEvent, generateSecretKey, getPublicKey } from "applesauce-core/helpers";
import { describe, expect, it } from "vitest";
import { defaultSyncConfig } from "../src/services/SyncConfig";
import { eventStore } from "../src/services/Nostr";
import {
  configureSyncNostr,
  loadSyncOutboxes,
} from "../src/services/SyncNostr";

describe("loadSyncOutboxes", () => {
  it("reads outboxes through the User cast and gives up on missing lists", async () => {
    // No lookup relays are set in tests, and lists that never arrive are waited for briefly
    const config = defaultSyncConfig();
    config.sync.timeoutMs = 50;
    configureSyncNostr({ ...config, destinations: [] });

    const key = generateSecretKey();
    const listed = getPublicKey(key);
    eventStore.add(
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
