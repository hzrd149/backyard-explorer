import { createSignal, on, createEffect } from "solid-js";
import { getUser } from "../services/Nostr";
import { use$ } from "../services/Reactive";
import MediaStatusBadge from "./previews/MediaStatusBadge";

interface UserAvatarProps {
  pubkey: string;
  size?: "xs" | "sm" | "md" | "lg" | "xl";
  class?: string;
}

/** A user's profile picture, as soon as the store has their profile */
export default function UserAvatar(props: UserAvatarProps) {
  const picture = use$(() => getUser(props.pubkey).profile$.picture);
  // A picture that fails to load falls back to initials until it changes
  const [hasError, setHasError] = createSignal(false);
  const [image, setImage] = createSignal<HTMLImageElement>();
  createEffect(on(picture, () => setHasError(false)));

  const getSizeClasses = () => {
    switch (props.size) {
      case "xs":
        return "w-6 h-6";
      case "sm":
        return "w-8 h-8";
      case "md":
        return "w-12 h-12";
      case "lg":
        return "w-16 h-16";
      case "xl":
        return "w-20 h-20";
      default:
        return "w-12 h-12";
    }
  };

  const getInitials = () => {
    // Use first 2 characters of pubkey as fallback
    return props.pubkey.slice(0, 2).toUpperCase();
  };

  return (
    <div class={`avatar relative ${getSizeClasses()} ${props.class || ""}`}>
      <div class="rounded-full bg-base-300 flex items-center justify-center">
        {hasError() || !picture() ? (
          <div class="text-base-content/70 font-mono text-xs">
            {getInitials()}
          </div>
        ) : (
          <img
            ref={setImage}
            src={picture()!}
            alt={`Avatar for ${props.pubkey.slice(0, 8)}...`}
            loading="lazy"
            decoding="async"
            class="w-full h-full object-cover rounded-full"
            onError={() => setHasError(true)}
          />
        )}
      </div>
      <MediaStatusBadge
        src={picture()}
        element={image()}
        failed={hasError()}
        compact
      />
    </div>
  );
}
