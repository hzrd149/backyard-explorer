/**
 * window.nostr.js's floating connect button: a shadow root on <body>, fixed
 * over the bottom right of the page. Full-page views hide it where it would
 * cover their controls, except while something needs a signature.
 */

/** Views hiding it, and signings showing it despite them */
let hiding = 0;
let signing = 0;

function apply(): void {
  const visibility = hiding && !signing ? "hidden" : "";
  for (const el of document.body.children)
    if (el instanceof HTMLElement && el.shadowRoot)
      el.style.visibility = visibility;
}

/** Hide the button until the returned function is called */
export function hideSignerWidget(): () => void {
  hiding++;
  apply();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    hiding--;
    apply();
  };
}

/** Show the button while signing in, so a signer can be connected or asked to sign */
export async function withSignerWidget<T>(run: () => Promise<T>): Promise<T> {
  signing++;
  apply();
  try {
    return await run();
  } finally {
    signing--;
    apply();
  }
}
