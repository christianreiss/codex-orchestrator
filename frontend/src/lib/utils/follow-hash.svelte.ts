import { onMount, tick, untrack } from "svelte";
import { page } from "$app/state";
import { scrollToAnchor } from "./anchor";

/**
 * Scrolls to the section the URL hash names, on load and on every later change.
 * Call it once while the page component initialises. `open` brings the section
 * on screen first (selects its tab, unfolds its group); `false` means it went
 * somewhere else and there is nothing to scroll to.
 */
export function followHash(open: (hash: string) => Promise<void | false>) {
  let followed = "";

  async function follow(hash: string) {
    followed = hash;
    if ((await open(hash)) === false) return;
    const id = decodeURIComponent(hash.replace(/^#/, ""));
    if (!id) return;
    await tick();
    // Content above the target loads after the first paint and pushes it down;
    // scrollToAnchor scrolls again once it has settled.
    scrollToAnchor(id);
  }

  // A client-side navigation (the command palette's `goto`, a link to another
  // tab's section) changes the hash without firing `hashchange`. The address bar
  // is asked, not `page.url`: it may already be ahead while the app starts.
  $effect(() => {
    void page.url.hash;
    untrack(() => { if (location.hash && location.hash !== followed) void follow(location.hash); });
  });

  onMount(() => {
    void follow(location.hash);
    const onHash = () => void follow(location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  });
}
