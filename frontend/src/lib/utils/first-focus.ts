import { tick } from "svelte";

const CONTROL = "a[href], button:not([disabled]), input:not([disabled], [type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex='0']";

/** The first control of a dialog or a sheet that may take the focus. An info mark may not: it would open its tip over the title. */
export function firstControl(root: HTMLElement): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>(CONTROL)].find((element) => element.checkVisibility() && !element.matches("[tabindex='-1'], [data-tooltip-trigger]"));
}

/** A form was sent with something missing: the first field that says so gets the focus (INT-2). */
export async function focusInvalid(form: HTMLElement | null): Promise<void> {
  await tick();
  form?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
}
