import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { NavItem } from "./nav";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".svelte")) return { format: "module", shortCircuit: true, source: "export default function () {}" };
    return nextLoad(url, context);
  },
});

const navModule: string = "./nav.ts";
const { MOBILE_NAV_PRIMARY, NAV, RAIL, SETTINGS_SECTIONS, areaFor, getBreadcrumbs, inSettings, isActive, isRailActive, isSettingsEntryActive, navItem, railMark } =
  (await import(navModule)) as typeof import("./nav");

function item(id: string): NavItem {
  const found = NAV.find((candidate) => candidate.id === id);
  assert.ok(found, `missing registry item ${id}`);
  return found;
}

describe("route registry", () => {
  it("lists every destination of the sidebar under its plain name, in one level", () => {
    assert.deepEqual(RAIL.map((group) => [group.label, group.items.map((entry) => entry.id)]), [
      [undefined, ["overview", "agents", "projects", "hosts", "provider-accounts"]],
      ["Automation", ["workflows", "plans", "schedules", "browser"]],
      ["Between agents", ["agent-messaging", "git-director", "transfers", "advisor"]],
      ["Knowledge", ["library", "secrets"]],
      ["System", ["activity", "reports", "settings"]],
    ]);
  });

  it("puts everything that is set into the settings menu, one entry per page or group", () => {
    assert.deepEqual(SETTINGS_SECTIONS.map((section) => [section.label, section.entries.map((entry) => entry.href)]), [
      ["Fleet", ["/settings?group=hosts", "/settings?group=agents", "/engines", "/limits", "/settings?group=terminal", "/settings?group=rollout", "/settings?group=retention"]],
      ["Access", ["/people", "/api-keys", "/connectors", "/external-clients"]],
      ["You", ["/account"]],
    ]);
    const listed = SETTINGS_SECTIONS.flatMap((section) => section.entries).flatMap((entry) => (entry.item ? [entry.item.id] : []));
    assert.deepEqual(listed.sort(), NAV.filter((entry) => entry.parent === "settings").map((entry) => entry.id).sort());
    for (const entry of SETTINGS_SECTIONS.flatMap((section) => section.entries)) assert.ok(entry.description, `${entry.id} has no line for the index`);
  });

  it("gives every page exactly one place, a unique id and a unique route", () => {
    for (const entry of NAV) {
      assert.equal([entry.rail, entry.parent, entry.help, entry.mode].filter(Boolean).length, 1, `${entry.id} needs exactly one place`);
      if (entry.parent) assert.ok(item(entry.parent).rail, `${entry.id} belongs to a page that is not in the sidebar`);
      assert.ok(entry.keywords.length > 0, `${entry.id} has no command-palette keywords`);
      assert.ok(entry.description.length > 0, `${entry.id} has no description`);
      assert.ok(entry.description.length <= 60, `${entry.id}: a description is one short line (${entry.description.length} characters)`);
    }
    assert.equal(new Set(NAV.map((entry) => entry.id)).size, NAV.length);
    assert.equal(new Set(NAV.map((entry) => entry.route)).size, NAV.length);
  });

  it("keeps the retired Quick Settings page out of the registry", () => {
    assert.equal(NAV.some((entry) => entry.route === "/quick-settings"), false);
    assert.ok(item("engines").keywords.includes("defaults"));
  });

  it("keeps active states route-aware without prefix collisions", () => {
    assert.equal(isActive(item("hosts"), "/hosts/42"), true);
    assert.equal(isActive(item("hosts"), "/hostsx"), false);
    assert.equal(isActive(item("activity"), "/activity"), true);
    assert.equal(isActive(item("activity"), "/activityx"), false);
    assert.equal(isActive(item("library"), "/library/skills/deploy"), true);
    assert.equal(isActive(item("library"), "/libraryx"), false);
    assert.equal(isActive(item("engines"), "/engines#claude-client"), false);
    assert.equal(isActive(item("account"), "/account"), true);
    assert.equal(isActive(item("account"), "/accounting"), false);
    // The provider accounts and the operator's own account are two pages.
    assert.equal(isActive(item("account"), "/accounts"), false);
  });

  it("lights exactly one sidebar entry for any page, the one it belongs to", () => {
    const lit = (path: string) => RAIL.flatMap((group) => group.items).filter((entry) => isRailActive(entry, path)).map((entry) => entry.id);
    for (const [path, id] of [
      ["/agents", "agents"], ["/hosts/42", "hosts"], ["/accounts", "provider-accounts"], ["/secrets", "secrets"],
      ["/projects/fleet/board", "projects"], ["/project-questions", "projects"], ["/project-changelog", "projects"],
      ["/library/skills/deploy-bot", "library"], ["/git-director", "git-director"], ["/activity", "activity"], ["/reports", "reports"],
      ["/settings", "settings"], ["/people", "settings"], ["/api-keys", "settings"], ["/connectors", "settings"],
      ["/external-clients", "settings"], ["/engines", "settings"], ["/limits", "settings"], ["/account", "settings"],
    ] as const) assert.deepEqual(lit(path), [id], path);
    assert.deepEqual(lit("/manual"), []);
    // The chat is the other mode, not a destination of the console.
    assert.deepEqual(lit("/chat"), []);
    assert.deepEqual(lit("/git-directorx"), []);
  });

  it("calls an entry the current page only where its own link leads", () => {
    assert.equal(railMark(item("hosts"), "/hosts/42", null), "page");
    assert.equal(railMark(item("hosts"), "/agents", null), undefined);
    assert.equal(railMark(item("settings"), "/settings", null), "page");
    // The settings menu marks the group and the page; the sidebar entry only holds them.
    assert.equal(railMark(item("settings"), "/settings", "rollout"), "true");
    assert.equal(railMark(item("settings"), "/people", null), "true");
    assert.equal(railMark(item("projects"), "/project-questions", null), "true");
  });

  it("knows where the settings menu stands and which entry it lights", () => {
    for (const path of ["/settings", "/engines", "/limits", "/people", "/account"]) assert.equal(inSettings(path), true, path);
    for (const path of ["/hosts", "/accounts", "/secrets", "/manual"]) assert.equal(inSettings(path), false, path);
    const lit = (path: string, group: string | null) => SETTINGS_SECTIONS.flatMap((section) => section.entries).filter((entry) => isSettingsEntryActive(entry, path, group)).map((entry) => entry.id);
    assert.deepEqual(lit("/settings", "agents"), ["settings-agents"]);
    assert.deepEqual(lit("/settings", null), []);
    assert.deepEqual(lit("/settings", "nope"), []);
    assert.deepEqual(lit("/limits", null), ["limits"]);
  });

  it("gives an area with several pages a tab row and leaves single pages without one", () => {
    const tabs = (path: string) => areaFor(path).map((entry) => entry.label);
    assert.deepEqual(tabs("/projects"), ["Projects", "Questions", "Changelog"]);
    assert.deepEqual(tabs("/project-questions"), ["Projects", "Questions", "Changelog"]);
    assert.deepEqual(tabs("/projects/fleet/board"), [], "a project has its own tabs");
    assert.deepEqual(tabs("/hosts"), []);
    assert.deepEqual(tabs("/settings"), []);
    assert.deepEqual(tabs("/engines"), []);
  });

  it("keeps exactly four frequent destinations in the mobile bar", () => {
    assert.deepEqual(MOBILE_NAV_PRIMARY.map((entry) => entry.id), ["overview", "agents", "projects", "hosts"]);
    assert.throws(() => navItem("nope"));
  });
});

describe("labels say what the page is", () => {
  it("names pages after their content and keeps the old words and route words searchable", () => {
    assert.equal(item("agent-messaging").label, "Messaging");
    assert.equal(item("schedules").label, "Wake-ups");
    assert.equal(item("reports").label, "Feedback");
    for (const [id, words] of [
      ["agent-messaging", ["messages"]],
      ["schedules", ["timed wake-ups", "schedules"]],
      ["git-director", ["git director"]],
      ["transfers", ["transfers"]],
      ["reports", ["reports"]],
      // Provider keys became a tab of API keys; the old page name still finds it.
      ["api-keys", ["provider keys", "provider api keys", "routing", "fallback"]],
    ] as const) {
      for (const word of words) assert.ok(item(id).keywords.includes(word), `${id} is not found by "${word}"`);
    }
  });

  it("gives every sidebar entry and every settings entry its own icon", () => {
    for (const icons of [RAIL.flatMap((group) => group.items).map((entry) => entry.icon), SETTINGS_SECTIONS.flatMap((section) => section.entries).map((entry) => entry.icon)]) {
      assert.equal(new Set(icons).size, icons.length, "an icon is used twice in one list");
    }
  });

  it("describes the Overview as the place for what needs the operator", () => {
    assert.match(item("overview").description, /needs you/i);
  });
});

describe("location text", () => {
  const trail = (...at: Parameters<typeof getBreadcrumbs>) => getBreadcrumbs(...at).map((crumb) => crumb.label).join(" / ");

  it("uses direct task labels and preserves useful detail breadcrumbs", () => {
    assert.equal(trail("/engines"), "Settings / Engines");
    assert.equal(trail("/people"), "Settings / People");
    assert.equal(trail("/api-keys"), "Settings / API keys");
    assert.equal(trail("/settings"), "Settings");
    assert.deepEqual(getBreadcrumbs("/settings", "Retention"), [{ label: "Settings", route: "/settings" }, { label: "Retention" }]);
    assert.equal(trail("/library/skills/deploy-bot"), "Library / Skills / Deploy bot");
    assert.equal(trail("/library/agent-rules"), "Library");
    assert.equal(trail("/library/output-styles/concise"), "Library / Reply styles / Concise");
    assert.equal(trail("/projects/fleet/board"), "Projects / Fleet / Board");
    assert.equal(trail("/projects/fleet/slop"), "Projects / Fleet / Design review");
    // A detail page's own name for its object replaces the URL's placeholder.
    assert.deepEqual(getBreadcrumbs("/hosts/12", "build-01.example.test"), [{ label: "Hosts", route: "/hosts" }, { label: "build-01.example.test" }]);
    assert.deepEqual(getBreadcrumbs("/hosts/12", "  "), [{ label: "Hosts", route: "/hosts" }, { label: "Host #12" }]);
    assert.deepEqual(getBreadcrumbs("/reports", "ignored"), [{ label: "Feedback" }]);
    assert.equal(trail("/reports"), "Feedback");
    assert.deepEqual(getBreadcrumbs("/projects/fleet/board"), [
      { label: "Projects", route: "/projects" },
      { label: "Fleet", route: "/projects/fleet" },
      { label: "Board" },
    ]);
  });
});

describe("navigation targets", () => {
  const routesDir = fileURLToPath(new URL("../routes", import.meta.url));
  const routes: string[][] = [];
  function collect(dir: string, segments: string[]): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name === "+page.svelte")) routes.push(segments);
    for (const entry of entries) if (entry.isDirectory() && !entry.name.startsWith("[...")) collect(join(dir, entry.name), [...segments, ...(/^\(.*\)$/.test(entry.name) ? [] : [entry.name])]);
  }
  collect(routesDir, []);
  function resolves(path: string): boolean {
    const wanted = path.split("?")[0].split("/").filter(Boolean);
    return routes.some((route) => route.length === wanted.length && route.every((segment, index) => segment.startsWith("[") || segment === wanted[index]));
  }

  it("backs every direct registry route with a Svelte page", () => {
    assert.ok(routes.length > 20, "expected the canonical route set");
    for (const entry of NAV) assert.equal(resolves(entry.route), true, `${entry.id} -> ${entry.route} has no page`);
  });
});

it("names deep report locations", () => {
  assert.deepEqual(getBreadcrumbs("/workflows/runs/run-id"), [{label:"Workflows",route:"/workflows"},{label:"Runs",route:"/workflows/runs"},{label:"Run report"}]);
});
