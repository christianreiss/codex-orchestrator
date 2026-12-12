import type { Locator } from "@playwright/test";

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
