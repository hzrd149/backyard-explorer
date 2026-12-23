/* @refresh reload */
import { render } from "solid-js/web";
import "./index.css";
import {
  bootStatus,
  installDiagnostics,
  registerStatus,
} from "./services/Diagnostics";
import {
  activeBackendKind,
  initStorage,
  storageStatus,
  pendingWrites,
} from "./services/storage/StorageManager";
import StorageGate, { StorageConnecting } from "./componnts/StorageGate";

const root = document.getElementById("root")!;

// Keep the window.nostr connect widget at the bottom, clear of the Sync and
// Settings buttons in the top corner
(window as Window & { wnjParams?: Record<string, unknown> }).wnjParams = {
  position: "bottom",
};

// The window.nostr signer may be needed to sign in to a remote storage server
installDiagnostics();
registerStatus(() => [
  {
    process: "storage",
    stage: storageStatus().state,
    backend: activeBackendKind(),
    pendingWrites: pendingWrites(),
  },
]);

async function start(): Promise<void> {
  bootStatus("Loading browser signer");
  await import("window.nostr.js");
  bootStatus(`Opening ${activeBackendKind()} storage and loading startup keys`);
  // The first start with a remote server waits for it, and it may never answer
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
    bootStatus("Storage failed to load; showing recovery options", "error");
    const dispose = render(() => <StorageGate error={error} />, root);
    window.addEventListener("pagehide", dispose, { once: true });
    return;
  }

  // ConfigService sets window.nostrdbConfig when it loads, so it must come
  // before the window.nostrdb polyfill
  bootStatus("Loading configuration");
  const { detectLocalBlossomProxy, localRelays$ } =
    await import("./services/ConfigService");
  // Pins aren't loaded up front: each media URL's pin is looked up when the
  // URL is first rendered (see BlobPins)
  bootStatus("Initializing NostrDB, Blossom detection, and app modules");
  const [, proxy, { installBlobRecovery }, { default: App }] =
    await Promise.all([
      import("window.nostrdb.js"),
      detectLocalBlossomProxy(),
      import("./services/BlobRecovery"),
      import("./App.tsx"),
    ]);

  localRelays$.subscribe((localRelays) =>
    window.nostrdb.configure?.({ localRelays }),
  );

  // Fetch, verify and cache media the local Blossom proxy couldn't find
  installBlobRecovery();

  connecting?.();
  render(() => <App />, root);
  bootStatus(
    `Ready · storage=${activeBackendKind()} · Blossom cache=${proxy ? "available" : "unavailable"}`,
  );
}

try {
  await start();
} catch (error) {
  bootStatus("Startup failed", "error");
  throw error;
}
