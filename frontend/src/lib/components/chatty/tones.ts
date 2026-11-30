/**
 * One severity icon per tone across the whole Chatty panel (DESIGN.md, Chatty
 * phase C): starters, notices, receipts, change cards and errors pick their
 * glyph here, so the same shape always means the same thing (VIS-4).
 */
import Check from "@lucide/svelte/icons/check";
import CircleAlert from "@lucide/svelte/icons/circle-alert";
import Info from "@lucide/svelte/icons/info";
import TriangleAlert from "@lucide/svelte/icons/triangle-alert";

export const TONE_ICON = { success: Check, warning: CircleAlert, danger: TriangleAlert, info: Info } as const;
export type ChattyTone = keyof typeof TONE_ICON;
