/** Without HTTPS a browser has no clipboard API; selecting a hidden field and the old command still work there. */
function copyBySelection(value: string): boolean {
  const before = document.activeElement;
  const field = Object.assign(document.createElement("textarea"), { value, readOnly: true });
  field.style.position = "fixed";
  // In an open dialog, whose focus trap would otherwise take the selection back first.
  (before?.closest("[role=dialog], [role=alertdialog]") ?? document.body).append(field);
  field.select();
  const copied = document.execCommand("copy");
  field.remove();
  (before as HTMLElement | null)?.focus({ preventScroll: true });
  return copied;
}

/** Copies the text and says whether it worked; the caller tells the operator. */
export async function copyTextToClipboard(value: string): Promise<boolean> {
  if (!navigator.clipboard) return copyBySelection(value);
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
