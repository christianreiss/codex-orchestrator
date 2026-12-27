/**
 * Marks a strip that scrolls sideways with `data-more-start` and `data-more-end` while something lies
 * beyond that edge, so its cut edge can fade (`.edge-fade` in app.css): a tab out of view is announced.
 */
export function edgeFade(node: HTMLElement) {
  const update = () => {
    const room = node.scrollWidth - node.clientWidth;
    node.toggleAttribute("data-more-start", node.scrollLeft > 1);
    node.toggleAttribute("data-more-end", node.scrollLeft < room - 1);
  };
  const sizes = new ResizeObserver(update);
  sizes.observe(node);
  // A count that arrives later widens a tab without changing the strip's own size.
  const changes = new MutationObserver(update);
  changes.observe(node, { childList: true, subtree: true, characterData: true });
  node.addEventListener("scroll", update, { passive: true });
  update();
  return {
    destroy() {
      sizes.disconnect();
      changes.disconnect();
      node.removeEventListener("scroll", update);
    },
  };
}
