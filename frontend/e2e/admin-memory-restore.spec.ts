import { test, expect, type Page } from "@playwright/test";
import { answerDraft } from "./admin-fixtures";
import { installOwnerUpdates } from "./owner-stream";

const stamp = "2026-10-19T09:00:00Z";
const caps = { read: true, create: true, update: true, delete: true, append: true };

async function fixture(page: Page) {
  let memory = {
    node_id: "memory:shared:7", id: "deploy.notes", record_id: 7, scope: "shared", title: "Deploy notes", summary: "How we deploy",
    content: "second body", metadata: null, tags: ["deploy"], content_length: 11, host_id: null, host: null, project_id: null, project_slug: null,
    source_host_id: 32, engine: "claude", revision: 2, created_at: stamp, updated_at: stamp, etag: "etag-2", capabilities: caps,
  };
  const writes: Array<{ path: string; body: unknown }> = [];
  /** Memories listed above this one. */
  let others = 0;
  let failing = false;
  await page.route("**/admin/**", async (route) => {
    const req = route.request();
    if (req.resourceType() === "document" || !req.headers().accept?.includes("application/json")) return route.continue();
    const path = new URL(req.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    if (path === "/admin/auth/status") return json({ authenticated: true, enforced: true, user: { id: 1, username: "operator", roles: ["owner"] }, capabilities: ["admin.read", "content.read", "memory.read", "memory.write", "users.read"] });
    if (path === "/admin/users") return json({ users: [{ id: 1, name: "Console Operator", username: "operator", email: "operator@example.org", access_level: "owner", active: true, created_at: stamp, last_login_at: null }] });
    if (path === "/admin/setup/status") return json({ setup_complete: true, critical_complete: true, checks: [], next_actions: [], wizard: { completed_at: stamp, dismissed_at: null } });
    if (path === "/admin/ws/info") return json({ enabled: false });
    if (path === "/admin/memories/shared/7/restore") {
      const body = req.postDataJSON();
      writes.push({ path, body });
      if (body.expected_etag !== memory.etag) return json({ status: "error", message: "The memory changed since it was read", code: "memory_conflict" }, 409);
      memory = { ...memory, content: "first body", revision: 3, etag: "etag-3" };
      return json({ status: "restored", memory, restored_from_revision: body.revision });
    }
    if (path === "/admin/memories/graph") {
      const node = { id: memory.node_id, node_id: memory.node_id, memory_id: memory.id, key: memory.id, kind: "memory", label: memory.title, record_id: 7, scope: "shared", title: memory.title, summary: memory.summary, preview: memory.content, tags: memory.tags, content_length: memory.content_length, engine: "claude", revision: memory.revision, created_at: stamp, updated_at: stamp, capabilities: caps };
      const above = Array.from({ length: others }, (_, index) => ({ ...node, id: `memory:shared:${index + 100}`, node_id: `memory:shared:${index + 100}`, memory_id: `other.${index + 1}`, key: `other.${index + 1}`, record_id: index + 100, label: `Other note ${index + 1}`, title: `Other note ${index + 1}` }));
      return json({ status: "ok", nodes: [...above, node], edges: [], facets: { scopes: [{ value: "shared", count: others + 1 }], hosts: [], projects: [], tags: [], engines: [] }, facets_truncated: { hosts: false, projects: false, tags: false }, totals: { all: others + 1, host: 0, project: 0, shared: others + 1 }, count: others + 1, next_cursor: null, truncated: false });
    }
    if (path === "/admin/memories/shared/7" && req.method() === "PATCH") {
      const body = req.postDataJSON();
      if (body.expected_etag !== memory.etag) return json({ status: "error", message: "The memory changed since it was read", code: "memory_conflict" }, 409);
      writes.push({ path, body });
      memory = { ...memory, content: body.content, revision: 9, etag: "etag-9" };
      return json({ status: "updated", memory });
    }
    if (path === "/admin/memories/shared/7") return failing ? json({ status: "error", message: "The database did not answer in time." }, 500) : json({ status: "ok", memory });
    if (path === "/admin/memories/audit") {
      return json({
        status: "ok", node_id: memory.node_id, truncated: false, next_cursor: null,
        retention: { kind: "operational", immutable: false, body_history: false, note: "Metadata-only operational history." },
        activities: [
          { id: "admin:9", source: "admin", action: "update", actor_type: "admin", admin_id: 1, source_host_id: null, source_engine: null, old_etag: "etag-1", new_etag: "etag-2", content_length: 11, delta_length: 3, tag_count: 1, created_at: stamp, details: {} },
          { id: "shared_revision:2", source: "shared_revision", action: "write", actor_type: "host", admin_id: null, source_host_id: 32, source_engine: "claude", old_etag: null, new_etag: null, content_length: 11, delta_length: 0, tag_count: null, created_at: stamp, details: { revision: 2, restorable: true } },
          { id: "shared_revision:1", source: "shared_revision", action: "write", actor_type: "host", admin_id: null, source_host_id: 32, source_engine: "claude", old_etag: null, new_etag: null, content_length: 10, delta_length: 10, tag_count: null, created_at: stamp, details: { revision: 1, restorable: false } },
        ],
      });
    }
    return json({});
  });
  return { writes, addAnother: () => { others += 1; }, change: (next: Partial<typeof memory>) => { memory = { ...memory, ...next }; }, fail: () => { failing = true; } };
}

async function openMemory(page: Page) {
  await page.goto("/admin/library?type=memories");
  await page.getByRole("button", { name: "Deploy notes", exact: true }).first().click();
  return page.getByRole("dialog");
}

test("an operator undoes one shared-memory replace from its activity", async ({ page }) => {
  const { writes } = await fixture(page);
  const sheet = await openMemory(page);
  await sheet.getByRole("button", { name: "History", exact: true }).click();
  // An edit made in the console names who made it.
  await expect(sheet.getByRole("listitem").filter({ hasText: "Edited" })).toContainText("operator · +3 characters");
  const undo = sheet.getByRole("button", { name: "Undo this change" });
  await expect(undo).toHaveCount(1);
  await undo.click();
  await page.getByRole("alertdialog").or(page.getByRole("dialog", { name: /Restore deploy\.notes/ })).getByRole("button", { name: "Restore text" }).click();
  await expect.poll(() => writes[0]).toEqual({ path: "/admin/memories/shared/7/restore", body: { revision: 2, expected_etag: "etag-2" } });
});

test("a draft survives a change to another memory and a refresh that fails", async ({ page }) => {
  const server = await fixture(page);
  const changed = await installOwnerUpdates(page);
  const sheet = await openMemory(page);
  await sheet.getByRole("button", { name: "Edit", exact: true }).click();
  const text = sheet.getByLabel("Text", { exact: true });
  await text.fill("my own words");
  server.addAnother();
  await changed("shared_memory.changed");
  await expect(page.getByText("Other note 1", { exact: true }).locator("visible=true")).toHaveCount(1);
  await expect(text).toHaveValue("my own words");
  server.fail();
  await changed("shared_memory.changed");
  await expect(sheet.getByText("Could not refresh this memory: The database did not answer in time.")).toBeVisible({ timeout: 15_000 });
  await expect(text).toHaveValue("my own words");
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await answerDraft(page, "Discard your changes to this memory?", "Discard");
  await expect(text).toHaveCount(0);
});

test("a memory stored elsewhere never replaces a draft: theirs can be looked at, and the own words come back", async ({ page }) => {
  const server = await fixture(page);
  const changed = await installOwnerUpdates(page);
  const sheet = await openMemory(page);
  await sheet.getByRole("button", { name: "Edit", exact: true }).click();
  const text = sheet.getByLabel("Text", { exact: true });
  // Nothing written yet: the form follows.
  server.change({ content: "third body", revision: 3, etag: "etag-3" });
  await changed("shared_memory.changed");
  await expect(text).toHaveValue("third body");

  await text.fill("my own words");
  server.change({ content: "fourth body", revision: 4, etag: "etag-4" });
  await changed("shared_memory.changed");
  await expect(sheet.getByRole("alert")).toHaveText("Changed by someone else while you edited.");
  await expect(text).toHaveValue("my own words");
  await sheet.getByRole("button", { name: "Show their version", exact: true }).click();
  await expect(text).toHaveValue("fourth body");
  // Their version is clean, but the own words are still held.
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await answerDraft(page, "Discard your changes to this memory?", "Keep editing");
  await sheet.getByRole("button", { name: "Back to mine", exact: true }).click();
  await expect(text).toHaveValue("my own words");
  await sheet.getByRole("button", { name: "Save memory", exact: true }).click();
  await expect.poll(() => server.writes).toMatchObject([{ body: { content: "my own words", expected_etag: "etag-4" } }]);
  await expect(text).toHaveCount(0);
});

test("a memory saved too late keeps the draft and asks which text counts", async ({ page }) => {
  // Nobody tells the page about the other change: it learns of it from the refused save.
  const server = await fixture(page);
  const sheet = await openMemory(page);
  await sheet.getByRole("button", { name: "Edit", exact: true }).click();
  const text = sheet.getByLabel("Text", { exact: true });
  await text.fill("my own words");
  server.change({ content: "third body", revision: 3, etag: "etag-3" });
  await sheet.getByRole("button", { name: "Save memory", exact: true }).click();
  await expect(sheet.getByRole("alert")).toHaveText("Changed by someone else while you edited.");
  await expect(text).toHaveValue("my own words");
  expect(server.writes).toEqual([]);
  await sheet.getByRole("button", { name: "Keep mine", exact: true }).click();
  await expect(sheet.getByRole("alert")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Save memory", exact: true }).click();
  await expect.poll(() => server.writes).toMatchObject([{ body: { content: "my own words", expected_etag: "etag-3" } }]);
});

test("undoing a change never replaces what was written while the question was open", async ({ page }) => {
  const server = await fixture(page);
  const changed = await installOwnerUpdates(page);
  const sheet = await openMemory(page);
  await sheet.getByRole("button", { name: "History", exact: true }).click();
  await sheet.getByRole("button", { name: "Undo this change" }).click();
  server.change({ title: "Deploy notes, corrected", content: "third body", revision: 3, etag: "etag-3" });
  await changed("shared_memory.changed");
  // The sheet behind the question has the new version by now.
  await expect(page.getByRole("dialog", { name: "Deploy notes, corrected", includeHidden: true })).toHaveCount(1);
  const question = page.getByRole("dialog", { name: "Restore deploy.notes?" });
  await question.getByRole("button", { name: "Restore text" }).click();
  await expect(question).toContainText("The memory changed while this question was open.");
  expect(server.writes).toEqual([{ path: "/admin/memories/shared/7/restore", body: { revision: 2, expected_etag: "etag-2" } }]);
});

test("the memory map brings the layer it draws into view and opens a memory", async ({ page }) => {
  await fixture(page);
  const memories = Array.from({ length: 40 }, (_, index) => ({
    id: `memory:shared:${index + 1}`, kind: "memory", label: `Note ${index + 1}`, record_id: index + 1, memory_id: `note.${index + 1}`, scope: "shared", title: `Note ${index + 1}`,
    summary: "How we deploy", preview: "How we deploy", tags: ["deploy"], content_length: 11, engine: "claude", revision: 1, created_at: stamp, updated_at: stamp, capabilities: caps,
  }));
  await page.route("**/admin/memories/graph**", (route) => route.fulfill({ json: {
    status: "ok", nodes: [...memories, { id: "tag:deploy", kind: "tag", label: "deploy" }],
    edges: memories.map((memory) => ({ id: `${memory.id}-deploy`, source: memory.id, target: "tag:deploy", type: "tagged_with" })),
    facets: { scopes: [{ value: "shared", count: 40 }], hosts: [], projects: [], tags: [{ value: "deploy", count: 40 }], engines: [] },
    facets_truncated: { hosts: false, projects: false, tags: false }, totals: { all: 40, host: 0, project: 0, shared: 40 }, count: 40, next_cursor: null, truncated: false,
  } }));
  await page.goto("/admin/library?type=memories&view=map");
  const map = page.getByRole("region", { name: "Memory map" });
  await expect(map.getByRole("button", { name: /^Note / })).toHaveCount(40);
  await expect(map.getByText("deploy", { exact: true })).toHaveCount(0);
  await map.getByRole("button", { name: "Tags", exact: true }).click();
  await expect(map.getByText("deploy", { exact: true })).toBeInViewport();
  await expect(page).toHaveURL(/layers=tags/);
  await map.getByRole("button", { name: /^Note 7 / }).click();
  await expect(page).toHaveURL(/node=memory/);
  await expect(page.getByRole("dialog")).toBeVisible();
});
