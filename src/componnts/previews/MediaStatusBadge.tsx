import { createMemo, Show } from "solid-js";
import {
  getMediaLoad,
  getOriginalUrl,
  getPinState,
} from "../../services/BlobRecovery";
import { isBlossomProxiedUrl, isBud01Url } from "../../services/BlossomService";

const icons = {
  pending: ["M12 8v5l3 2", "Waiting for media to load"],
  pinning: [
    "M12 3v13m-5-5 5 5 5-5",
    "Pinning: downloading and hashing the file",
  ],
  pinned: [
    "M17 9a5 5 0 1 0-10 0c0 4 5 10 5 10s5-6 5-10ZM12 8v2",
    "Pinned: the original URL has a trusted hash",
  ],
  verified: [
    "m5 12 4 4 10-10",
    "Hash-checked bytes recovered from the original URL",
  ],
  proxy: ["m5 12 4 4 10-10", "Loaded by hash through the Blossom proxy"],
  direct: ["M5 12h14m-7-7 7 7-7 7", "Loaded directly; content hash unverified"],
  failed: ["m8 8 8 8m0-8-8 8", "Media failed to load"],
} as const;

/** The badge follows the element currently visible, including local blob recovery. */
export default function MediaStatusBadge(props: {
  src?: string;
  element?: Element;
  failed?: boolean;
  compact?: boolean;
}) {
  const kind = createMemo((): keyof typeof icons => {
    const src = props.src;
    if (!src) return "pending";
    const load = getMediaLoad(props.element, src);
    const pin = getPinState(getOriginalUrl(src));
    if (pin === "pinning") return "pinning";
    if (props.failed || load?.status === "failed") return "failed";
    if (load?.status !== "loaded") return "pending";
    if (pin === "pinned") return "pinned";
    if (load.displayed.startsWith("blob:") && load.displayed !== src)
      return "verified";
    if (isBlossomProxiedUrl(load.displayed) && isBud01Url(load.displayed))
      return "proxy";
    return "direct";
  });
  return (
    <Show when={props.src}>
      <span
        class={`absolute z-10 flex items-center justify-center rounded-full shadow ring-1 ring-black/20 ${props.compact ? "right-0 top-0 size-3" : "right-1 top-1 size-5"}`}
        classList={{
          "bg-success text-success-content": [
            "verified",
            "proxy",
            "pinned",
          ].includes(kind()),
          "bg-error text-error-content": kind() === "failed",
          "bg-base-100 text-base-content": [
            "pending",
            "direct",
            "pinning",
          ].includes(kind()),
        }}
        role="img"
        data-badge={kind()}
        title={icons[kind()][1]}
        aria-label={icons[kind()][1]}
      >
        <svg
          viewBox="0 0 24 24"
          class="size-full"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d={icons[kind()][0]} />
        </svg>
      </span>
    </Show>
  );
}
