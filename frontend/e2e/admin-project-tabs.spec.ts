import { expect, test } from "@playwright/test";
import { installFixtures } from "./admin-fixtures";

// Project pages: tab badges, module-off notices, in-place Details, quiet board marks.

const BASE = "/admin/projects/fleet-console";
const run = { run_id: "r1", seq: 1, mode: "quick", status: "failed", exit_code: 1, findings: 2, counts: { P0: 1, P1: 1, P2: 0 }, errors: 1, verdict: null, slop_version: "1.0", error: "scanner crashed", created_at: "2026-08-01T08:00:00Z", completed_at: null };
const job = (id: string, title: string) => ({ job_id: `${id}-0000-0000`, title, status: "open", description_rev: 1, has_description: false, runs: 1, created_by: "agent", created_at: "2026-08-01T08:00:00Z", updated_at: "2026-08-01T08:00:00Z", last_activity_at: "2026-08-01T08:00:00Z", expires_at: "2026-08-02T08:00:00Z", files: 1, revisions: 1, latest_run: run });

test("only open bugs, issues and features earn a tab count; Board and Documents carry none", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === `${BASE}/summary`) {
      // Three reports are open, but one is a note: only the bug and the feature need a decision (D-16).
      return { project: { slug: "fleet-console", about: { title: "Fleet console" }, latest_seq: 4, created_at: "2026-08-01T08:00:00Z", updated_at: "2026-08-01T08:00:00Z", counts: { notes: 2, open_todos: 5, done_todos: 1, files: 3, feedback: 3, open_reports: 2 }, feedback_by_type: { bug: 1, feature: 1, note: 1, status_open: 3 } } };
    }
    return undefined;
  });
  await page.goto(`${BASE}/documents`);
  const tabs = page.getByRole("navigation", { name: "Project sections" });
  await expect(tabs.getByRole("link", { name: /^Reports/ })).toContainText("2");
  await expect(tabs.getByRole("link", { name: /^Reports/ })).not.toContainText("3");
  await expect(tabs.getByRole("link", { name: /^Board/ })).toHaveText("Board");
  await expect(tabs.getByRole("link", { name: /^Documents/ })).toHaveText("Documents");
  // The selected tab names the section; the repeated heading is for screen readers only.
  await expect(page.locator("#project-section-heading")).toHaveClass(/sr-only/);
});

test("the Reports toolbar counts open reports by the tab's rule: a note is no report to decide (D-16)", async ({ page }) => {
  const report = (id: string, type: string, title: string) => ({ id, type, title, body: "", status: "open", created_at: "2026-08-01T08:00:00Z" });
  await installFixtures(page, (path) => (path === `${BASE}/feedback` ? { feedback: [report("r1", "bug", "Runner label is stale"), report("r2", "note", "Rollout went fine")] } : undefined));
  await page.goto(`${BASE}/reports`);
  // The page opens on what needs a decision: the same number as on the tab, and exactly those rows.
  const views = page.getByRole("group", { name: "Show reports" });
  await expect(views.getByRole("button", { name: "Open 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  const reports = page.getByRole("list", { name: "Reports" });
  await expect(reports.getByRole("listitem")).toHaveCount(1);
  await expect(reports).toContainText("Runner label is stale");
  // The note is no report to decide, but nothing hides it: All lists it, and so does asking for notes.
  await views.getByRole("button", { name: "All", exact: true }).click();
  await expect(reports.getByRole("listitem")).toHaveCount(2);
  await page.goto(`${BASE}/reports?type=note`);
  await expect(reports).toContainText("Rollout went fine");
});

test("a switched-off module says so on its tab", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/slop-jobs/state") return { enabled: false, jobs: 0, updated_at: null };
    if (path === `${BASE}/slop-jobs`) return { project: "fleet-console", idle_hours: 24, jobs: [] };
    return undefined;
  });
  await page.goto(`${BASE}/slop`);
  const notice = page.getByRole("status").filter({ hasText: "Design review is off" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Agents cannot create review jobs");
  await notice.getByRole("button", { name: "Project settings" }).click();
  await expect(page.getByRole("dialog", { name: "Project settings" })).toBeVisible();
});

test("a module that is on shows no notice", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/slop-jobs/state") return { enabled: true, jobs: 0, updated_at: null };
    if (path === `${BASE}/slop-jobs`) return { project: "fleet-console", idle_hours: 24, jobs: [] };
    return undefined;
  });
  await page.goto(`${BASE}/slop`);
  await expect(page.getByText("No design is under review")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: /is off/ })).toHaveCount(0);
});

test("design review details open under their own row, severities are text and Expires is gone", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/slop-jobs/state") return { enabled: true, jobs: 2, updated_at: null };
    if (path === `${BASE}/slop-jobs`) return { project: "fleet-console", idle_hours: 24, jobs: [job("aaaa1111", "First job"), job("bbbb2222", "Second job")] };
    if (path.startsWith(`${BASE}/slop-jobs/`)) return { job: { ...job("aaaa1111", "First job"), description: "Check the header" }, files: [], runs: [{ ...run, report: { findings: [{ id: "f1", priority: "P0", location: "a.svelte:1", rule: "R1", kind: "layout", message: "Too wide", remedy: "Narrow it" }], errors: ["one file skipped"], coverage: [] } }] };
    return undefined;
  });
  await page.goto(`${BASE}/slop`);
  const reviews = page.getByRole("list", { name: "Design reviews" });
  await expect(reviews).toContainText("First job");
  await expect(page.getByText(/expires/i)).toHaveCount(0);
  await page.getByRole("button", { name: "Details of First job" }).click();
  // The detail sits under its own row, before the second job, not below the whole list.
  await expect(page.getByText("Check the header")).toBeVisible();
  const order = await reviews.innerText();
  expect(order.indexOf("Check the header")).toBeGreaterThan(order.indexOf("First job"));
  expect(order.indexOf("Check the header")).toBeLessThan(order.indexOf("Second job"));
  const severity = page.getByText("P0", { exact: true }).last();
  await expect(severity).toBeVisible();
  await expect(severity).not.toHaveClass(/danger|destructive/);
});

test("the Projects list counts open reports per project, only above zero, linking to its Reports tab", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/projects"
    ? { projects: [
        { slug: "fleet-console", title: "Fleet console", description: "", updated_at: "2026-08-01T08:00:00Z", latest_seq: 4, open_reports: 2 },
        { slug: "quiet-one", title: "Quiet one", description: "", updated_at: "2026-08-01T07:00:00Z", latest_seq: 1, open_reports: 0 },
      ] }
    : undefined));
  await page.goto("/admin/projects");
  const table = page.getByRole("table", { name: "Projects" });
  await expect(table.getByRole("columnheader", { name: "Open", exact: true })).toBeVisible();
  const count = table.getByRole("link", { name: "2 open reports in Fleet console", exact: true });
  await expect(count).toHaveText("2 reports");
  await expect(table.getByRole("row").filter({ hasText: "Quiet one" }).getByRole("link", { name: /open report/ })).toHaveCount(0);
  await count.click();
  await expect(page).toHaveURL(/\/admin\/projects\/fleet-console\/reports$/);
});

test("the Projects list is not dimmed when coordination is off; it says so", async ({ page }) => {
  await installFixtures(page, (path) => (path === "/admin/projects/state" ? { enabled: false } : undefined));
  await page.goto("/admin/projects");
  await expect(page.getByRole("status").filter({ hasText: "Project coordination is off" })).toBeVisible();
  await expect(page.locator(".opacity-60").filter({ hasText: "Fleet console" })).toHaveCount(0);
});

test("the sort offers recency and name, not an all-time event count", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/projects");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const order = page.getByRole("radiogroup", { name: "Order" });
  await expect(order.getByRole("radio")).toHaveCount(2);
  await expect(order.getByRole("radio", { name: "Recently updated" })).toBeChecked();
  await expect(order.getByRole("radio", { name: "Name" })).toBeVisible();
});

test("project reports: an open report is louder than an acknowledged one", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === `${BASE}/feedback`) {
      return { project: "fleet-console", feedback: [
        { id: 1, type: "bug", status: "open", title: "Open one", body: "b", created_at: "2026-08-01T08:00:00Z" },
        { id: 2, type: "bug", status: "acknowledged", title: "Taken one", body: "b", created_at: "2026-08-01T08:00:00Z" },
      ] };
    }
    return undefined;
  });
  // Every report in one list says where it stands.
  await page.goto(`${BASE}/reports?status=`);
  const cls = async (title: string, status: string) => (await page.getByRole("listitem").filter({ hasText: title }).getByText(status, { exact: true }).first().getAttribute("class")) ?? "";
  const open = await cls("Open one", "Open");
  const taken = await cls("Taken one", "Acknowledged");
  expect(open).toMatch(/font-medium/);
  expect(open).not.toBe(taken);
  expect(taken).not.toMatch(/bg-primary(?!\/)/);
});

test("the raw event stream is not a tab: it sits in the More menu as Event log", async ({ page }) => {
  await installFixtures(page);
  await page.goto(`${BASE}/documents`);
  await expect(page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Activity" })).toHaveCount(0);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Event log" }).click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(page.locator("#project-section-heading")).toHaveText("Event log");
});
