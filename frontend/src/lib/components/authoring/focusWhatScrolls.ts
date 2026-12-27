/** A table or code block wider than the text scrolls in its own box; it takes the focus then, so the arrow keys can move it. */
export function focusWhatScrolls(root: HTMLElement): () => void {
  const boxes = [...root.querySelectorAll("table, pre:not(:has(button))")];
  const check = () => {
    for (const box of boxes) {
      if (box.scrollWidth > box.clientWidth) box.setAttribute("tabindex", "0");
      else box.removeAttribute("tabindex");
    }
  };
  const sizes = new ResizeObserver(check);
  for (const box of boxes) {
    sizes.observe(box);
    // A typeface that arrives late makes the row wider, not the box around it.
    const row = box.querySelector("tr");
    if (row) sizes.observe(row);
  }
  void document.fonts.ready.then(check);
  return () => sizes.disconnect();
}
