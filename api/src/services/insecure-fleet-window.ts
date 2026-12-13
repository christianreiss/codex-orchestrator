/**
 * The fleet-wide insecure access window — "let every insecure host through
 * until this evening".
 *
 * The per-host window (`insecure-window.ts`) is a sliding ten-minute grant,
 * which is right for an unattended fleet and wrong for a working day: an
 * operator at their desk otherwise babysits the approval popup or marks hosts
 * secure, which is worse. This is the switch that says "I am here, let them
 * all through", with a deadline and an off.
 *
 * ## Where the state lives
 *
 * One `versions` row, `insecure_fleet_window_until`, holding an absolute ISO
 * deadline. Absolute rather than a minute count on purpose: `clampWindow` in
 * insecure-window.ts caps minutes at 480, so a duration routed through the
 * per-host machinery would silently truncate anything past eight hours.
 *
 *   key absent           → closed
 *   value in the future  → open
 *   value in the past    → lapsed; the close still owes its work
 *
 * The key is therefore also the retry token. Closing runs
 * `sweep hosts → write audit → compare-and-delete the key`, in that order, so a
 * crash anywhere leaves the key behind and the next worker tick redoes the
 * sweep. Deleting first would be the tempting inversion and is wrong: it
 * discards the token and can leave the fleet open indefinitely.
 *
 * ## Why the grant is written onto host rows
 *
 * Opening stamps `insecure_enabled_until` on every insecure host rather than
 * adding a parallel check at each gate. `insecureWindowActive()` is a
 * synchronous predicate over one host row and cannot consult a settings key.
 * Denormalizing keeps every gate correct, at the honest cost that
 * `insecure_enabled_until` means "the effective grant, whatever opened it",
 * which is already true of the sliding, domain-allow and provisioning paths.
 */

import type { SettingsService } from './settings.js';

export const INSECURE_FLEET_WINDOW_KEY = 'insecure_fleet_window_until';

export const MIN_FLEET_WINDOW_MINUTES = 5;
export const MAX_FLEET_WINDOW_MINUTES = 1440;
export const DEFAULT_FLEET_WINDOW_MINUTES = 480;

export function clampFleetWindowMinutes(value: number | null | undefined): number {
  const n =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.floor(value)
      : DEFAULT_FLEET_WINDOW_MINUTES;
  if (n < MIN_FLEET_WINDOW_MINUTES) return MIN_FLEET_WINDOW_MINUTES;
  if (n > MAX_FLEET_WINDOW_MINUTES) return MAX_FLEET_WINDOW_MINUTES;
  return n;
}

export interface FleetWindowState {
  /** The stored value verbatim; closing the window compares against it. */
  raw: string | null;
  until: Date | null;
  /** True while the deadline is in the future. */
  open: boolean;
  /** True when a deadline is stored but has passed: the close still owes work. */
  lapsed: boolean;
  openedAt: string | null;
}

function parseDeadline(raw: string | null): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The read every gate uses. Deliberately non-mutating: `enforce()` runs this on
 * a hot auth path and must not be the thing that decides to sweep the fleet.
 */
export async function readFleetWindow(
  settings: SettingsService,
  now: Date = new Date(),
): Promise<FleetWindowState> {
  const { value, updatedAt } = await settings.getWithMeta(INSECURE_FLEET_WINDOW_KEY);
  const until = parseDeadline(value);
  if (!until) return { raw: value, until: null, open: false, lapsed: false, openedAt: null };
  const open = until.getTime() > now.getTime();
  return { raw: value, until, open, lapsed: !open, openedAt: updatedAt };
}
