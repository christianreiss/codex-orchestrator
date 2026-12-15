import { fixture, installFixtures } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";
import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/** A host's cxx self-update as LiveSteps on the host detail and list (DESIGN.md, LIVE-1). */

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const SHOTS = process.env.SHOTS_DIR;
const SCHEME = process.env.SHOTS_SCHEME === "dark" ? "dark" : "light";
test.use({ colorScheme: SCHEME });

type Update = Record<string, unknown> | null | undefined;
const update = (o: Record<string, unknown>) => ({
  attempt_id: "a1", target_version: "1.2.0", from_version: "1.1.0", status: "started",
  reached: { started: ago(3), downloaded: null, verified: null, swapped: null },
  failed_after: null, reason: null, started_at: ago(3), updated_at: ago(3), stalled: false, ...o,
});

async function open(page: Page, cxx: { value: Update }) {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const host: Record<string, unknown> = { ...detail.host };
  const withUpdate = () => ({ ...host, ...(cxx.value === undefined ? {} : { cxx_update: cxx.value }) });
  await installFixtures(page, (path) => {
    if (path === "/admin/hosts/1/detail") return { ...detail, host: withUpdate() };
    if (path === "/admin/hosts") return { hosts: [withUpdate()] };
  });
  const emit = await installOwnerUpdates(page);
  await page.goto("/admin/hosts/1");
  return { emit, steps: page.getByRole("list", { name: /^cxx update on / }) };
}

test("an update in flight shows the step it is on and moves when the host reports", async ({ page }) => {
  const cxx = { value: update({}) as Update };
  const { emit, steps } = await open(page, cxx);
  const items = steps.getByRole("listitem");
  await expect(items).toHaveCount(5);
  await expect(items.nth(0)).toContainText(/Started\s*\(done\)/);
  await expect(items.nth(1)).toHaveAttribute("aria-current", "step");
  await expect(items.nth(1)).toContainText(/Downloaded\s*\(in progress\)/);
  await expect(items.nth(4)).toContainText(/Running 1\.2\.0\s*\(pending\)/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/inflight-${SCHEME}.png`, fullPage: true });

  cxx.value = update({ status: "verified", reached: { started: ago(3), downloaded: ago(2), verified: ago(1), swapped: null } });
  await emit("host.cxx_update", { id: 1 });
  await expect(items.nth(3)).toHaveAttribute("aria-current", "step");
  await expect(page.locator('ol[aria-label^="cxx update on"] + p[aria-live="polite"]')).toHaveText("Downloaded: done. Verified: done. Installed: in progress.");
});

test("a finished update is one calm line, not a list", async ({ page }) => {
  const swapped = { started: ago(5), downloaded: ago(4), verified: ago(3), swapped: ago(2) };
  await open(page, { value: update({ status: "running", reached: swapped }) });
  const done = page.getByTestId("host-update-done");
  await expect(done).toContainText("Updated to cxx 1.2.0");
  await expect(page.getByRole("list", { name: /^cxx update on / })).toHaveCount(0);
  await expect(page.getByTestId("host-update-steps")).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/done-${SCHEME}.png`, fullPage: true });
});

test("a failed update names the step and the reason, and is the only one that warns", async ({ page }) => {
  const cxx = update({ status: "failed", failed_after: "downloaded", reason: "sha256 mismatch: got aaaa, expected bbbb", updated_at: ago(1),
    reached: { started: ago(3), downloaded: ago(2), verified: null, swapped: null } });
  const { steps } = await open(page, { value: cxx });
  const failed = steps.getByRole("listitem").nth(2);
  await expect(failed).toContainText(/Verified\s*\(failed\)/);
  await expect(failed).toContainText("sha256 mismatch");
  await expect(steps.getByRole("listitem").nth(3)).toContainText(/\(skipped\)/);
  const results = await new AxeBuilder({ page }).include('[data-testid="host-update-steps"]').analyze();
  expect(results.violations).toEqual([]);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/failed-${SCHEME}.png`, fullPage: true });
});

test("a host whose cxx never reported shows no steps at all", async ({ page }) => {
  for (const value of [null, undefined]) {
    await open(page, { value });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByTestId("host-update-steps")).toHaveCount(0);
    await expect(page.getByTestId("host-update-done")).toHaveCount(0);
  }
});

test("the host list shows a compact row only for an update that runs or failed", async ({ page }) => {
  const detail = fixture("/admin/hosts/1/detail") as { host: Record<string, unknown> };
  const list = fixture("/admin/hosts") as { hosts: Array<Record<string, unknown>> };
  const run = async (u: Update) => {
    await installFixtures(page, (path) => {
      if (path === "/admin/hosts") return { hosts: list.hosts.map((h, i) => (i === 0 ? { ...h, cxx_update: u } : h)) };
      void detail;
    });
    await page.goto("/admin/hosts");
  };
  await run(update({}));
  await expect(page.getByTestId("host-update-steps").first()).toBeVisible();
  await run(update({ status: "running", reached: { started: ago(5), downloaded: ago(4), verified: ago(3), swapped: ago(2) } }));
  await expect(page.getByRole("link").first()).toBeVisible();
  await expect(page.getByTestId("host-update-steps")).toHaveCount(0);
  await expect(page.getByTestId("host-update-done")).toHaveCount(0);
});
