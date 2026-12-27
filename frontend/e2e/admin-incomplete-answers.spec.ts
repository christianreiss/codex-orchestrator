import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

// A section whose answer lacks a field it reads shows its own error or empty
// state; it never throws and takes the page down. Each case answers `{}` for
// the section's path and serves every other path from the shared fixtures.

const CONVERSATION = "11111111-1111-4111-8111-111111111111";

async function incomplete(page: Page, paths: readonly string[]): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await installFixtures(page, (pathname) => (paths.some((path) => pathname.startsWith(path)) ? {} : undefined));
  return errors;
}

const cases: Array<{ name: string; paths: string[]; url: string; heading: string; message: RegExp }> = [
  { name: "connection graph", paths: ["/admin/topology"], url: "/admin/agents?view=graph", heading: "Agents", message: /topology.*missing/i },
  { name: "model tiers", paths: ["/admin/model-tiers"], url: "/admin/settings?group=agents#model-tiers", heading: "Agent settings", message: /model tiers.*missing/i },
  { name: "speech input", paths: ["/admin/speech-input"], url: "/admin/settings?group=terminal#speech-input", heading: "Terminal", message: /speech input.*missing/i },
  { name: "communicator API level", paths: ["/admin/communicator/api-version"], url: "/admin/settings?group=rollout#host-agent-levels", heading: "Updates", message: /communicator API level.*missing/i },
  { name: "server retention", paths: ["/admin/server-retention"], url: "/admin/settings#retention", heading: "Retention", message: /server retention.*missing/i },
  { name: "host daemons in the host list", paths: ["/admin/host-daemons"], url: "/admin/hosts", heading: "Hosts", message: /console\.example\.test/ },
  { name: "delivery log", paths: ["/admin/agent-messaging/messages"], url: `/admin/agent-messaging?view=deliveries&conversation_id=${CONVERSATION}`, heading: "Messaging", message: /messages.*missing/i },
];

for (const c of cases) {
  test(`an incomplete answer leaves the page standing: ${c.name}`, async ({ page }) => {
    const errors = await incomplete(page, c.paths);
    await page.goto(c.url);
    await expect(page.getByRole("heading", { name: c.heading, level: 1, exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(c.message).first()).toBeVisible();
    await expect(page.getByText("Page unavailable")).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("an incomplete transcript leaves the conversation open", async ({ page }) => {
  const errors = await incomplete(page, ["/admin/agent-messaging/messages/read"]);
  await page.goto("/admin/agent-messaging");
  await expect(page.getByRole("heading", { name: "Messaging", level: 1, exact: true })).toBeVisible({ timeout: 15_000 });
  await page.locator("table tbody button").first().click();
  await expect(page.getByText(/messages.*missing/i).first()).toBeVisible();
  await expect(page.getByText("Page unavailable")).toHaveCount(0);
  expect(errors).toEqual([]);
});
