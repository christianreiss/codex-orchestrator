import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const routes: { source: string; path: string }[] = JSON.parse(readFileSync("e2e/design-routes.json", "utf8"));
import { answerDraft, fixture, installFixtures, LEAVE } from "./admin-fixtures";
import { manualManifest } from "./manual-manifest";
import { atRest } from "./settled";
import { measurePage } from "../scripts/shots/measure.ts";

const sizes = [{ width: 320, height: 844 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }];
const variants = ["/admin/api-keys?tab=routing", "/admin/api-keys?tab=provider-keys", "/admin/library?type=commands", "/admin/library?type=output-styles", "/admin/library?type=memories", "/admin/library/subagents/design-fixture", "/admin/library/commands/design-fixture", "/admin/library/output-styles/design-fixture", "/admin/agents?view=graph", "/admin/agent-messaging?view=addresses", "/admin/agent-messaging?view=groups", "/admin/agent-messaging?view=deliveries", "/admin/projects/fleet-console/board?view=list", "/admin/projects/fleet-console/board?card=3"];

function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? pages(join(dir, entry.name)) : entry.name === "+page.svelte" ? [join(dir, entry.name)] : []);
}

test("coverage inventory includes every route entry", () => {
  expect(routes.map((r) => r.source).sort()).toEqual(pages("src/routes").sort());
});

// Signed in, /admin/login shows its own heading and then sends the browser on to Overview, so a
// check could read the heading of one page and the title of the other. The reflow pass measures
// the sign-in page itself, signed out.
const SIGNED_OUT_PATHS = new Set(["/admin/login"]);
let signedOut = false;

test.beforeEach(async ({ page }) => {
  signedOut = false;
  await installFixtures(page, (path) => {
    if (signedOut && path === "/admin/auth/status") return { authenticated: false, enforced: true, user: null, roles: [], capabilities: [] };
    if (path === "/admin/theme") return { theme: "system" };
    if (path === "/admin/skills/design-fixture") return { slug: "design-fixture", display_name: "Design fixture with a deliberately long readable title", manifest: "# Document title\n\n## Details\n\nReadable body", description: "Editable test document", sha256: "fixture", managed: false };
    if (/\/admin\/claude\/(subagents?|commands?|output-styles?)\/design-fixture$/.test(path)) return { slug: "design-fixture", body: "# Document title\n\nBody", description: "Test description", frontmatter: {}, sha256: "fixture" };
    return undefined;
  });
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const size of sizes) {
    test(`all pages reflow ${colorScheme} ${size.width}`, async ({ page }, testInfo) => {
      test.setTimeout(240_000);
      await page.setViewportSize(size);
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.addInitScript((theme) => localStorage.setItem("codex.theme", theme), colorScheme);
      for (const path of [...routes.map((r) => r.path), ...variants]) {
        await test.step(path, async () => {
          signedOut = SIGNED_OUT_PATHS.has(path);
          await page.goto(path);
          await expect.soft(page.locator("h1")).toHaveCount(1, { timeout: 10_000 });
          await expect.soft(page.locator("h1")).toBeVisible();
          await expect.soft(page.locator("h1")).not.toHaveText("");
          await expect.soft.poll(() => page.evaluate(() => {
            const main = document.querySelector("main");
            return main ? main.scrollWidth - main.clientWidth : 0;
          }), { message: `${path}: page scrolls horizontally`, timeout: 3000 }).toBeLessThanOrEqual(2);
          if (colorScheme === "dark") await expect.soft(page.locator("html")).toHaveClass(/dark/);
          else await expect.soft(page.locator("html")).not.toHaveClass(/dark/);
          if ([320, 1440].includes(size.width) && ["/admin/dashboard", "/admin/projects/fleet-console/reports"].includes(path)) {
            await page.screenshot({ path: testInfo.outputPath(`${path.split("/").at(-1)}-${colorScheme}-${size.width}.png`), fullPage: true });
          }
          const title = await page.locator("h1").innerText();
          await expect.soft(page).toHaveTitle(new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
          // The phone and the desktop draw different things: a menu here, a table there.
          if ([320, 1440].includes(size.width)) {
            await atRest(page);
            const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
            expect.soft(results.violations, `${path}: ${JSON.stringify(results.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })))}`).toEqual([]);
          }
        });
      }
    });
  }
}

test("all manual articles render within the viewport", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize(sizes[0]);
  const { articles } = manualManifest();
  for (const article of articles) {
    await page.goto(`/admin/manual/${article.slug}`);
    await expect.soft(page.locator("article .md-prose")).not.toBeEmpty();
    expect(await page.locator("main").evaluate((el) => el.scrollWidth - el.clientWidth), article.slug).toBeLessThanOrEqual(2);
    await expect(page.locator("h1")).toHaveCount(1);
    await atRest(page);
    const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect.soft(result.violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })), article.slug).toEqual([]);
  }
});

test("the manual starts at Welcome and shows no server file path", async ({ page }) => {
  await page.goto("/admin/manual");
  const start = page.getByRole("region", { name: "Start here" }).or(page.locator("section", { has: page.getByRole("heading", { name: "Start here" }) }));
  const links = start.getByRole("link");
  await expect(links.first()).toContainText("Welcome to Orchestrator");
  await expect(links).toHaveCount(3);
  await expect(links.nth(1)).toContainText("Architecture at a glance");
  await expect(links.nth(2)).toContainText("Installing and bootstrapping");
  await expect(page.getByText("generated from the codebase")).toHaveCount(0);
  await page.goto("/admin/manual/welcome");
  await expect(page.locator("article .md-prose")).not.toBeEmpty();
  await expect(page.getByText("Edit on disk")).toHaveCount(0);
  await expect(page.getByText("public/admin/manual/articles")).toHaveCount(0);
});

test("draft survives rejection and navigation cancel, then clears only after save", async ({ page }) => {
  await page.goto("/admin/library/skills/design-fixture");
  const body = page.getByRole("textbox", { name: "Skill manifest" });
  await body.fill("# My retained draft");
  await page.route("**/admin/skills/store", route => route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Description is required" }) }));
  await page.getByRole("button", { name: "Save skill", exact: true }).click();
  const refused = page.getByRole("alert").filter({ hasText: "Description is required" });
  await expect(refused).toContainText("Your draft is still here. Correct it, then save again.");
  await expect(refused).toHaveCount(1);
  const saved = page.getByRole("status").filter({ hasText: /^Saved$/ });
  await expect(saved).toHaveCount(0);
  await expect(body).toHaveValue("# My retained draft");
  const back = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Skills", exact: true });
  await back.click();
  await answerDraft(page, LEAVE, "Keep editing");
  await expect(body).toHaveValue("# My retained draft");
  await page.unroute("**/admin/skills/store");
  await page.getByRole("button", { name: "Save skill", exact: true }).click();
  await expect(saved).toBeVisible();
  await expect(refused).toHaveCount(0);
  await back.click();
  await expect(page).toHaveURL(/\/admin\/library\?type=skills$/);
});

test("coarse pointer controls stay usable on phones and hybrid desktops", async ({ browser }) => {
  for (const width of [320, 390, 768, 1440]) {
    const context = await browser.newContext({ hasTouch: true, viewport: { width, height: 900 } });
    const page = await context.newPage();
    await installFixtures(page);
    await page.goto("/admin/hosts");
    const add = page.getByRole("button", { name: "Add host", exact: true });
    await expect(add).toBeVisible();
    const bounds = await add.boundingBox();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
    expect(bounds!.width).toBeGreaterThanOrEqual(44);
    const navigation = width < 768
      ? page.getByRole("navigation", { name: "Mobile primary navigation" })
      : page.getByRole("complementary", { name: "Fleet workspace" });
    for (const link of await navigation.getByRole("link").all()) {
      if (!(await link.isVisible())) continue;
      const target = await link.boundingBox();
      // Firefox can report a 44 CSS px edge as 43.99998474121094.
      expect(Number(target!.height.toFixed(3)), await link.getAttribute("href")).toBeGreaterThanOrEqual(44);
      expect(Number(target!.width.toFixed(3)), await link.getAttribute("href")).toBeGreaterThanOrEqual(44);
    }
    expect(await navigation.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    if (width < 768) {
      // What is not normal for the whole console stands in one line above the tabs, in words.
      const pausedUpdates = page.getByTestId("shell-connection").filter({ visible: true });
      await expect(pausedUpdates).toHaveText("Updates paused Reload");
      await expect(pausedUpdates).toHaveAttribute("title", "Live updates are off: reload to see what changed");
      const overviewLabel = navigation.getByRole("link", { name: "Overview", exact: true }).getByText("Overview", { exact: true });
      expect(await overviewLabel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    }
    if (width < 768) {
      await page.getByRole("button", { name: /^More: open navigation menu/ }).click();
      const menu = page.getByRole("dialog");
      const targets = [...await menu.getByRole("link").all(), menu.getByRole("button", { name: /^Appearance: / }), menu.getByRole("button", { name: "Sign out" }), menu.getByRole("button", { name: /^Search/ })];
      expect(targets.length).toBeGreaterThan(10);
      for (const link of targets) {
        await link.scrollIntoViewIfNeeded();
        const target = await link.boundingBox();
        expect(Number(target!.height.toFixed(3)), await link.innerText()).toBeGreaterThanOrEqual(44);
        expect(Number(target!.width.toFixed(3)), await link.innerText()).toBeGreaterThanOrEqual(44);
      }
    }
    await context.close();
  }
});

test("touch hit areas preserve recognizable switch and checkbox shapes", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await installFixtures(page, (path) => {
    if (path !== "/admin/projects") return undefined;
    const data = structuredClone(fixture(path));
    const projects = data.projects as Record<string, unknown>[];
    return { ...data, projects: [...projects, { ...projects[0], slug: "archived-review", name: "Archived review", archived_at: "2026-10-26T00:00:00Z" }] };
  });
  await page.goto("/admin/engines");
  const control = page.getByRole("switch").first();
  const target = await control.boundingBox();
  expect(target!.height).toBeGreaterThanOrEqual(44);
  expect(target!.width).toBeGreaterThanOrEqual(44);
  const track = await control.locator(':scope > span[aria-hidden="true"]').boundingBox();
  expect(track!.height).toBe(22);
  expect(track!.width).toBe(38);
  await page.goto("/admin/projects");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const checkbox = page.getByRole("checkbox", { name: "Show archived projects" });
  await expect(checkbox).not.toBeChecked();
  const box = await checkbox.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.width).toBeGreaterThanOrEqual(44);
  const mark = await checkbox.locator(':scope > span[aria-hidden="true"]').boundingBox();
  expect(mark!.height).toBe(18);
  expect(mark!.width).toBe(18);
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();
  await context.close();
});

// ACC-4 at its hardest: a 320 px phone with text at 200 % (root font size doubled, as a text-size
// setting does to rem) and a coarse pointer. No page may scroll sideways; a page header that grows tall
// scrolls away with the page, and the tab bar shows icons only, with 44 px targets.
test("every page reflows at 320 px with 200 % text", async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 844 } });
  const page = await context.newPage();
  await installFixtures(page);
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "html { font-size: 200% !important; }";
      document.head.append(style);
    });
  });
  for (const path of [...routes.map((r) => r.path), ...variants]) {
    if (SIGNED_OUT_PATHS.has(path)) continue;
    await test.step(path, async () => {
      await page.goto(path);
      await expect.soft(page.locator("h1")).toHaveCount(1, { timeout: 10_000 });
      await expect.soft.poll(() => page.evaluate(() => {
        const main = document.querySelector("main");
        const root = document.documentElement;
        return Math.max(main ? main.scrollWidth - main.clientWidth : 0, root.scrollWidth - root.clientWidth);
      }), { message: `${path}: page scrolls sideways at 320 px / 200 %`, timeout: 3000 }).toBeLessThanOrEqual(2);
    });
  }
  await page.goto("/admin/dashboard");
  await expect(page.locator("h1")).toHaveCount(1);
  // The name stays whole on one line; the actions move under it.
  const header = page.getByRole("main").locator("header.page-header");
  const title = header.getByRole("heading", { level: 1 });
  expect((await title.boundingBox())!.height).toBeLessThanOrEqual(await title.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight)) + 2);
  // What stays in view while the page scrolls leaves at least three quarters of the screen to the page.
  await page.locator("main").evaluate((el) => el.scrollTo(0, 1200));
  await expect.poll(async () => { const box = (await header.boundingBox())!; return Math.max(0, box.y + box.height); }).toBeLessThanOrEqual(844 / 4);
  await page.locator("main").evaluate((el) => el.scrollTo(0, 0));
  const navigation = page.getByRole("navigation", { name: "Mobile primary navigation" });
  await expect(navigation.getByRole("link", { name: "Overview", exact: true })).toBeVisible();
  for (const target of [...await navigation.getByRole("link").all(), navigation.getByRole("button", { name: /^More: open navigation menu/ })]) {
    const box = await target.boundingBox();
    expect(box!.width, await target.innerText()).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
    // Icon only: the label is its name, not visible text that would truncate.
    expect(await target.evaluate((el) => [...el.querySelectorAll("span")].every((span) => span.getBoundingClientRect().width <= 1 || !span.textContent?.trim() || getComputedStyle(span).position === "absolute"))).toBe(true);
  }
  expect(await navigation.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  // A figure ("4 of 4") stays one unit: it never breaks between its words.
  const figures = page.locator('[data-testid="figure"]');
  expect(await figures.count()).toBeGreaterThan(0);
  for (const figure of await figures.all()) {
    const lines = await figure.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
    });
    expect(lines, await figure.innerText()).toBe(1);
  }
  await context.close();
});

// ACC-3 under a coarse pointer, the same rule the measure tool applies (npm run shots -- --measure): every
// control that is not a link inside running text gives a 44 px target, on every page and in the denied
// state too, where a page is reduced to its way back.
test("standalone controls give 44 px targets under a coarse pointer on every page", async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await installFixtures(page);
  const small = async (path: string) => {
    await expect.soft(page.locator("h1")).toHaveCount(1, { timeout: 10_000 });
    await page.waitForTimeout(150);
    const measured = await measurePage(page, path, 390, 1);
    return (measured.smallTargets?.small ?? []).filter((t) => !t.inline).map((t) => `${t.tag} "${t.name}" ${t.width}x${t.height}`);
  };
  for (const path of [...routes.map((r) => r.path), ...variants]) {
    if (SIGNED_OUT_PATHS.has(path)) continue;
    await test.step(path, async () => {
      await page.goto(path);
      expect.soft(await small(path), `${path}: targets under 44 px`).toEqual([]);
    });
  }
  await test.step("host detail without access", async () => {
    await page.route("**/admin/hosts/1**", (route) => route.request().headers().accept?.includes("application/json")
      ? route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Forbidden", required_capability: "hosts.read" }) })
      : route.fallback());
    await page.goto("/admin/hosts/1");
    const back = page.getByRole("link", { name: "Back to Hosts" });
    await expect(back).toBeVisible();
    await expect.poll(async () => (await back.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect.soft(await small("/admin/hosts/1"), "host detail 403: targets under 44 px").toEqual([]);
  });
  await context.close();
});

test("list context survives a detail roundtrip and Back", async ({ page }) => {
  await page.goto("/admin/projects");
  const search = page.getByRole("textbox", { name: "Search projects" });
  await search.fill("fleet");
  await page.getByRole("link", { name: "Fleet console", exact: true }).click();
  await expect(page).toHaveURL(/\/board$/);
  await page.goBack();
  await expect(search).toHaveValue("fleet");
  await expect(page).toHaveURL(/\/admin\/projects\?q=fleet$/);
  await search.fill("no-result-fixture");
  await page.getByRole("search").getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(search).toHaveValue("");
});

test("a list with nothing in it shows no search and no filter, and says so once", async ({ page }) => {
  await page.route("**/admin/hosts", (route) => route.request().headers().accept?.includes("application/json") ? route.fulfill({ json: { status: "ok", hosts: [] } }) : route.continue());
  await page.goto("/admin/hosts");
  const main = page.locator("main");
  await expect(main.getByText("No hosts yet", { exact: true })).toHaveCount(1);
  await expect(main.getByRole("search")).toHaveCount(0);
  await expect(main.getByRole("button", { name: "Add host", exact: true })).toHaveCount(1);
  // Somebody who came with a search keeps it.
  await page.goto("/admin/hosts?q=forge");
  await expect(main.getByRole("textbox", { name: "Search hosts" })).toHaveValue("forge");
});

test("another view of the page, chosen while a search is still being written, opens and keeps the search for Back", async ({ page }) => {
  // One merge that waits: an empty list shows no search.
  const at = "2026-10-09T09:00:00Z";
  const worktree = { worktree_id: "work1", worktree_path: "/work/repo/feature", username: "Beate", engine: "codex", branch: "feature", target_branch: "main", head_sha: "123abc", task: "Improve settings", declared_paths: ["frontend/page.svelte"], agent_address_bound: true, heartbeat_at: at, expires_at: null, status: "active", ownership_mode: "connection" };
  const lease = { request_id: "merge1", worktree_id: "work1", target_branch: "main", verdict: "wait", decided_by: "policy", reason: "Another agent merges into main", overlap: [], lease_expires_at: at, requested_at: at };
  const clone = { clone_id: "clone1", host_id: 1, fqdn: "forge.example.net", repo_root: "/work/repo", remote_url: "ssh://git.example.net/repo.git", remote_key: "remote", last_seen_at: at, worktrees: [worktree], leases: [lease], recent: [] };
  await page.route("**/admin/git-director", (route) => route.request().headers().accept?.includes("application/json") ? route.fulfill({ json: { clones: [clone] } }) : route.continue());
  await page.goto("/admin/git-director");
  const search = page.locator("main").getByRole("textbox");
  await search.fill("ada");
  await page.getByRole("navigation", { name: "Git merges sections" }).getByRole("link", { name: /^Worktrees/ }).click();
  await expect(page).toHaveURL(/view=worktrees/);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/view=worktrees/);
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/git-director\?q=ada$/);
  await expect(search).toHaveValue("ada");
});

test("long standalone setup remains scrollable with text enlargement", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto("/admin/setup");
  await page.addStyleTag({ content: "html { font-size: 200% !important; } p { line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important; }" });
  const main = page.locator("main");
  await expect(page.locator("h1")).toBeVisible();
  await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await main.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await main.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
});

test("loading, empty and failed requests remain distinct", async ({ page }) => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/admin/projects", async route => {
    if (!route.request().headers().accept?.includes("application/json")) return route.continue();
    await gate;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ projects: [] }) });
  });
  await page.goto("/admin/projects");
  await expect(page.getByRole("status", { name: "Loading", exact: true })).toBeVisible();
  await expect(page.getByText("No projects yet", { exact: true })).toHaveCount(0);
  release();
  await expect(page.getByText("No projects yet", { exact: true })).toBeVisible();
  await page.unroute("**/admin/projects");
  await page.route("**/admin/projects", route => {
    if (!route.request().headers().accept?.includes("application/json")) return route.continue();
    return route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Project access denied" }) });
  });
  await page.reload();
  await expect(page.getByText("No access", { exact: true })).toBeVisible();
  await expect(page.getByText("No projects yet", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
});

test("a button that is switched off while it saves has the focus again afterwards, unless the operator went on", async ({ page }) => {
  await page.goto("/admin/library/skills/design-fixture");
  await page.getByRole("textbox", { name: "Skill manifest" }).fill("Refused save fixture");
  let answer: () => void = () => {};
  await page.route("**/admin/skills/store", async route => {
    await new Promise<void>(resolve => { answer = resolve; });
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "error", message: "Not today" }) });
  });
  const save = page.getByRole("button", { name: "Save skill", exact: true });
  await save.press("Enter");
  await expect(save).toBeDisabled();
  answer();
  await expect(save).toBeFocused();
  await save.press("Enter");
  await expect(save).toBeDisabled();
  const overview = page.getByRole("navigation", { name: "Primary navigation" }).getByRole("link", { name: "Overview" });
  await overview.focus();
  answer();
  await expect(save).toBeEnabled();
  await expect(overview).toBeFocused();
});

test("a save with nothing left to save keeps the focus on its button, and Tab goes on from there", async ({ page }) => {
  await page.goto("/admin/library/skills/design-fixture");
  const text = page.getByRole("textbox", { name: "Skill manifest" });
  await text.fill("Stored with the keyboard");
  await page.route("**/admin/skills/store", route => route.fulfill({ json: { slug: "design-fixture", sha256: "stored", updated_at: new Date().toISOString() } }));
  const save = page.getByRole("button", { name: "Save skill", exact: true });
  await save.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: /^Saved/ })).toHaveCount(1);
  await expect(save).toBeDisabled();
  await expect(save).toBeFocused();
  // Switched off means off, also for the key that still reaches it.
  let again = 0;
  await page.route("**/admin/skills/store", route => { again += 1; return route.fulfill({ json: {} }); });
  await save.press("Enter");
  await save.press("Tab");
  await expect(save).not.toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
  expect(again).toBe(0);
});

test("transport failure does not claim a rejected or saved draft", async ({ page }) => {
  await page.goto("/admin/library/skills/design-fixture");
  await page.getByRole("textbox", { name: "Skill manifest" }).fill("Uncertain save fixture");
  await page.route("**/admin/skills/store", route => route.abort("failed"));
  await page.getByRole("button", { name: "Save skill", exact: true }).click();
  await expect(page.getByText("Save not confirmed.", { exact: false })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Skill manifest" })).toHaveValue("Uncertain save fixture");
  await expect(page.getByRole("status").filter({ hasText: /^Saved$/ })).toHaveCount(0);
});


test("conversation details open with the keyboard", async ({ page }) => {
  await page.goto("/admin/agent-messaging");
  const open = page.getByRole("button", { name: /console.*review/ });
  await open.focus();
  await open.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Open delivery log", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(open).toBeFocused();
});


test("project validation waits for blur and closing keeps an unconfirmed draft", async ({ page }) => {
  await page.goto("/admin/projects");
  await page.getByRole("button", { name: "New project", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const slug = dialog.getByLabel("Slug", { exact: false });
  await slug.fill("Invalid slug");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await slug.press("Tab");
  await expect(dialog.getByRole("alert")).toContainText("kebab-case");
  await slug.fill("retained-project");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await answerDraft(page, "Discard the new project?", "Keep editing");
  await expect(slug).toHaveValue("retained-project");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await answerDraft(page, "Discard the new project?", "Discard");
  await expect(dialog).toHaveCount(0);
});
