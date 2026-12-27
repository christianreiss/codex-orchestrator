/**
 * Rows of the Agents list that change their section glide there from where they stood. `animate:flip`
 * covers moves inside one section; a row that leaves one keyed list for another is a new element, so
 * its old place is remembered before the list changes and used by the row's intro.
 */
import { cubicOut } from "svelte/easing";
import type { TransitionConfig } from "svelte/transition";
import { motionMs } from "#lib/utils/motion.ts";

export const ROW_MS = 240;

export function rowMotion() {
  const places = new Map<string, number>();
  return {
    /** Call before the DOM changes (`$effect.pre`). */
    remember(list: HTMLElement | null | undefined): void {
      if (!list) return;
      places.clear();
      for (const row of list.querySelectorAll<HTMLElement>("[data-row-key]")) places.set(row.dataset.rowKey!, row.getBoundingClientRect().top);
    },
    /** The intro of a row: from its old place, or a short fade when it is new. The first list simply stands there. */
    arrive(node: HTMLElement, { key }: { key: string }): TransitionConfig {
      if (!places.size) return { duration: 0 };
      const from = places.get(key);
      const distance = from === undefined ? 0 : from - node.getBoundingClientRect().top;
      if (from !== undefined && !distance) return { duration: 0 };
      return {
        duration: motionMs(ROW_MS),
        easing: cubicOut,
        css: (t, u) => (from === undefined ? `opacity: ${t}` : `transform: translateY(${u * distance}px)`),
      };
    },
  };
}
