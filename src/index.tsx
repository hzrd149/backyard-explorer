/* @refresh reload */
import { render } from "solid-js/web";
import "./index.css";
import {
  activeBackendKind,
  initStorage,
} from "./services/storage/StorageManager";
import StorageGate, { StorageConnecting } from "./componnts/StorageGate";

const root = document.getElementById("root")!;

// Keep the window.nostr connect widget at the bottom, clear of the Sync and
// Settings buttons in the top corner
(window as Window & { wnjParams?: Record<string, unknown> }).wnjParams = {
  position: "bottom",
};

// The window.nostr signer may be needed to sign in to a remote storage server
const signer = import("window.nostr.js");

async function start(): Promise<void> {
  await signer;
  // A remote server can take a while to answer, or never does
  const connecting =
    activeBackendKind() === "cvm"
      ? render(() => <StorageConnecting />, root)
      : undefined;
  try {
    // Load the user's data (from IndexedDB or the remote storage server)
    // before any module that reads it at import is loaded
    await initStorage();
  } catch (error) {
    connecting?.();
    console.error("Couldn't load storage", error);
    const dispose = render(() => <StorageGate error={error} />, root);
    window.addEventListener("pagehide", dispose, { once: true });
    return;
  }

  // ConfigService sets window.nostrdbConfig when it loads, so it must come
  // before the window.nostrdb polyfill
  const { detectLocalBlossomProxy, localRelays$ } =
    await import("./services/ConfigService");
  const [, , { loadBlobPins }, { installBlobRecovery }, { default: App }] =
    await Promise.all([
      import("window.nostrdb.js"),
      detectLocalBlossomProxy(),
      import("./services/BlobPins"),
      import("./services/BlobRecovery"),
      import("./App.tsx"),
    ]);

  // Resolve the media URLs pinned to hashes before results can render
  await loadBlobPins();

  localRelays$.subscribe((localRelays) =>
    window.nostrdb.configure?.({ localRelays }),
  );

  // Fetch, verify and cache media the local Blossom proxy couldn't find
  installBlobRecovery();

  connecting?.();
  render(() => <App />, root);
}

await start();
