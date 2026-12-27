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
  // The notice is the whole story: nothing below it asks for designs.
  await expect(page.getByText("No design is under review")).toHaveCount(0);
});

test("a project that cannot be read says so once, under its tabs, and one Retry reads everything again", async ({ page }) => {
  let broken = true;
  await installFixtures(page);
  await page.route(new RegExp(`${BASE}/(summary|notes|files)$`), (route) =>
    broken ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", message: "The database did not answer in time." }) }) : route.fallback());
  await page.goto("/admin/projects");
  await page.getByRole("link", { name: "Fleet console", exact: true }).click();
  // The list already told the name, and the board has its own read.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Fleet console/);
  await expect(page.locator("[data-card]").first()).toBeVisible();
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("link", { name: "Documents" }).click();
  await expect(page.getByRole("alert")).toHaveText(/Could not load the project: The database did not answer in time\./);
  broken = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("button", { name: "Rollout note", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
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
  // Where nothing is open there is no column for it.
  await page.goto("/admin/projects?q=quiet");
  await expect(table.getByRole("link", { name: "Quiet one", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Open", exact: true })).toHaveCount(0);
});

test("a changelog that cannot be read offers nothing to search", async ({ page }) => {
  await installFixtures(page);
  await page.route(/\/admin\/project-changelog(\?|$)/, (route) => (route.request().headers().accept?.includes("application/json")
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", message: "The database did not answer in time." }) })
    : route.fallback()));
  await page.goto("/admin/project-changelog");
  await expect(page.getByRole("alert")).toContainText("Could not load the changelog");
  await expect(page.getByPlaceholder("Search changelog")).toHaveCount(0);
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

test("the raw event stream sits in the More menu, and is a tab only while it is open", async ({ page }) => {
  await installFixtures(page);
  await page.goto(`${BASE}/documents`);
  const tabs = page.getByRole("navigation", { name: "Project sections" });
  await expect(tabs.getByRole("link", { name: "Reports" })).toBeVisible();
  await expect(tabs.getByRole("link", { name: "Event log" })).toHaveCount(0);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Event log" }).click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(tabs.getByRole("link", { name: "Event log" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#project-section-heading")).toHaveText("Event log");
  await tabs.getByRole("link", { name: "Documents" }).click();
  await expect(tabs.getByRole("link", { name: "Event log" })).toHaveCount(0);
});

test("saving the project details sends the changed fields alone, and a field nobody touched follows an agent's change", async ({ page }) => {
  const times = { latest_seq: 4, created_at: "2026-08-01T08:00:00Z", updated_at: "2026-08-01T08:00:00Z" };
  let about: Record<string, unknown> = { title: "Fleet console", name: "Operations", description: "A shared workspace.", runbook: "docs/ops.md" };
  const sent: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === `${BASE}/about`) {
      sent.push(body);
      about = { ...about, ...(body as { about: Record<string, unknown> }).about };
      return { project: { slug: "fleet-console", ...times }, about };
    }
    if (path === BASE) return { project: { slug: "fleet-console", about, roster_markdown: "", counts: {}, ...times }, notes: [], todos: [], files: [], feedback: [], recent_changes: [] };
    return undefined;
  });
  await page.goto(`${BASE}/documents`);
  await page.getByRole("button", { name: "About", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Project details" });
  const title = dialog.getByRole("textbox", { name: "Title", exact: true });
  await title.fill("Fleet operations");
  // Saving the roster reads the project again, and an agent has rewritten the description by then.
  about = { ...about, description: "What the fleet runs on." };
  await dialog.getByRole("textbox", { name: "Roster", exact: true }).fill("- @ada: owner");
  await dialog.getByRole("button", { name: "Save roster" }).click();
  await expect(dialog.getByRole("textbox", { name: "Description" })).toHaveValue("What the fleet runs on.");
  await expect(title).toHaveValue("Fleet operations");
  await dialog.getByRole("button", { name: "Save project details" }).click();
  await expect.poll(() => sent).toEqual([{ about: { title: "Fleet operations" } }]);
  // An emptied field is taken out, not stored as an empty one.
  await dialog.getByRole("textbox", { name: "Short name" }).fill("");
  await dialog.getByRole("button", { name: "Save project details" }).click();
  await expect.poll(() => sent[1]).toEqual({ about: { name: null } });
});

test("a document saved by somebody else meanwhile is not written over: the text stays, and the operator chooses", async ({ page }) => {
  const at = "2026-08-01T08:00:00Z";
  const note = { id: 3, header: "Rollout note", body: "Review the runner first.", created_at: at, updated_at: at };
  const file = { id: 4, stored_name: "docs/rollout.md", description: null, mime_type: "text/markdown", content_encoding: "utf8", content: "# Rollout", content_sha256: "a1", size_bytes: 9, created_at: at, updated_at: at };
  await installFixtures(page, (path) => {
    if (path === `${BASE}/notes`) return { project: "fleet-console", notes: [note] };
    if (path === `${BASE}/files`) return { project: "fleet-console", files: [file] };
    if (path === `${BASE}/files/4`) return { project: "fleet-console", file };
    return undefined;
  });
  // The server stores a write only while the document is still as the write says it was read.
  const named: unknown[] = [];
  await page.route(`**${BASE}/notes/3`, (route) => {
    const sent = route.request().postDataJSON();
    named.push(sent.expected_updated_at);
    if (sent.expected_updated_at !== note.updated_at) return route.fulfill({ status: 409, json: { status: "error", code: "project_note_conflict", message: "The note changed since it was read", updated_at: note.updated_at } });
    Object.assign(note, { header: sent.header, body: sent.body, updated_at: "2026-08-01T09:00:00Z" });
    return route.fulfill({ json: { project: "fleet-console", note } });
  });
  await page.route(`**${BASE}/files`, (route) => {
    named.push(route.request().postDataJSON().expected_sha256);
    return route.fulfill({ status: 409, json: { status: "error", code: "project_file_conflict", message: "The file changed since it was read", content_sha256: file.content_sha256, updated_at: file.updated_at } });
  });
  await page.goto(`${BASE}/documents`);

  await page.getByRole("button", { name: "Rollout note", exact: true }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: "Edit note" }).click();
  const text = sheet.getByRole("textbox", { name: "Text" });
  await text.fill("What the operator writes.");
  Object.assign(note, { body: "What an agent wrote.", updated_at: "2026-08-01T08:30:00Z" });
  await sheet.getByRole("button", { name: "Save note" }).click();
  await expect(sheet.getByRole("alert")).toHaveText(/^Changed by someone else at .+ while you edited\.$/);
  await expect(text).toHaveValue("What the operator writes.");
  await sheet.getByRole("button", { name: "Keep mine" }).click();
  await sheet.getByRole("button", { name: "Save note" }).click();
  await expect(sheet.getByRole("button", { name: "Edit note" })).toBeVisible();
  await expect(sheet).toContainText("What the operator writes.");
  expect(named).toEqual([at, "2026-08-01T08:30:00Z"]);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "docs/rollout.md", exact: true }).click();
  await sheet.getByRole("button", { name: "Edit file" }).click();
  const content = sheet.getByRole("textbox", { name: "Content" });
  await content.fill("# Mine");
  Object.assign(file, { content: "# Theirs", content_sha256: "b2", updated_at: "2026-08-01T08:45:00Z" });
  await sheet.getByRole("button", { name: "Save file" }).click();
  await expect(sheet.getByRole("alert")).toContainText("Changed by someone else");
  await expect(content).toHaveValue("# Mine");
  await sheet.getByRole("button", { name: "Show their version" }).click();
  await expect(content).toHaveValue("# Theirs");
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await expect(sheet.getByText("Unsaved changes")).toHaveCount(0);
  expect(named.at(-1)).toBe("a1");
});

test("a file that is no text opens in its editor, and can be deleted there on a phone", async ({ page }) => {
  const file = { id: 4, stored_name: "build/app.bin", description: null, mime_type: "application/octet-stream", content_encoding: "base64", content: "YQ==", size_bytes: 1, updated_at: "2026-08-01T08:00:00Z" };
  await installFixtures(page, (path) => (path === `${BASE}/files` ? { project: "fleet-console", files: [file] } : path === `${BASE}/files/4` ? { project: "fleet-console", file } : undefined));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/documents?kind=files`);
  await page.getByRole("button", { name: "build/app.bin", exact: true }).click();
  await page.getByRole("dialog", { name: "Edit file" }).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Delete file?" })).toContainText("build/app.bin");
});
