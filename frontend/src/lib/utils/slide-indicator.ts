/**
 * One highlight that slides behind the active item of a tab row, a segmented control or the navigation,
 * so a change reads as movement instead of two blinks. The items keep their own text colour; the
 * highlight is decoration (`aria-hidden`) and lies under them, so the state never depends on it.
 *
 * Nothing moves on the first placement, and reduced motion (app.css) makes every later one instant.
 * The host must be `relative isolate`; the mark is a child of it, drawn under the items.
 */
export interface SlideOptions {
  /** Finds the active item inside the host. */
  active: string;
  /** The moving element, a child of the host. */
  mark: HTMLElement | undefined;
}

export function slideIndicator(host: HTMLElement, options: SlideOptions) {
  let { active, mark } = options;
  let placed = false;
  /** What can move the mark: the host, the active item and everything beside it. A heading that grows above moves the item without resizing it. */
  let watched = new Set<Element>();

  function watch(item: Element | null): void {
    const next = new Set<Element>([host, ...host.children]);
    if (mark) next.delete(mark);
    if (item) next.add(item);
    for (const element of watched) if (!next.has(element)) sizes.unobserve(element);
    for (const element of next) if (!watched.has(element)) sizes.observe(element);
    watched = next;
  }

  function place(): void {
    if (!mark) return;
    const item = host.querySelector<HTMLElement>(active);
    watch(item);
    if (!item || !item.offsetWidth) {
      mark.style.opacity = "0";
      placed = false;
      return;
    }
    const from = host.getBoundingClientRect();
    const to = item.getBoundingClientRect();
    if (!placed) mark.style.transition = "none";
    mark.style.opacity = "1";
    mark.style.width = `${to.width}px`;
    mark.style.height = `${to.height}px`;
    mark.style.transform = `translate(${to.left - from.left - host.clientLeft + host.scrollLeft}px, ${to.top - from.top - host.clientTop + host.scrollTop}px)`;
    if (!placed) {
      void mark.offsetWidth;
      mark.style.transition = "";
      placed = true;
    }
  }

  const sizes = new ResizeObserver(place);
  const changes = new MutationObserver(place);
  changes.observe(host, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-state", "aria-pressed", "aria-current", "aria-selected"] });
  place();

  return {
    update(next: SlideOptions): void {
      ({ active, mark } = next);
      place();
    },
    destroy(): void {
      sizes.disconnect();
      changes.disconnect();
    },
  };
}
