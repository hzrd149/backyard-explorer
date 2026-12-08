import { createSignal, Show } from "solid-js";
import { createInViewport, pauseWhenOffscreen } from "./createInViewport";
import MediaError, { createMediaFailure } from "./MediaError";
import MediaStatusBadge from "./MediaStatusBadge";
import StatusVideo from "./StatusVideo";

interface VideoPreviewProps {
  url: string;
  thumbnail?: string;
  previewImage?: string;
  alt?: string;
}

export default function VideoPreview(props: VideoPreviewProps) {
  // Don't attach src/poster until the video is near the viewport, and even then
  // only fetch metadata so the Blossom cache isn't asked for every video in the feed.
  const [ref, visible] = createInViewport();
  // Hold a 16:9 placeholder until the video's dimensions are known
  const [ready, setReady] = createSignal(false);
  const { failure, fail } = createMediaFailure();

  return (
    <div class="relative" ref={ref}>
      <Show
        when={!failure()}
        fallback={
          <>
            <MediaError
              failure={failure()!}
              kind="video"
              class="aspect-video w-full"
            />
            <MediaStatusBadge src={props.url} failed />
          </>
        }
      >
        <StatusVideo
          mediaUrl={props.url}
          ref={pauseWhenOffscreen}
          src={visible() ? props.url : undefined}
          controls
          preload={visible() ? "metadata" : "none"}
          class="w-full max-h-[80vh] object-contain bg-black rounded-lg"
          classList={{ "aspect-video skeleton": !ready() }}
          onLoadedMetadata={() => setReady(true)}
          onError={(e) => fail(e.currentTarget)}
          poster={visible() ? props.thumbnail || props.previewImage : undefined}
        >
          Your browser does not support the video tag.
        </StatusVideo>
      </Show>
    </div>
  );
}
