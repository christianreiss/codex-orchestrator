/** A table or code block wider than the text scrolls in its own box; it takes the focus then, so the arrow keys can move it. */
export function focusWhatScrolls(root: HTMLElement): () => void {
  const sizes = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (target.scrollWidth > target.clientWidth) target.setAttribute("tabindex", "0");
      else target.removeAttribute("tabindex");
    }
  });
  for (const box of root.querySelectorAll("table, pre:not(:has(button))")) sizes.observe(box);
  return () => sizes.disconnect();
}
