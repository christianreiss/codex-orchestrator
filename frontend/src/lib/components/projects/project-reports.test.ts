import assert from "node:assert/strict";
import { describe, it } from "node:test";

const reportsModule: string = "./project-reports.ts";
const { listReports, needsDecision, reportRow } = (await import(reportsModule)) as typeof import("./project-reports");

const report = (id: number, type: string, status: string | undefined, title = `Report ${id}`) => ({ id, type, status, title, body: "", created_at: `2026-08-0${id}T08:00:00Z` }) as never;
const all = [report(1, "bug", "open"), report(2, "note", "open", "Rollout went fine"), report(3, "feature", undefined), report(4, "bug", "acknowledged"), report(5, "issue", "resolved")];
const ids = (rows: Array<{ id: number }>) => rows.map((row) => row.id);

describe("a project's reports", () => {
  it("counts an open bug, issue or feature as open, never a note or a test result (D-16)", () => {
    assert.deepEqual(ids(all.filter(needsDecision)), [1, 3]);
    assert.deepEqual(ids(listReports(all, "open", "", "")), [3, 1]);
  });

  it("shows notes when they are asked for, and everything without a status", () => {
    assert.deepEqual(ids(listReports(all, "open", "note", "")), [2]);
    assert.deepEqual(ids(listReports(all, "", "", "")), [5, 4, 3, 2, 1]);
    assert.deepEqual(ids(listReports(all, "", "", "ROLLOUT")), [2]);
    assert.deepEqual(ids(listReports(all, "acknowledged", "", "")), [4]);
  });

  it("says where a report stands only in a mixed list, an open one stronger", () => {
    assert.deepEqual(reportRow(all[0]!, false).facts, [{ label: "Bug" }]);
    assert.deepEqual(reportRow(all[0]!, true).facts[0], { label: "Open", strong: true });
    assert.deepEqual(reportRow(all[3]!, true).facts[0], { label: "Acknowledged", strong: false });
    assert.deepEqual(reportRow(all[1]!, true).facts, [{ label: "Note" }]);
  });
});
