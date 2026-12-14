import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";

registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const removalModule: string = "./host-removal.ts";
const { hostRemovalNotice } = (await import(removalModule)) as typeof import("./host-removal");

const now = Date.parse("2026-12-14T10:00:00Z");
const iso = (ms: number) => new Date(now + ms).toISOString();
const day = 86_400_000;

describe("hostRemovalNotice", () => {
  it("states a temporary host's rule and time, with Keep host beside it", () => {
    const notice = hostRemovalNotice({ temporary: true, removal_reason: "temporary", removal_at: iso(7_200_000) }, now);
    assert.deepEqual(notice, { before: "Temporary · removed 2 hours after its last contact (on ", at: iso(7_200_000), after: ")", keep: true });
  });

  it("names an offline host's removal only once less than 7 days remain", () => {
    assert.equal(hostRemovalNotice({ removal_reason: "inactive", removal_at: iso(8 * day) }, now), null);
    const soon = hostRemovalNotice({ removal_reason: "inactive", removal_at: iso(6 * day) }, now);
    assert.equal(`${soon?.before}…${soon?.after}`, "Removed automatically on … if it stays offline");
    assert.equal(soon?.keep, false);
  });

  it("names when a host that was never installed goes, without Keep host even when it is temporary", () => {
    const notice = hostRemovalNotice({ temporary: true, removal_reason: "not_installed", removal_at: iso(20 * 60_000) }, now);
    assert.equal(`${notice?.before}…${notice?.after}`, "Removed automatically on … unless it is installed by then");
    assert.equal(notice?.keep, false);
  });

  it("says nothing when no rule applies or an older answer lacks the fields", () => {
    assert.equal(hostRemovalNotice({ removal_reason: null, removal_at: null }, now), null);
    assert.equal(hostRemovalNotice({}, now), null);
  });
});
