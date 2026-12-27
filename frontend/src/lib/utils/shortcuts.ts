/**
 * Single-key shortcut handler. Chord-style shortcuts are intentionally
 * removed in the new WebUI — the Cmd-K palette covers their function.
 *
 * Supported keys: '?' (shortcuts modal), '/' (focus Cmd-K), 'n' (new host),
 * 'c' (open or close Chatty), 'Escape' (close overlays). Modifier-combinations (Cmd-K / Ctrl-K) are handled
 * inline by +layout.svelte rather than here.
 */
export type ShortcutHandler = (event: KeyboardEvent) => void;

export interface ShortcutMap {
  "?"?: ShortcutHandler;
  "/"?: ShortcutHandler;
  n?: ShortcutHandler;
  c?: ShortcutHandler;
  Escape?: ShortcutHandler;
}

/** A letter picks an entry in a select, a list or a menu, and a dialog keeps its keys to itself. */
const OWN_KEYS = ["combobox", "listbox", "menu", "dialog", "alertdialog"].map((role) => `[role="${role}"]`).join(",");

function takesKeys(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable || target.closest(OWN_KEYS) !== null;
}

export function bindGlobalShortcuts(map: ShortcutMap): () => void {
  const handler = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    // '?' should still trigger even when not typing — but skip when modifier-held.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      map.Escape?.(event);
      return;
    }
    if (takesKeys(event.target)) return;
    if (event.key === "?" && map["?"]) {
      event.preventDefault();
      map["?"](event);
      return;
    }
    if (event.key === "/" && map["/"]) {
      event.preventDefault();
      map["/"](event);
      return;
    }
    if (event.key.toLowerCase() === "n" && map.n) {
      event.preventDefault();
      map.n(event);
      return;
    }
    if (event.key.toLowerCase() === "c" && map.c) {
      event.preventDefault();
      map.c(event);
      return;
    }
  };
  window.addEventListener("keydown", handler);
  return () => window.removeEventListener("keydown", handler);
}
