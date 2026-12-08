import { createSignal, Show, splitProps, type JSX } from "solid-js";
import MediaStatusBadge from "./MediaStatusBadge";

/** Native posters have no load/error event. Resolve the poster as an image so
 * it uses the same recovery and status tracking as any other thumbnail. */
export default function StatusVideo(
  props: JSX.VideoHTMLAttributes<HTMLVideoElement> & {
    mediaUrl: string;
  },
) {
  const [local, videoProps] = splitProps(props, ["mediaUrl", "poster", "ref"]);
  const [video, setVideo] = createSignal<HTMLVideoElement>();
  const [posterImage, setPosterImage] = createSignal<HTMLImageElement>();
  const [poster, setPoster] = createSignal<{
    source: string;
    displayed: string;
  }>();
  const [playing, setPlaying] = createSignal(false);
  const displayedPoster = () =>
    poster()?.source === local.poster ? poster()?.displayed : undefined;

  return (
    <>
      <Show when={local.poster} keyed>
        {(source) => (
          <img
            hidden
            alt=""
            src={source}
            ref={setPosterImage}
            onLoad={(e) =>
              setPoster({ source, displayed: e.currentTarget.currentSrc })
            }
            onError={() => setPoster(undefined)}
          />
        )}
      </Show>
      <video
        {...videoProps}
        poster={displayedPoster()}
        ref={(el) => {
          setVideo(el);
          if (typeof local.ref === "function") local.ref(el);
        }}
        onPlaying={() => setPlaying(true)}
        onEmptied={() => setPlaying(false)}
      />
      <MediaStatusBadge
        src={!playing() && displayedPoster() ? local.poster : local.mediaUrl}
        element={!playing() && displayedPoster() ? posterImage() : video()}
      />
    </>
  );
}
