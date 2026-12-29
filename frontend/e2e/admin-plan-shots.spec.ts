import { test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";
import { boardData, boardFixture } from "./board-fixture";
import { listPage, manyRows, PLAN_ID, planFixture } from "./plan-fixtures";

// Screenshots of the plan list and a plan, light and dark, at 1440 and 390 px. Opt-in:
// PLAN_SHOTS=<dir> writes them there; without it the test is skipped.
const dir = process.env.PLAN_SHOTS;
test.skip(!dir, "set PLAN_SHOTS to a directory to capture the plan pages");

for (const scheme of ["light", "dark"] as const) {
  for (const width of [1440, 390]) {
    test(`plan pages ${scheme} ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await page.addInitScript((theme) => localStorage.setItem("codex.theme", theme), scheme);
      await installFixtures(page, (path, body) => (path.startsWith("/admin/board/op/") ? boardFixture(path, body, boardData(), { inbox: "full" }) : planFixture(path)));
      await page.goto("/admin/plans");
      await page.getByRole("link", { name: "Audit follow-up", exact: true }).waitFor();
      await page.screenshot({ path: `${dir}/plans-list-${scheme}-${width}.png`, fullPage: true });
      await page.route(/\/admin\/plans(\?|$)/, (route) => (route.request().headers().accept?.includes("application/json") ? route.fulfill({ json: listPage(manyRows(3), new URL(route.request().url()).searchParams) }) : route.fallback()));
      for (const view of ["progress", "open"]) {
        await page.goto(`/admin/plans?view=${view}`);
        await page.getByRole("link", { name: view === "open" ? "Shadow run" : "Under way 1", exact: true }).waitFor();
        await page.screenshot({ path: `${dir}/plans-tab-${view}-${scheme}-${width}.png`, fullPage: true });
      }
      await page.goto(`/admin/plans/${PLAN_ID}`);
      await page.getByTestId("plan-needs-you").getByText("Rotate now").first().waitFor();
      await page.locator('[data-step="P2"] button[aria-expanded]').first().click();
      await page.getByRole("list", { name: "Checks of P2" }).waitFor();
      await page.screenshot({ path: `${dir}/plan-detail-${scheme}-${width}.png`, fullPage: true });
    });
  }
}
