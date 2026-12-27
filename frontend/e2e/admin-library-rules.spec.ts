import { expect, test, type Page } from "@playwright/test";
import { CAPABILITIES } from "../src/lib/auth/capabilities";
import { answerDraft, BUILDER_STATE, fixture, installFixtures, user } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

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
  await page.getByRole("button", { name: "Off", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Switch the whole fleet to Off?" });
  await expect(dialog).toContainText("whole fleet at once");
  expect(modes).toEqual([]);
  await dialog.getByRole("button", { name: "Switch to Off", exact: true }).click();
  await expect.poll(() => modes).toHaveLength(1);
});

test("History says Versions to keep and what 0 does", async ({ page }) => {
  await installFixtures(page);
  await page.goto("/admin/library/agent-rules");
  await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  await expect(page.getByLabel("Versions to keep")).toBeVisible();
  await expect(page.getByText("0 keeps every version.")).toBeVisible();
});

test("keeping fewer versions asks once and names how many go for good", async ({ page }) => {
  const limits: unknown[] = [];
  // The list holds the newest ones only; the count comes from the server.
  let rules: Record<string, unknown> = lockedAgents({ backup_limit: 0, prunable_count: 300 });
  await installFixtures(page, (path, body) => {
    if (path === "/admin/agents") return rules;
    if (path !== "/admin/agents/retention") return undefined;
    limits.push(body);
    rules = { ...rules, backup_limit: 20, prunable_count: 20 };
    return rules;
  });
  await page.goto("/admin/library/agent-rules");
  await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "History & publishing" });
  await sheet.getByLabel("Versions to keep").fill("20");
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
  const question = page.getByRole("dialog", { name: "Delete the 280 oldest versions?" });
  await expect(question).toContainText("The newest 20 stay, and what hosts are locked to. This cannot be undone.");
  expect(limits).toEqual([]);
  await question.getByRole("button", { name: "Delete 280 versions", exact: true }).click();
  await expect(question).toHaveCount(0);
  expect(limits).toEqual([{ backup_limit: 20 }]);
});

test("an earlier version can be read as Markdown", async ({ page }) => {
  await installFixtures(page, (path) => {
    if (path === "/admin/agents") return lockedAgents();
    if (path === "/admin/agents/versions/54") return { id: 54, content: "# Rules\n\n- **Verify**\n", sha256: "b".repeat(64), size_bytes: 80, updated_at: "2026-08-01T08:00:00Z" };
  });
  await page.goto("/admin/library/agent-rules");
  await page.getByRole("button", { name: "History & publishing", exact: true }).click();
  await page.getByRole("list", { name: "Versions" }).getByRole("button", { name: /^#54/ }).click();
  const version = page.getByRole("dialog", { name: "Version #54" });
  await version.getByRole("button", { name: "Markdown", exact: true }).click();
  await expect(version.getByLabel("Version as Markdown")).toHaveValue("# Rules\n\n- **Verify**\n");
});

test("while hosts are locked the editor holds the newest version and names the one they get", async ({ page }) => {
  const newest = { id: 55, content: "# Newest\n", sha256: "a".repeat(64), size_bytes: 84, updated_at: "2026-08-02T08:00:00Z", builder_state: { ...BUILDER_STATE, custom_instructions: "The newest words." } };
  await installFixtures(page, (path) => (path === "/admin/agents" ? lockedAgents({ revision: "55", newest }) : undefined));
  await page.goto("/admin/library/agent-rules");
  await expect(page.locator("#agents-custom-instructions")).toHaveValue("The newest words.", { timeout: 15_000 });
  await page.getByRole("button", { name: "About this document" }).click();
  await expect(page.getByText(/^#55, /)).toBeVisible();
  await expect(page.getByText("always #54", { exact: true })).toBeVisible();
});

test("rules stored elsewhere never replace a draft: the operator picks one", async ({ page }) => {
  const stores: unknown[] = [];
  let stored = { id: 55, words: "As it was." };
  await installFixtures(page, (path, body) => {
    if (path === "/admin/agents") return { ...fixture(path), served_id: stored.id, active_id: stored.id, latest_id: stored.id, revision: String(stored.id), builder_state: { ...BUILDER_STATE, custom_instructions: stored.words } };
    if (path !== "/admin/agents/store") return undefined;
    stores.push(body);
    stored = { id: 58, words: "Mine." };
    return { status: "created", version_id: 58, sha256: "c".repeat(64) };
  });
  const changed = await installOwnerUpdates(page);
  await page.goto("/admin/library/agent-rules");
  const words = page.locator("#agents-custom-instructions");
  await expect(words).toHaveValue("As it was.", { timeout: 15_000 });
  stored = { id: 56, words: "Theirs." };
  await changed("agents.stored");
  await expect(words).toHaveValue("Theirs.");

  await words.fill("Mine.");
  stored = { id: 57, words: "Theirs again." };
  await changed("agents.stored");
  const conflict = page.getByRole("alert").filter({ hasText: "These rules changed elsewhere while you edited" });
  await expect(conflict).toBeVisible();
  await expect(words).toHaveValue("Mine.");
  const save = page.getByRole("button", { name: "Save agent rules", exact: true });
  await expect(save).toBeDisabled();
  await conflict.getByRole("button", { name: "Keep mine", exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await save.click();
  await expect.poll(() => stores).toHaveLength(1);
  expect(stores[0]).toMatchObject({ expected_revision: "57", composition: { custom_instructions: "Mine." } });
});

/** One skill as the server keeps it: a save that names an older revision is refused. */
async function oneSkill(page: Page) {
  let skill = { slug: "review", display_name: "Review", description: "Read the diff", manifest: "# Review\n", sha256: "a".repeat(64), revision: "r1", deleted_at: null, status: "ok" };
  let failing = false;
  const stores: Array<Record<string, unknown>> = [];
  await installFixtures(page, (path) => (path === "/admin/skills/review" ? skill : undefined));
  await page.route("**/admin/skills/review", (route) => (failing ? route.fulfill({ status: 500, json: { status: "error", message: "The database did not answer in time." } }) : route.fallback()));
  await page.route("**/admin/skills/store", (route) => {
    const body = route.request().postDataJSON() as Record<string, string>;
    stores.push(body);
    if (body.expected_revision !== skill.revision) return route.fulfill({ status: 409, json: { status: "error", message: "The document changed since it was read", code: "revision_conflict" } });
    skill = { ...skill, display_name: body.display_name!, revision: "saved" };
    return route.fulfill({ json: { status: "updated", slug: skill.slug, sha256: skill.sha256, revision: skill.revision } });
  });
  const name = page.getByLabel("Name", { exact: true });
  return {
    name, stores,
    open: async () => {
      await page.goto("/admin/library/skills/review");
      await expect(name).toHaveValue("Review", { timeout: 15_000 });
    },
    save: page.getByRole("button", { name: "Save skill", exact: true }),
    conflict: page.getByRole("alert").filter({ hasText: "This skill changed elsewhere while you edited" }),
    store: (display_name: string, revision: string) => { skill = { ...skill, display_name, revision }; },
    fail: () => { failing = true; },
  };
}

test("a skill stored elsewhere never replaces a draft: theirs can be looked at, and the own words come back", async ({ page }) => {
  const { name, stores, open, save, conflict, store } = await oneSkill(page);
  const changed = await installOwnerUpdates(page);
  await open();
  store("Review twice", "r2");
  await changed("skill.updated");
  await expect(name).toHaveValue("Review twice");

  await name.fill("My review");
  store("Their review", "r3");
  await changed("skill.updated");
  await expect(conflict).toBeVisible();
  await expect(name).toHaveValue("My review");
  await expect(save).toBeDisabled();
  await conflict.getByRole("button", { name: "Show their version", exact: true }).click();
  await expect(name).toHaveValue("Their review");
  await page.getByRole("button", { name: "Back to mine", exact: true }).click();
  await expect(name).toHaveValue("My review");
  await save.click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(stores).toMatchObject([{ slug: "review", display_name: "My review", manifest: "# Review\n", expected_revision: "r3" }]);
});

test("a save that came too late keeps the draft and asks which one counts", async ({ page }) => {
  const { name, stores, open, save, conflict, store } = await oneSkill(page);
  await open();
  await name.fill("My review");
  store("Their review", "r2");
  await save.click();
  await expect(conflict).toBeVisible();
  await expect(name).toHaveValue("My review");
  await expect(page.getByText("The document changed since it was read")).toHaveCount(0);
  await conflict.getByRole("button", { name: "Keep mine", exact: true }).click();
  await save.click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(stores.map((body) => body.expected_revision)).toEqual(["r1", "r2"]);
});

test("a skill that cannot be read again stays on the page with its draft", async ({ page }) => {
  const { name, open, fail } = await oneSkill(page);
  const changed = await installOwnerUpdates(page);
  await open();
  await name.fill("My review");
  fail();
  await changed("skill.updated");
  await expect(page.getByText("Could not refresh this skill: The database did not answer in time.")).toBeVisible({ timeout: 15_000 });
  await expect(name).toHaveValue("My review");
});

test("a new skill cannot take a name that is in use, and is not dropped without a question", async ({ page }) => {
  const stores: unknown[] = [];
  await installFixtures(page, (path) => {
    if (path === "/admin/skills") return { skills: [
      { slug: "live", display_name: "Live", description: "Fine", status: "ok" },
      { slug: "gone", display_name: "Gone", description: "Deleted", deleted_at: "2026-08-01T08:00:00Z" },
    ] };
  });
  await page.route("**/admin/skills/store", (route) => {
    stores.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { status: "error", message: "The name is in use", code: "already_exists" } });
  });
  await page.goto("/admin/library?type=skills&dialog=new");
  const sheet = page.getByRole("dialog", { name: "New skill", exact: true });
  await expect(sheet).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("link", { name: "Live", includeHidden: true }).first()).toBeAttached();
  const slug = sheet.getByLabel("Slug", { exact: true });
  const create = sheet.getByRole("button", { name: "Create skill", exact: true });
  await slug.fill("live");
  await create.click();
  await expect(sheet.getByText("A skill with this slug exists already.", { exact: true })).toBeVisible();
  await expect(slug).toBeFocused();
  await slug.fill("gone");
  await create.click();
  await expect(sheet.getByText("A deleted skill has this slug. Restore it instead.", { exact: true })).toBeVisible();
  expect(stores).toEqual([]);
  // Somebody else took it a moment ago: only the server knows.
  await slug.fill("fresh");
  await create.click();
  await expect(sheet.getByText("A skill with this slug exists already.", { exact: true })).toBeVisible();
  await expect(sheet.getByText("The name is in use")).toHaveCount(0);
  expect(stores).toMatchObject([{ slug: "fresh", expected_revision: null }]);

  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await answerDraft(page, "Discard the new skill?", "Keep editing");
  await expect(slug).toHaveValue("fresh");
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await answerDraft(page, "Discard the new skill?", "Discard");
  await expect(sheet).toHaveCount(0);
});

test("an empty list has nothing to search, and a new command opens with the caret in its text", async ({ page }) => {
  let command: Record<string, unknown> | null = null;
  await installFixtures(page, (path, body) => {
    if (path === "/admin/claude/commands") return { kind: "commands", artifacts: command ? [command] : [] };
    if (path === "/admin/claude/commands/ship") return command ?? undefined;
    if (path !== "/admin/claude/commands/store") return undefined;
    command = { ...(body as object), display_name: null, frontmatter: {}, sha256: "e".repeat(64), revision: "r1", updated_at: "2026-08-02T08:00:00Z", deleted_at: null };
    return { status: "created", slug: "ship", sha256: "e".repeat(64), revision: "r1" };
  });
  await page.goto("/admin/library?type=commands");
  await expect(page.getByText("No commands yet", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("textbox", { name: "Search commands" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Filter", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "New command", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "New command", exact: true });
  await sheet.getByLabel("Name", { exact: true }).fill("ship");
  await sheet.getByRole("button", { name: "Create command", exact: true }).click();
  await expect(page).toHaveURL(/\/library\/commands\/ship$/);
  await expect(page.getByLabel("Command body", { exact: true })).toBeFocused();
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
