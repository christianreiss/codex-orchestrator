/**
 * One icon per tone on every console surface (DESIGN.md VRD-1, VIS-4), the console's drawing of the
 * glyph set in `docs/contracts/status-terms.json` (`glyphs`): tick ✓ is a circled check, warning ! a
 * circled exclamation mark and cross × a circled x, so a shape never means two tones and the console
 * agrees with the terminal and the Android app. Verdicts, Needs you, alerts, toasts, field errors and
 * Chatty all take their status glyph from here; no other status shape (no triangle) is used.
 */
import CircleAlert from "@lucide/svelte/icons/circle-alert";
import CircleCheck from "@lucide/svelte/icons/circle-check";
import CircleX from "@lucide/svelte/icons/circle-x";
import Info from "@lucide/svelte/icons/info";

export const TONE_ICON = { success: CircleCheck, warning: CircleAlert, danger: CircleX, info: Info } as const;
export const SuccessIcon = TONE_ICON.success;
export const WarningIcon = TONE_ICON.warning;
export const DangerIcon = TONE_ICON.danger;
export const InfoIcon = TONE_ICON.info;
