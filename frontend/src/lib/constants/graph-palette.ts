/**
 * Categorical hues of the quota pace chart: one per provider account.
 *
 * Kept apart from the semantic tokens in lib/styles/tokens.css: those carry
 * meaning ("this is a warning"), these only keep lines apart. Each value is one
 * hex for light and dark at mid luminance, so it clears the 3:1 floor for
 * graphical objects on both; lib/styles/tokens.contrast.test.ts reads this file
 * and enforces that.
 */

/** A sixth account and beyond. */
export const DEFAULT_NODE_COLOR = "#64748b";

// Quota pace chart: one line per provider account. Ordered so every adjacent
// pair stays apart under colour-vision deficiency and the first three apart in
// every pair (checked with the dataviz palette validator, light and dark).
// Identity never rests on the hue alone: each line is named in the legend and
// beside its reset marks. A sixth account and beyond takes the neutral grey.
const ACCOUNT_BLUE = "#2f74d0";
const ACCOUNT_ORANGE = "#c8611a";
const ACCOUNT_TEAL = "#13917a";
const ACCOUNT_VIOLET = "#a352c9";
const ACCOUNT_OLIVE = "#8a8a12";

/** Account colour by the chart's stable `slot` (the account's place by id within its engine). */
export const ACCOUNT_SERIES_COLORS = [ACCOUNT_BLUE, ACCOUNT_ORANGE, ACCOUNT_TEAL, ACCOUNT_VIOLET, ACCOUNT_OLIVE] as const;
export const accountSeriesColor = (slot: number): string => ACCOUNT_SERIES_COLORS[slot] ?? DEFAULT_NODE_COLOR;
