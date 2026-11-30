import LazyImage from "./LazyImage";
import ProxiedBadge from "./ProxiedBadge";

interface ImagePreviewProps {
  url: string;
  alt?: string;
  dimensions?: string;
  /** Called on a plain click (e.g. to open the lightbox) instead of following the link */
  onOpen?: (e: MouseEvent) => void;
}

export default function ImagePreview(props: ImagePreviewProps) {
  return (
    <div class="relative inline-block">
      <a
        href={props.url}
        target="_blank"
        rel="noopener noreferrer"
        class={props.onOpen ? "cursor-zoom-in" : undefined}
        onClick={(e) => props.onOpen?.(e)}
      >
        <LazyImage
          src={props.url}
          alt={props.alt || "Image preview"}
          class="rounded-lg max-h-[80vh]"
          placeholderClass="w-[36rem] max-w-full"
        />
      </a>
      <ProxiedBadge src={props.url} />
    </div>
  );
}
