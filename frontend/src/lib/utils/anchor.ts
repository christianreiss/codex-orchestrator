let stopPrevious: (() => void) | null = null;

/**
 * Scrolls to a linked section. What is above it may load after the first paint and push it down, so it
 * is scrolled to again while the page settles. The reader's own input ends that: the page must not
 * move away under a scroll, a click or a key.
 */
export function scrollToAnchor(id: string): void {
  stopPrevious?.();
  const input = new AbortController();
  const timers = [0, 250, 700].map((delay) =>
    setTimeout(() => requestAnimationFrame(() => {
      if (!input.signal.aborted) document.getElementById(id)?.scrollIntoView({ block: "start" });
      if (delay === 700) stop();
    }), delay),
  );
  function stop(): void {
    timers.forEach(clearTimeout);
    input.abort();
  }
  stopPrevious = stop;
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    window.addEventListener(type, stop, { capture: true, passive: true, signal: input.signal });
  }
}
