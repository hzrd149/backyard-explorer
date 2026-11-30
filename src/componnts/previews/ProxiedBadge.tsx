import { Show } from "solid-js";
import { getMediaStatus, isPinnedProxyUrl } from "../../services/BlobRecovery";
import { isBlossomProxiedUrl } from "../../services/BlossomService";

interface ProxiedBadgeProps {
  /** The src of the media the badge sits on */
  src?: string;
}

/**
 * Badge for media served through the local Blossom proxy, shown only once it
 * has loaded. A green check means the bytes matched the hash the event or URL
 * declared; a blue pin means they matched a hash pinned on first use.
 */
export default function ProxiedBadge(props: ProxiedBadgeProps) {
  const shown = () =>
    !!props.src &&
    isBlossomProxiedUrl(props.src) &&
    getMediaStatus(props.src) === "loaded";
  const pinned = () => !!props.src && isPinnedProxyUrl(props.src);

  return (
    <Show when={shown()}>
      <div
        class="absolute top-1.5 right-1.5 rounded-full p-0.5 shadow"
        classList={{
          "bg-success text-success-content": !pinned(),
          "bg-info text-info-content": pinned(),
        }}
        title={
          pinned()
            ? "Pinned: the URL had no verifiable hash, so its file was trusted on first use and is served via the local Blossom proxy"
            : "Verified by hash and served via the local Blossom proxy"
        }
      >
        <Show
          when={pinned()}
          fallback={
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-3.5 w-3.5"
              viewBox="0 0 20 20"
              fill="currentColor"
              aria-hidden="true"
            >
              <path
                fill-rule="evenodd"
                d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                clip-rule="evenodd"
              />
            </svg>
          }
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            class="h-3.5 w-3.5"
            viewBox="0 0 20 20"
            fill="currentColor"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M9.69 18.933l.003.001C9.89 19.02 10 19 10 19s.11.02.308-.066l.002-.001.006-.003.018-.008a5.741 5.741 0 00.281-.14c.186-.096.446-.24.757-.433.62-.384 1.445-.966 2.274-1.765C15.302 14.988 17 12.493 17 9A7 7 0 103 9c0 3.492 1.698 5.988 3.355 7.584a13.731 13.731 0 002.273 1.765 11.842 11.842 0 00.976.544l.062.029.018.008.006.003zM10 11.25a2.25 2.25 0 100-4.5 2.25 2.25 0 000 4.5z"
              clip-rule="evenodd"
            />
          </svg>
        </Show>
      </div>
    </Show>
  );
}
