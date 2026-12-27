/**
 * What a page already says itself. While it stands, the shell does not say the same outage again at the foot of the
 * sidebar (INT-7: one cause is said once). `StateBlock` reports a page that could not load, Agents its own strip.
 */
let failures = $state(0);
let strips = $state(0);

export const shownFailures = {
  /** Something on the page could not load, and it says so with its own Retry. */
  get any(): boolean { return failures > 0; },
  /** The page says that live updates are missing. */
  get updates(): boolean { return strips > 0; },
};

/** Counts one while it is on screen; the result takes it back. */
export function showFailure(): () => void {
  failures += 1;
  return () => { failures -= 1; };
}
export function showUpdatesMissing(): () => void {
  strips += 1;
  return () => { strips -= 1; };
}
