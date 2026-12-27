import assert from "node:assert/strict";
import { it } from "node:test";

const modulePath: string = "./settings-search.ts";
const { findSettings, settingHits } = await import(modulePath) as typeof import("./settings-search");

const entry = (group: string, label: string, description: string) => ({ id: `settings-${group}`, label, description, href: `/settings?group=${group}`, keywords: [], group });
const sections = [{ id: "fleet", label: "Fleet", entries: [entry("hosts", "Hosts", "Updates and clean-up"), entry("retention", "Retention", "Retention periods")] }] as unknown as Parameters<typeof settingHits>[0];
const deep = [
  { href: "/settings?group=hosts#reverse-dns", label: "Settings / DNS name check", keywords: ["reverse DNS"] },
  { href: "/settings?group=retention#retention", label: "Settings / Retention", keywords: ["prune"] },
  { href: "/logs#today", label: "Activity / Today" },
] as unknown as Parameters<typeof settingHits>[1];
const find = (query: string) => findSettings(settingHits(sections, deep, () => true), query).map(({ label, place, href }) => ({ label, place, href }));

it("finds a row by its technical name and says which page it is on", () => {
  assert.deepEqual(find("reverse dns"), [{ label: "DNS name check", place: "Hosts", href: "/settings?group=hosts#reverse-dns" }]);
});

it("shows a page once when a link into it has the page's own name, and keeps the link's words", () => {
  const page = [{ label: "Retention", place: undefined, href: "/settings?group=retention" }];
  assert.deepEqual(find("retention"), page);
  assert.deepEqual(find("prune"), page);
});

it("leaves out links that lead to no settings page", () => {
  assert.deepEqual(find("today"), []);
});
