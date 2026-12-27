import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./project-list.ts";
const { projectRows, slugBeside, waitingByProject } = (await import(modulePath)) as typeof import("./project-list");
type Project = Parameters<typeof projectRows>[0][number];

const project = (slug: string, over: Partial<Project> = {}) => ({ slug, title: slug, updated_at: "2026-12-01T00:00:00Z", archived_at: null, ...over }) as Project;
const names = (rows: ReturnType<typeof projectRows>) => rows.map((row) => `${row.group}:${row.project.slug}`);

describe("the Projects list", () => {
  it("shows the short name only where the title does not already say it", () => {
    assert.equal(slugBeside({ slug: "fleet-console", title: "Fleet console" }), null);
    assert.equal(slugBeside({ slug: "ubungen_2", title: "Ubungen 2" }), null);
    assert.equal(slugBeside({ slug: "billing", title: "Billing service" }), "billing");
    // Without a title the row is named by the slug itself.
    assert.equal(slugBeside({ slug: "billing", title: null }), null);
  });
  it("puts what waits for the operator first and the archive last, each in the chosen order", () => {
    const all = [
      project("b", { updated_at: "2026-12-03T00:00:00Z" }), project("a", { updated_at: "2026-12-05T00:00:00Z" }), project("old", { archived_at: "2026-11-01T00:00:00Z" }),
      project("z", { updated_at: "2026-11-01T00:00:00Z" }),
    ];
    const opts = { query: "", showArchived: false, sort: "updated" as const, waiting: new Map([["z", 2]]) };
    assert.deepEqual(names(projectRows(all, opts)), ["waiting:z", "active:a", "active:b"]);
    assert.deepEqual(names(projectRows(all, { ...opts, sort: "title", showArchived: true })), ["waiting:z", "active:a", "active:b", "archived:old"]);
    assert.deepEqual(names(projectRows(all, { ...opts, query: " B " })), ["active:b"]);
    assert.equal(projectRows(all, opts)[0]!.waiting, 2);
  });
  it("counts questions and decisions of one project together", () => {
    const entry = (slug: string | null) => ({ question: { project: slug } }) as never;
    assert.deepEqual([...waitingByProject({ open_for_me: [entry("a"), entry("b"), entry(null)], decisions_for_me: [entry("a")] })], [["a", 2], ["b", 1]]);
    assert.equal(waitingByProject(undefined).size, 0);
  });
});
