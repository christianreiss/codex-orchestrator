import { expect, type Locator } from "@playwright/test";

/**
 * Chooses an option of the shared `SimpleSelect` by its visible label: the
 * trigger is a combobox and the options appear in a listbox once it is open.
 * Waits until the list has closed again, so the next step sees the settled page.
 */
export async function chooseOption(trigger: Locator, label: string): Promise<void> {
  await trigger.click();
  const listbox = trigger.page().getByRole("listbox");
  await listbox.getByRole("option", { name: label, exact: true }).click();
  await expect(listbox).toHaveCount(0);
}
