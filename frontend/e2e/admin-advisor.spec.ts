import { expect, test } from "@playwright/test";
import { ADVISOR_SESSION_DETAIL, ADVISOR_SESSIONS, installFixtures } from "./admin-fixtures";

test("advisor page says how it stands, lists sessions and reads one as question and answer", async ({ page }, testInfo) => {
  await installFixtures(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/admin/advisor");
  await expect(page.getByRole("heading", { name: "Advisor", level: 1, exact: true })).toBeVisible();
  const verdict = page.getByTestId("verdict");
  await expect(verdict).toContainText("Agents can ask");
  await expect(verdict).toContainText("1 session answering");
  // The code reads in words, and a failed session names its reason.
  await expect(page.getByRole("table", { name: "Advisor sessions" })).toContainText("did not start in time");
  // The search finds models, so the row shows which one answered.
  const search = page.getByRole("textbox", { name: "Search agents, hosts, models" });
  await search.fill("opus");
  await expect(page.getByRole("table", { name: "Advisor sessions" }).locator("tbody tr")).toHaveText([/Annika.*Agrees.*claude-opus-5-5/s]);
  await search.fill("");
  await page.screenshot({ path: testInfo.outputPath("advisor-list.png"), fullPage: true });

  await page.getByRole("button", { name: "About the advisor" }).click();
  await expect(page.getByTestId("advisor-health")).toContainText("gpt-5.6-terra");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Marianne" }).click();
  const sheet = page.getByRole("dialog", { name: "Marianne" });
  await expect(sheet).toContainText("Is the retry loop in sync.ts bounded?");
  await expect(sheet).toContainText("The advisor is still answering.");
  // Wait for the slide-in to finish so the capture shows the whole sheet.
  await expect(sheet.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("advisor-sheet.png"), fullPage: true });
  await sheet.getByRole("button", { name: "Stop advisor" }).click();
  const confirm = page.getByRole("dialog", { name: "Stop this advisor?" });
  await expect(confirm).toContainText("Marianne is told");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toBeVisible();
});

test("a session that failed says why once, what to do, and keeps the record folded", async ({ page }) => {
  const failed = ADVISOR_SESSIONS.at(-1)!;
  await installFixtures(page, (path) => path === `/admin/advisor/sessions/${failed.advisor_session_id}`
    ? { ...ADVISOR_SESSION_DETAIL, ...failed, verdict: null, diagnostic: { code: "offer_expired", action: "Check the advisor container.", stage: "start" }, turn_log: [{ ...ADVISOR_SESSION_DETAIL.turn_log[1]!, turn: 1, status: "abandoned", diagnostic: { code: "offer_expired" } }] }
    : undefined);
  await page.goto("/admin/advisor");
  await page.getByRole("button", { name: "Kai", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Kai" });
  await expect(sheet.getByText("Nobody answered.")).toBeVisible();
  await expect(sheet.getByText("Check the advisor container.")).toHaveCount(1);
  await expect(sheet.getByText(/did not start in time/)).toHaveCount(1);
  // What the server recorded is there for whoever needs it, each line once.
  await expect(sheet.getByText("code: offer_expired")).toBeHidden();
  await sheet.getByRole("button", { name: "Technical details" }).click();
  await expect(sheet.getByText("code: offer_expired")).toHaveCount(1);
  await expect(sheet.getByText("stage: start")).toBeVisible();
});

test("the failures in the verdict lead to their list", async ({ page }) => {
  const asked: string[] = [];
  await installFixtures(page);
  await page.route("**/admin/advisor/sessions*", (route) => { asked.push(new URL(route.request().url()).search); return route.fallback(); });
  await page.goto("/admin/advisor");
  await page.getByTestId("verdict").getByRole("link", { name: /failed/ }).click();
  await expect(page.getByRole("button", { name: "Failed", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => asked).toContain("?status=failed");
});

test("an outage is said once, and Retry asks again for everything that failed", async ({ page }) => {
  await installFixtures(page);
  const down = new Set(["health", "sessions"]);
  await page.route(/\/admin\/advisor\/(health|sessions)/, (route) => {
    const part = new URL(route.request().url()).pathname.split("/").at(-1)!;
    return down.has(part) ? route.fulfill({ status: 503, json: { message: "Database unavailable" } }) : route.fallback();
  });
  await page.goto("/admin/advisor");
  await expect(page.getByRole("alert")).toHaveText(/^\s*Could not load advisor sessions: Database unavailable\s*Retry\s*$/);
  // The sessions answer again, the health does not: only that is said now, beside the list.
  down.delete("sessions");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("table", { name: "Advisor sessions" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Could not check the advisor: Database unavailable");
  await expect(page.getByTestId("verdict")).toHaveCount(0);
  down.clear();
  await page.getByRole("button", { name: "Retry advisor health" }).click();
  await expect(page.getByTestId("verdict")).toContainText("Agents can ask");
  await expect(page.getByRole("alert")).toHaveCount(0);
});
