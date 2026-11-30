import { Match, Switch } from "solid-js";
import {
  getMediaStatus,
  getOriginalUrl,
  getPinState,
} from "../../services/BlobRecovery";
import { isBlossomProxiedUrl } from "../../services/BlossomService";

interface ProxiedBadgeProps {
  /** The src of the media the badge sits on */
  src?: string;
}

type BadgeKind = "pinning" | "pinned" | "verified";

const TITLES: Record<BadgeKind, string> = {
  pinning: "Pinning: downloading and hashing the file to trust it at its hash",
  pinned:
    "Pinned: the file is trusted at the hash it had when first loaded, and served via the local Blossom proxy",
  verified: "Verified by hash and served via the local Blossom proxy",
};

/**
 * Status badge for media: a spinner while it is being pinned, a green pin once
 * it is pinned and loaded, and a green check once media served by its declared
 * hash has loaded. Nothing while media loads or after it fails.
 */
export default function ProxiedBadge(props: ProxiedBadgeProps) {
  const kind = (): BadgeKind | undefined => {
    const src = props.src;
    if (!src) return undefined;
    const pin = getPinState(getOriginalUrl(src));
    if (pin === "pinning") return "pinning";
    if (getMediaStatus(src) !== "loaded") return undefined;
    if (pin === "pinned") return "pinned";
    return isBlossomProxiedUrl(src) ? "verified" : undefined;
  };

  return (
    <Switch>
      <Match when={kind() === "pinning"}>
        <div
          class="absolute top-1.5 right-1.5 flex rounded-full bg-base-100/80 p-0.5 text-base-content shadow"
          title={TITLES.pinning}
          data-badge="pinning"
          role="status"
          aria-label="Pinning"
        >
          <span class="loading loading-spinner h-3.5 w-3.5" />
        </div>
      </Match>
      <Match when={kind()}>
        {(badge) => (
          <div
            class="absolute top-1.5 right-1.5 rounded-full bg-success p-0.5 text-success-content shadow"
            title={TITLES[badge()]}
            data-badge={badge()}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-3.5 w-3.5"
              viewBox="0 0 20 20"
              fill="currentColor"
              aria-hidden="true"
            >
              {badge() === "pinned" ? (
                <path
                  fill-rule="evenodd"
                  d="M9.69 18.933l.003.001C9.89 19.02 10 19 10 19s.11.02.308-.066l.002-.001.006-.003.018-.008a5.741 5.741 0 00.281-.14c.186-.096.446-.24.757-.433.62-.384 1.445-.966 2.274-1.765C15.302 14.988 17 12.493 17 9A7 7 0 103 9c0 3.492 1.698 5.988 3.355 7.584a13.731 13.731 0 002.273 1.765 11.842 11.842 0 00.976.544l.062.029.018.008.006.003zM10 11.25a2.25 2.25 0 100-4.5 2.25 2.25 0 000 4.5z"
                  clip-rule="evenodd"
                />
              ) : (
                <path
                  fill-rule="evenodd"
                  d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                  clip-rule="evenodd"
                />
              )}
            </svg>
          </div>
        )}
      </Match>
    </Switch>
  );
}
