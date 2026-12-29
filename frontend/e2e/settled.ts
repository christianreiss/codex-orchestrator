import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Waits until an opened menu, popover or dialog has finished its entry animation and its first focus.
 * bits-ui sets that focus a frame after the overlay shows, so a key, a focus or a measurement before
 * it is undone or wrong.
 */
export async function settled(overlay: Locator): Promise<void> {
  await overlay.evaluate(async (element) => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    await frame();
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  });
}

/** Waits until no list is dimmed while it loads again and nothing fades: a contrast check would measure the paler colours. */
export async function atRest(page: Page): Promise<void> {
  await expect.soft(page.locator('main [aria-busy="true"]')).toHaveCount(0, { timeout: 10_000 });
  await page.evaluate(() => Promise.allSettled(document.getAnimations()
    .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime))
    .map((animation) => animation.finished)));
}

/**
 * Reports what the page threw, but not a module whose loading a page change cut off. Firefox and
 * Safari report that as an error of the page being left, each in its own words,
 * Safari sometimes with the error's name in front.
 */
export function onPageError(page: Page, report: (message: string) => void): void {
  page.on("pageerror", ({ message }) => {
    if (!/^(?:TypeError: )?(error loading dynamically imported module|Importing a module script failed)/.test(message)) report(message);
  });
}
