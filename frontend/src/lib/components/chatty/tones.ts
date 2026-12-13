/**
 * One severity icon per tone across the whole Chatty panel (DESIGN.md, Chatty,
 * "One icon per tone"): starters, notices, receipts, change cards and errors pick their
 * glyph here, so the same shape always means the same thing (VIS-4).
 */
import Check from "@lucide/svelte/icons/check";
import CircleAlert from "@lucide/svelte/icons/circle-alert";
import Info from "@lucide/svelte/icons/info";
import TriangleAlert from "@lucide/svelte/icons/triangle-alert";

export const TONE_ICON = { success: Check, warning: CircleAlert, danger: TriangleAlert, info: Info } as const;
