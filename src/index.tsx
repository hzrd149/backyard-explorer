/* @refresh reload */
import { render } from "solid-js/web";
import "./index.css";
import App from "./App.tsx";

// Import ConfigService first - it will set window.nostrdbConfig in its module initialization
import {
  detectLocalBlossomProxy,
  getLookupRelays,
} from "./services/ConfigService";
import { lookupRelays$ } from "./services/Nostr";
import { installBlobRecovery } from "./services/BlobRecovery";
import { loadBlobPins } from "./services/BlobPins";

const root = document.getElementById("root");

// Keep the window.nostr connect widget at the bottom, clear of the Sync and
// Settings buttons in the top corner
(window as Window & { wnjParams?: Record<string, unknown> }).wnjParams = {
  position: "bottom",
};

// Load the window.nostr and window.nostrdb polyfills as separate chunks (now
// that ConfigService has set window.nostrdbConfig) and resolve the optional
// local media proxy and the media URLs pinned to hashes, all before results
// can render.
await Promise.all([
  import("window.nostr.js"),
  import("window.nostrdb.js"),
  detectLocalBlossomProxy(),
  loadBlobPins(),
]);

// Events and profiles the local relays don't have are looked up here
lookupRelays$.next(getLookupRelays());

// Fetch, verify and cache media the local Blossom proxy couldn't find
installBlobRecovery();

render(() => <App />, root!);
