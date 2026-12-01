import { npubEncode } from "applesauce-core/helpers";
import { useSearch } from "../context/SearchContext";
import { getUser } from "../services/Nostr";
import { use$ } from "../services/Reactive";

interface UserNameProps {
  pubkey: string;
  showPubkey?: boolean;
  maxLength?: number;
  class?: string;
  clickable?: boolean;
}

/** A user's display name, from their profile as soon as the store has it */
export default function UserName(props: UserNameProps) {
  const { appendToSearch } = useSearch();
  const profile = use$(() => getUser(props.pubkey).profile$);

  const getDisplayText = () => {
    // The start of their npub stands in until (or unless) a profile loads
    let name =
      profile()?.displayName || `${npubEncode(props.pubkey).slice(0, 12)}…`;
    if (props.maxLength && name.length > props.maxLength)
      name = name.slice(0, props.maxLength) + "...";
    return name;
  };

  const getPubkeyText = () => {
    if (props.showPubkey) {
      return (
        <span class="text-base-content/50 text-xs font-mono ml-2">
          {props.pubkey.slice(0, 8)}...
        </span>
      );
    }
    return null;
  };

  const handleClick = () => {
    if (props.clickable !== false) {
      const npub = npubEncode(props.pubkey);
      appendToSearch(`by:${npub}`);
    }
  };

  return (
    <span class={props.class || ""}>
      <span
        class={`${profile() ? "" : "text-base-content/60"} ${props.clickable !== false ? "cursor-pointer hover:text-primary hover:underline" : ""}`}
        onClick={handleClick}
      >
        {getDisplayText()}
      </span>
      {getPubkeyText()}
    </span>
  );
}
