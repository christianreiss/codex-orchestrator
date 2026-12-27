type Control = HTMLElement & { disabled?: boolean };

/** The control that had the focus when it was switched off. */
let holder: Control | null = null;

/**
 * A control that is disabled while it saves drops the focus, and the browser never gives it back. With this it has
 * the focus again as soon as it can be used, unless the operator has gone on to something else. One listener for the
 * whole console, so no form has to think of it.
 */
export function keepFocus(): () => void {
  const moved = () => { holder = null; };
  const pressed = (event: PointerEvent) => { if (!holder?.contains(event.target as Node)) holder = null; };
  // The browser drops the focus only with the next frame, so a control that was switched off just now is still the active one here.
  const switched = new MutationObserver(() => {
    const active = document.activeElement as Control | null;
    if (active?.matches(":disabled")) holder = active;
    else if ((!active || active === document.body) && holder?.isConnected && !holder.matches(":disabled")) holder.focus({ preventScroll: true });
  });
  document.addEventListener("focusin", moved);
  document.addEventListener("pointerdown", pressed, true);
  switched.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["disabled"] });
  return () => {
    document.removeEventListener("focusin", moved);
    document.removeEventListener("pointerdown", pressed, true);
    switched.disconnect();
  };
}

/** A dialog closes while the control it was opened from is still switched off by the save it asked about: that one gets the focus next, not a button that fades out with the dialog. */
export function returnFocus(opener: Control | null): void {
  if (!opener?.matches(":disabled")) return;
  (document.activeElement as HTMLElement | null)?.blur();
  holder = opener;
}

/** The title of a pane that opened takes the focus. Straight after a page load nobody has opened anything, so it stays at the start. */
export function focusTitle(title: HTMLElement | null): void {
  if (navigator.userActivation?.hasBeenActive ?? true) title?.focus({ preventScroll: true });
}
