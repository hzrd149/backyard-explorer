import { createEffect, createSignal, on, Show } from "solid-js";
import MediaError, { createMediaFailure } from "./MediaError";
import MediaStatusBadge from "./MediaStatusBadge";

interface LazyImageProps {
  src?: string;
  /** Used if `src` fails to load (e.g. a broken imeta thumbnail) */
  fallbackSrc?: string;
  alt?: string;
  /** Classes applied to the image once it has loaded */
  class?: string;
  /** Sizing classes for the loading placeholder (always 16:9) */
  placeholderClass?: string;
  onError?: (e: Event & { currentTarget: HTMLImageElement }) => void;
}

/**
 * Lazy loaded image that shows a 16:9 skeleton while it loads from the Blossom
 * cache or a remote server, then falls back to the image's natural layout.
 * If it fails, a placeholder of the same size explains why.
 */
export default function LazyImage(props: LazyImageProps) {
  const [image, setImage] = createSignal<HTMLImageElement>();
  const [state, setState] = createSignal<"loading" | "loaded" | "error">(
    "loading",
  );

  const [useFallback, setUseFallback] = createSignal(false);
  const { failure, fail, reset } = createMediaFailure(() =>
    setState("loading"),
  );
  const src = () =>
    useFallback() && props.fallbackSrc ? props.fallbackSrc : props.src;

  createEffect(
    on(
      () => props.src,
      () => {
        setUseFallback(false);
        setState("loading");
        reset();
      },
      { defer: true },
    ),
  );

  const wrapperClass = () => {
    switch (state()) {
      case "loaded":
        return "relative block h-full max-w-full has-[>.w-full]:w-full";
      case "error":
        return `relative block aspect-video ${props.placeholderClass ?? "w-full"}`;
      default:
        return `skeleton relative block overflow-hidden rounded-lg aspect-video ${
          props.placeholderClass ?? "w-full"
        }`;
    }
  };

  return (
    <span class={wrapperClass()}>
      <img
        src={src()}
        alt={props.alt}
        loading="lazy"
        decoding="async"
        ref={(el) => {
          setImage(el);
          // Cached images may finish before the load handler is attached
          queueMicrotask(() => {
            if (el.complete && el.naturalWidth > 0) setState("loaded");
          });
        }}
        class={
          state() === "loaded"
            ? props.class
            : state() === "error"
              ? "hidden"
              : "absolute inset-0 h-full w-full object-cover opacity-0"
        }
        onLoad={() => setState("loaded")}
        onError={(e) => {
          if (
            !useFallback() &&
            props.fallbackSrc &&
            props.fallbackSrc !== props.src
          ) {
            setUseFallback(true);
            return;
          }
          setState("error");
          fail(e.currentTarget);
          props.onError?.(e);
        }}
      />
      <Show when={state() === "error" && failure()}>
        {(f) => <MediaError failure={f()} class="absolute inset-0" />}
      </Show>
      <MediaStatusBadge src={src()} element={image()} />
    </span>
  );
}
