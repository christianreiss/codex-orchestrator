/** The switch "Fleet admin" of Iris Chat and the card of a change it prepares (docs/chat.md, "Fleet admin"). */
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { installFixtures } from "./admin-fixtures";
import { action, answerMessage, CHAT_ID, chatServer, conversation, STATUS, userMessage } from "./chat-fixtures";

const status = { ...STATUS, fleet_admin: true };
const toggle = (page: Page) => page.getByRole("button", { name: "Fleet admin", exact: true });
const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const danger = action({
  kind: "admin_change", title: "Remove Grok from web01.example.org", detail: [], text: "", confirm: "Remove Grok from web01.example.org",
  change: {
    title: "Remove Grok from web01.example.org", target: { kind: "host", id: 8, name: "web01.example.org", label: "Host", href: "/hosts/8" },
    changes: [{ field: "engines", label: "Engines", before: "Claude and Grok", after: "Claude" }], consequences: ["web01.example.org stops offering Grok at its next synchronization."],
    risk: "danger", confirm_label: "Remove Grok from web01.example.org", confirm_text: "web01.example.org",
  },
});
const withCard = (card = danger) => ({ [CHAT_ID]: {
  documents: [], run: null, conversation: conversation(CHAT_ID, "Grok on web01", { fleet_admin: true }),
  messages: [userMessage("m1", null, "Take Grok off web01"), answerMessage("m2", "m1", [{ type: "text", text: "Prepared." }, { type: "action", action: card }])],
} });

test.beforeEach(async ({ page }) => { await installFixtures(page); });

test("belongs to one conversation, survives a reload and is off in a new one", async ({ page }) => {
  const server = await chatServer(page, { status });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("CLAWD-M0DE on")).toBeVisible();
  await expect.poll(() => server.calls.at(-1)).toMatchObject({ method: "PATCH", path: `/conversations/${CHAT_ID}`, body: { fleet_admin: true } });
  await page.reload();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await page.goto("/admin/chat");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
});

test("a new chat takes the switch along", async ({ page }) => {
  const server = await chatServer(page, { status });
  await page.goto("/admin/chat");
  await toggle(page).click();
  await field(page).fill("How full are the accounts?");
  await field(page).press("Enter");
  await expect(page).toHaveURL(/\/admin\/chat\/[0-9a-f-]{36}$/);
  expect(server.calls.find((call) => call.path === "/conversations")).toMatchObject({ body: { fleet_admin: true } });
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
});

test("is not there for a role without Chatty", async ({ page }) => {
  await chatServer(page);
  await page.goto("/admin/chat");
  await expect(field(page)).toBeVisible();
  await expect(toggle(page)).toHaveCount(0);
});

for (const [name, size] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`a dangerous change wants the name typed, ${name}`, async ({ page }) => {
    await page.setViewportSize(size);
    const server = await chatServer(page, { status, details: withCard() });
    await page.goto(`/admin/chat/${CHAT_ID}`);
    const card = page.getByRole("region", { name: danger.title });
    await expect(card).toContainText("Claude and Grok");
    const go = card.getByRole("button", { name: danger.confirm });
    await expect(go).toBeDisabled();
    expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze()).violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await card.getByRole("textbox").fill("web01.example.org");
    await go.click();
    await expect.poll(() => server.calls.at(-1)).toMatchObject({ path: "/actions/act-1/decision", body: { approve: true, confirm_text: "web01.example.org" } });
    await expect(go).toHaveCount(0);
  });
}

test("a declined change stays unchanged, and one that failed says why", async ({ page }) => {
  const server = await chatServer(page, { status, details: withCard() });
  await page.goto(`/admin/chat/${CHAT_ID}`);
  await page.getByRole("button", { name: "Not now" }).click();
  await expect.poll(() => server.calls.at(-1)).toMatchObject({ body: { approve: false } });
  await expect(page.getByText("You said not now, so nothing was changed.")).toBeVisible();
  server.details = withCard({ ...danger, state: "failed", result: "Outcome unknown. Look at web01.example.org before you try again." });
  await page.reload();
  await expect(page.getByText("Outcome unknown. Look at web01.example.org before you try again.")).toBeVisible();
});
