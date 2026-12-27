/**
 * The desktop sidebar's width: full with labels, or a rail of icons. The operator's choice is kept
 * per browser; below `lg` the sidebar is always the rail, whatever was chosen. Storage may be
 * blocked, so every access tolerates it.
 */
import { MediaQuery } from "svelte/reactivity";

const KEY = "console:sidebar";

function stored(): boolean {
  try { return localStorage.getItem(KEY) === "rail"; } catch { return false; }
}

class ShellLayout {
  #wide = new MediaQuery("min-width: 1024px");
  #chosen = $state(stored());

  /** Icons only: chosen by the operator, or the window is a tablet's. */
  get rail(): boolean { return this.#chosen || !this.#wide.current; }
  /** The choice exists only where both widths fit. */
  get canToggle(): boolean { return this.#wide.current; }

  toggle(): void {
    this.#chosen = !this.#chosen;
    try { localStorage.setItem(KEY, this.#chosen ? "rail" : "full"); } catch { /* per-browser convenience only */ }
  }
}

export const shellLayout = new ShellLayout();
