import { createSignal, Show } from "solid-js";
import {
  acceptPinOffer,
  describeMediaError,
  getOriginalUrl,
  getPinOffer,
  retryMedia,
  type PinOffer,
} from "../../services/BlobRecovery";

export interface MediaFailure {
  /** The src that failed, used to ignore stale explanations */
  src: string;
  /** The URL the event referenced (not the Blossom cache URL) */
  url: string;
  /** Undefined while the cause is still being worked out */
  message?: string;
  /** Set when the file loaded but its hash couldn't be verified */
  offer?: PinOffer;
  /** Pin the offered file's hash and load it again */
  trust?: () => Promise<void>;
}

/**
 * Track why a media element failed. Call `fail` from its error handler and
 * `reset` when its source changes. `onRetry` runs when the user trusts an
 * unverified file, before the element loads again.
 */
export function createMediaFailure(onRetry?: () => void) {
  const [failure, setFailure] = createSignal<MediaFailure>();

  const fail = (el: HTMLImageElement | HTMLMediaElement) => {
    const src = el.getAttribute("src") ?? "";
    const offer = getPinOffer(el);
    const trust = offer
      ? async () => {
          await acceptPinOffer(offer);
          setFailure(undefined);
          onRetry?.();
          retryMedia(el);
        }
      : undefined;
    const base = { src, url: getOriginalUrl(src), offer, trust };
    setFailure(base);
    describeMediaError(el).then((message) => {
      if (failure()?.src === src) setFailure({ ...base, message });
    });
  };

  return { failure, fail, reset: () => setFailure(undefined) };
}

interface MediaErrorProps {
  failure: MediaFailure;
  kind?: "image" | "video";
  /** Sizing classes */
  class?: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Placeholder for media that was referenced but failed to load */
export default function MediaError(props: MediaErrorProps) {
  const label = () =>
    props.kind === "video" ? "Video failed to load" : "Image failed to load";
  const [trusting, setTrusting] = createSignal(false);
  const [trustError, setTrustError] = createSignal<string>();

  const trust = async (e: MouseEvent) => {
    // The placeholder often sits inside a link or a lightbox trigger
    e.preventDefault();
    e.stopPropagation();
    const run = props.failure.trust;
    if (!run || trusting()) return;
    setTrusting(true);
    setTrustError(undefined);
    try {
      await run();
    } catch (error) {
      setTrustError(error instanceof Error ? error.message : String(error));
    } finally {
      setTrusting(false);
    }
  };

  return (
    <div
      class={`flex flex-col items-center justify-center gap-1 overflow-hidden rounded-lg border border-dashed border-base-content/30 bg-base-200 p-3 text-center text-base-content/70 ${
        props.class ?? ""
      }`}
      title={`${label()}\n${props.failure.url}${
        props.failure.message ? `\n${props.failure.message}` : ""
      }`}
      role={props.failure.trust ? "group" : "img"}
      aria-label={`${label()}: ${props.failure.message ?? props.failure.url}`}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        class="h-6 w-6 flex-none opacity-60"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        aria-hidden="true"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M2.25 15.75l5.16-5.16a2.25 2.25 0 013.18 0l5.16 5.16m-1.5-1.5l1.41-1.41a2.25 2.25 0 013.18 0l2.91 2.91M3.75 21h16.5A1.5 1.5 0 0021.75 19.5v-15A1.5 1.5 0 0020.25 3H3.75A1.5 1.5 0 002.25 4.5v15A1.5 1.5 0 003.75 21zM3 3l18 18"
        />
      </svg>
      <span class="text-sm font-medium">{label()}</span>
      <span class="line-clamp-3 max-w-full break-words text-xs">
        {props.failure.message ?? "Checking why…"}
      </span>
      <span class="max-w-full truncate font-mono text-[10px] opacity-60">
        {hostOf(props.failure.url)}
      </span>
      <Show when={props.failure.trust}>
        <button
          type="button"
          class="btn btn-sm btn-warning mt-2"
          disabled={trusting()}
          onClick={trust}
          title={
            props.failure.offer?.changed
              ? "Pin the new file's hash to this URL and load it from now on"
              : "Pin this file's hash to its URL and load it from now on, like trusting a new SSH host key"
          }
        >
          <Show when={trusting()}>
            <span class="loading loading-spinner loading-sm" />
          </Show>
          {props.failure.offer?.changed
            ? "Trust the new file"
            : "Trust and pin this file"}
        </button>
      </Show>
      <Show when={trustError()}>
        <span class="line-clamp-2 max-w-full break-words text-xs text-error">
          {trustError()}
        </span>
      </Show>
    </div>
  );
}
