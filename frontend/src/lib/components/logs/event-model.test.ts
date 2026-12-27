import assert from "node:assert/strict";
import { describe, it } from "node:test";

const modulePath: string = "./event-model.ts";
const model = (await import(modulePath)) as typeof import("./event-model");

describe("url parsing", () => {
  it("falls back to safe defaults", () => {
    assert.equal(model.parseWindow("bogus"), "all");
    assert.equal(model.parseWindow("7d"), "7d");
    assert.equal(model.parseHost("12"), "12");
    assert.equal(model.parseHost("system"), "system");
    assert.equal(model.parseHost("abc"), "all");
  });
});

describe("paging", () => {
  it("counts at least one page", () => {
    assert.equal(model.pageCountFor(0), 1);
    assert.equal(model.pageCountFor(120), 3);
  });
});

const row = (id: number, created_at: string | null) => ({ id, host_id: null, action: "x", created_at });

describe("days", () => {
  const now = new Date(2026, 10, 30, 9, 0);
  it("groups by the reader's calendar day", () => {
    const rows = [row(5, new Date(2026, 10, 30, 0, 1).toISOString()), row(4, new Date(2026, 10, 29, 23, 59).toISOString()), row(3, new Date(2026, 10, 29, 1, 0).toISOString()),
      row(2, new Date(2026, 10, 12, 8, 0).toISOString()), row(1, new Date(2025, 11, 31, 8, 0).toISOString()), row(0, null)];
    const days = model.byDay(rows, now, "en-GB");
    assert.deepEqual(days.map((day) => [day.label, day.rows.length]), [["Today", 1], ["Yesterday", 2], ["Thursday 12 November", 1], ["Wednesday, 31 December 2025", 1], ["Unknown time", 1]]);
  });
});

describe("arrivals", () => {
  const rows = (...ids: number[]) => ids.map((id) => row(id, null));
  it("counts what is new on top of the first page", () => {
    assert.equal(model.arrivals({ rows: rows(3, 2, 1), total: 3 }, { rows: rows(5, 4, 3, 2, 1), total: 5 }, 1), 2);
    assert.equal(model.arrivals({ rows: rows(3, 2, 1), total: 3 }, { rows: rows(3, 2, 1), total: 3 }, 1), 0);
    // Old entries left the log at the same time: the total alone would hide the new one.
    assert.equal(model.arrivals({ rows: rows(3, 2, 1), total: 9 }, { rows: rows(4, 3, 2), total: 9 }, 1), 1);
  });
  it("goes by the total on a later page, whose rows only moved down", () => {
    assert.equal(model.arrivals({ rows: rows(3, 2), total: 60 }, { rows: rows(4, 3), total: 61 }, 2), 1);
  });
});
