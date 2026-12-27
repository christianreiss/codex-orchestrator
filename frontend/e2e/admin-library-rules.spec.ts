import { expect, test } from "@playwright/test";
import { CAPABILITIES } from "../src/lib/auth/capabilities";
import { fixture, installFixtures, user } from "./admin-fixtures";

// The agent-rules page and the Library lists/editors: what is served while
// locked, which controls stay in every generation mode, what a deleted
// document offers, and what a read-only role sees.

const lockedAgents = (extra: Record<string, unknown> = {}) => ({
  ...fixture("/admin/agents"),
  mode: "locked",
  served_id: 54,
  active_id: 55,
  latest_id: 55,
  versions: [
    { id: 55, updated_at: "2026-08-02T08:00:00Z", size_bytes: 84, sha256: "a".repeat(64), is_latest: true, is_served: false },
    { id: 54, updated_at: "2026-08-01T08:00:00Z", size_bytes: 80, sha256: "b".repeat(64), is_latest: false, is_served: true },
  ],
  ...extra,
});

test("a locked fleet offers Serve latest, and a save while locked says hosts still get the locked version", async ({ page }) => {
  let mode: "locked" | "latest" = "locked";
  const serves: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/agents") return mode === "locked" ? lockedAgents() : { ...lockedAgents(), mode, served_id: 55 };
    if (path === "/admin/agents/store") return { status: "created", version_id: 56, sha256: "c".repeat(64) };
    if (path === "/admin/agents/serve") {
      serves.push(body);
      mode = "latest";
      return { ...lockedAgents(), mode, served_id: 56 };
    }
  });
  await page.goto("/admin/library/agent-rules");
  const lock = page.getByRole("status").filter({ hasText: "Hosts are locked to version #54" });
  await expect(lock.getByRole("button", { name: "Serve latest", exact: true })).toBeVisible({ timeout: 15_000 });

  await page.locator("#agents-custom-instructions").fill("Prefer small diffs.");
  await page.getByRole("button", { name: "Save agent rules", exact: true }).click();
  // Before the fix this toasted "Stored version #56" and left nothing behind.
  const note = page.getByRole("status").filter({ hasText: "Saved as #56. Hosts still get #54 (locked)." });
  await expect(note).toBeVisible();

  await note.getByRole("button", { name: "Serve latest", exact: true }).click();
  await expect.poll(() => serves).toEqual([{ mode: "latest", version_id: null }]);
  await expect(note).toHaveCount(0);
  await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Hosts get the latest version.")).toBeVisible();
});

test("the posture controls stay on the page in Manual mode, and the root-clamp hosts link to their pages", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/agents") return { ...fixture(path), generation_mode: "manual" };
    if (path === "/admin/agent-policy-profiles") {
      const base = fixture(path) as { profiles: Array<Record<string, unknown>> };
      return {
        ...base,
        profiles: base.profiles.map((profile) => ({ ...profile, claude_permission_mode: "bypassPermissions" })),
        root_hosts: ["web01.example.org"],
        root_host_refs: [{ id: 7, fqdn: "web01.example.org" }],
      };
    }
  });
  await page.goto("/admin/library/agent-rules");
  await expect(page.getByRole("heading", { name: "Hand-written Markdown" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "How agents behave" })).toBeVisible();
  await expect(page.getByRole("link", { name: "web01.example.org" })).toHaveAttribute("href", /\/hosts\/7$/);
});

test("switching the generation mode with unsaved edits asks first, in a dialog that names the fleet-wide change", async ({ page }) => {
  const modes: unknown[] = [];
  await installFixtures(page, (path, body) => {
    if (path === "/admin/agents-generation-mode" && body) { modes.push(body); return { status: "ok", mode: "off", modes: ["managed", "manual", "off"] }; }
  });
  await page.goto("/admin/library/agent-rules");
  await page.locator("#agents-custom-instructions").fill("Edited but not saved.");
  await page.getByText("Document generation mode").click();
  await page.getByRole("button", { name: "Disabled", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Switch the whole fleet to Disabled?" });
  await expect(dialog).toContainText("whole fleet at once");
  expect(modes).toEqual([]);
  await dialog.getByRole("button", { name: "Switch to Disabled", exact: true }).click();
  await expect.poll(() => modes).toHaveLength(1);
});

test("History says Versions to keep and what 0 does", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/library/agent-rules");
  await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  await expect(page.getByLabel("Versions to keep")).toBeVisible();
  await expect(page.getByText("0 keeps every version.")).toBeVisible();
});

test("a deleted skill shows deleted and offers Restore instead of Delete", async ({ page }) => {
  const stores: Array<Record<string, unknown>> = [];
  const detail = { slug: "old-skill", display_name: "Old skill", description: "Gone", manifest: "# Old\n", sha256: "d".repeat(64), deleted_at: "2026-08-01T08:00:00Z", status: "ok" };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/skills/old-skill") return detail;
    if (path === "/admin/skills/store") { stores.push(body as Record<string, unknown>); return { status: "updated", slug: "old-skill", sha256: "d".repeat(64) }; }
    if (path === "/admin/skills") return { skills: [detail, { slug: "live", display_name: "Live", description: "Fine", status: "ok" }] };
  });
  await page.goto("/admin/library/skills/old-skill");
  await expect(page.getByRole("heading", { name: "Old skill", level: 1 })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/^Deleted /)).toBeVisible();
  // Nothing to save, to write or to delete: it is read until it is restored.
  await expect(page.getByRole("button", { name: "Save skill", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "More for this skill", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Rendered Markdown preview" })).toContainText("Old");
  await page.getByRole("button", { name: "Restore skill", exact: true }).click();
  await expect.poll(() => stores).toHaveLength(1);
  expect(stores[0]).toMatchObject({ slug: "old-skill", manifest: "# Old\n" });
});

test("the list has a Source column and shows no chip on a healthy row", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/skills") return { skills: [
      { slug: "live", display_name: "Live", description: "Fine", status: "ok" },
      { slug: "gone", display_name: "Gone", description: "Deleted", deleted_at: "2026-08-01T08:00:00Z" },
    ] };
  });
  await page.goto("/admin/library");
  await expect(page.getByRole("columnheader", { name: /Source/ })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("columnheader", { name: /Status/ })).toHaveCount(0);
  await expect(page.getByText("active", { exact: true })).toHaveCount(0);
  // Deleted documents are hidden and not counted until the filter brings them back.
  await expect(page.getByRole("row")).toHaveCount(2); // the head and the live skill
  await expect(page.getByText(/^Deleted/)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Gone" })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Search skills" }).fill("live");
  await expect(page.getByText("1 of 1", { exact: true })).toBeVisible();
});

test("the Deleted skills filter brings them back with a Restore action, named apart from the live ones", async ({ page }) => {
  const stores: Array<Record<string, unknown>> = [];
  const gone = { slug: "gone", display_name: "Gone", description: "Deleted", manifest: "# Gone\n", deleted_at: "2026-08-01T08:00:00Z" };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/skills/gone") return { ...gone, sha256: "d".repeat(64), status: "ok" };
    if (path === "/admin/skills/store") { stores.push(body as Record<string, unknown>); return { status: "updated", slug: "gone", sha256: "d".repeat(64) }; }
    if (path === "/admin/skills") return { skills: [{ slug: "live", display_name: "Live", description: "Fine", status: "ok" }, gone] };
  });
  await page.goto("/admin/library");
  await expect(page.getByRole("link", { name: "Live" })).toBeVisible({ timeout: 15_000 });
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("checkbox", { name: /^Deleted skills/ }).click();
  await page.keyboard.press("Escape");
  const deleted = page.getByRole("row").filter({ has: page.getByRole("link", { name: "Gone" }) });
  await expect(deleted).toContainText(/Deleted \w/);
  await expect(page.getByRole("row").filter({ has: page.getByRole("link", { name: "Live" }) })).not.toContainText("Deleted");
  await deleted.hover();
  await deleted.getByRole("button", { name: "Restore skill Gone", exact: true }).click();
  await expect.poll(() => stores).toHaveLength(1);
  expect(stores[0]).toMatchObject({ slug: "gone", manifest: "# Gone\n" });
});

test("the breadcrumb calls the type Reply styles", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/claude/output-styles/concise") return { slug: "concise", display_name: "Concise", description: "Short", body: "Be brief.", sha256: "e".repeat(64), frontmatter: {} };
  });
  await page.goto("/admin/library/output-styles/concise");
  await expect(page.getByRole("navigation", { name: /breadcrumb/i }).getByText("Reply styles")).toBeVisible({ timeout: 15_000 });
});

test("a link opens the sheet for a new document once, and never for a role that may not create one", async ({ page }) => {
  let readOnly = false;
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status" && readOnly) {
      return { authenticated: true, enforced: true, user: { ...user, roles: ["viewer"] }, roles: ["viewer"], capabilities: CAPABILITIES.filter((capability) => capability.endsWith(".read")) };
    }
  });
  for (const [type, name] of [["skills", "New skill"], ["memories", "New memory"]]) {
    await page.goto(`/admin/library?type=${type}&dialog=new`);
    const sheet = page.getByRole("dialog", { name, exact: true });
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(new RegExp(`/admin/library\\?type=${type}$`));
    await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(sheet).toHaveCount(0);
  }
  readOnly = true;
  await page.goto("/admin/library?type=skills&dialog=new");
  await expect(page.getByText("Read only. Creating a skill needs content.manage.", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(/\/admin\/library\?type=skills$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a role without content.manage sees the write controls disabled", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/auth/status") {
      return { authenticated: true, enforced: true, user: { ...user, roles: ["viewer"] }, roles: ["viewer"], capabilities: CAPABILITIES.filter((capability) => capability.endsWith(".read")) };
    }
  });
  await page.goto("/admin/library/agent-rules");
  const save = page.getByRole("button", { name: "Save agent rules", exact: true });
  await expect(save).toBeDisabled({ timeout: 15_000 });
  await expect(page.getByText("Read only. Changes need content.manage.")).toBeVisible();
  await page.goto("/admin/library");
  await expect(page.getByRole("button", { name: "New skill" })).toHaveCount(0);
});
