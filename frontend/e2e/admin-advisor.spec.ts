import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

test("advisor page shows health, sessions and a session's turns", async ({ page }, testInfo) => {
  await installFixtures(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/advisor");
  await expect(page.getByRole("heading", { name: "Advisor", level: 1, exact: true })).toBeVisible();
  const health = page.getByTestId("advisor-health");
  await expect(health).toContainText("Ready");
  await expect(health).toContainText("1 of 8");
  await expect(health).toContainText("codex/gpt-5.6-terra");
  await expect(page.getByRole("table", { name: "Advisor sessions" })).toContainText("offer_expired");
  await page.screenshot({ path: testInfo.outputPath("advisor-list.png"), fullPage: true });

  await page.getByRole("button", { name: "Marianne" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toContainText("Is the retry loop in sync.ts bounded?");
  await expect(sheet).toContainText("The advisor is still answering.");
  await expect(sheet.getByRole("button", { name: "Stop advisor" })).toBeVisible();
  // Wait for the slide-in to finish so the capture shows the whole sheet.
  await expect(sheet.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("advisor-sheet.png"), fullPage: true });
});
