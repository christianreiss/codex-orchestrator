/** How long a scripted transition runs: 0 while the operator asked for less motion, so Svelte's `transition:` and `animate:` follow the same rule as the stylesheet. */
import { prefersReducedMotion } from "svelte/motion";

export const motionMs = (ms: number): number => (prefersReducedMotion.current ? 0 : ms);
