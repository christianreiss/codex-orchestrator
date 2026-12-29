/**
 * The one sidebar of the console and of Iris Chat: its width, and what a mode puts into it. It is full with
 * labels, or a rail of icons. The operator's choice is kept per browser and holds for both modes, so nothing
 * moves when they switch; below `lg` the sidebar is always the rail, whatever was chosen. Storage may be
 * blocked, so every access tolerates it.
 */
import type { Component } from "svelte";
import { MediaQuery } from "svelte/reactivity";

const KEY = "console:sidebar";

function stored(): boolean {
  try { return localStorage.getItem(KEY) === "rail"; } catch { return false; }
}

/** What Iris Chat hangs into the frame. Its code stays in its own chunk; the frame only draws what is registered. */
export interface SidePanel {
  /** Everything between the mode switch and the foot. */
  readonly content: Component;
  /** On a phone the list fills the window: it is the page then. */
  readonly full: boolean;
  /** Something lies over the whole page, so nothing behind it takes the keyboard. */
  readonly covered: boolean;
  /** Leaves the full list for the page behind it. */
  close(): void;
}

class ShellLayout {
  #wide = new MediaQuery("min-width: 1024px");
  #chosen = $state(stored());
  side = $state.raw<SidePanel | null>(null);

  /** Icons only: chosen by the operator, or the window is a tablet's. */
  get rail(): boolean { return !this.side?.full && (this.#chosen || !this.#wide.current); }
  /** The choice exists only where both widths fit. */
  get canToggle(): boolean { return this.#wide.current; }
  /** The only place that says how wide the sidebar is. */
  get width(): string { return this.rail ? "w-[3.75rem]" : "w-64"; }

  toggle(): void {
    this.#chosen = !this.#chosen;
    try { localStorage.setItem(KEY, this.#chosen ? "rail" : "full"); } catch { /* per-browser convenience only */ }
  }
}

export const shellLayout = new ShellLayout();
