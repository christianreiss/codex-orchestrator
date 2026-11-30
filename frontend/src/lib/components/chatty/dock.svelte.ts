/**
 * Chatty's layout state, shared by the shell (which must make the page inert
 * only while the phone sheet is open) and the panel. One owner, so docking,
 * overlay and the phone sheet are the same mounted panel switched by CSS:
 * resizing never remounts the conversation, its draft or its stream.
 *
 *   >= 1440 px   docked: an <aside> column that pushes main (400 px)
 *   >= 1680 px   wide (560 px) also pushes; below that wide overlays
 *   768-1439 px  non-modal overlay, page stays operable
 *   < 768 px     modal full-screen sheet (the rest of the shell is inert)
 *   /assistant   the Chatty page lends the panel a slot in its layout: the same
 *                mounted panel moves there (no second conversation or stream)
 *
 * The wide preference is a per-viewer convenience in localStorage; every read
 * and write tolerates a blocked or empty storage.
 */
import { browser } from "$app/environment";

const WIDE_KEY = "chatty:wide";
export const PHONE_QUERY = "(max-width: 767px)";

function readWide(): boolean {
  try { return browser && localStorage.getItem(WIDE_KEY) === "1"; } catch { return false; }
}

class ChattyDock {
  open = $state(false);
  wide = $state(readWide());
  phone = $state(browser ? window.matchMedia(PHONE_QUERY).matches : false);
  /** The Chatty page's conversation column while it shows the current conversation; the panel renders inside it. */
  slot = $state<HTMLElement | null>(null);
  /** The shell is inert only behind the full-screen phone sheet, never on the Chatty page. */
  get modal() { return this.open && this.phone && !this.slot; }

  constructor() {
    if (!browser) return;
    const query = window.matchMedia(PHONE_QUERY);
    query.addEventListener("change", (event) => { this.phone = event.matches; });
  }
  setWide(value: boolean) {
    this.wide = value;
    try { localStorage.setItem(WIDE_KEY, value ? "1" : "0"); } catch { /* per-viewer convenience only */ }
  }
}

export const chattyDock = new ChattyDock();

/** Drafts are kept per user and conversation generation (INT-8), surviving a reload. */
export function draftKey(userId: number | string | undefined, generation: number | undefined) {
  return userId && generation ? `chatty:draft:${userId}:${generation}` : null;
}
export function loadDraft(key: string | null): string {
  if (!key) return "";
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}
export function saveDraft(key: string | null, text: string) {
  if (!key) return;
  try { if (text) localStorage.setItem(key, text); else localStorage.removeItem(key); } catch { /* convenience only */ }
}
