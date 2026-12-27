import assert from "node:assert/strict";
import { describe, it } from "node:test";

const mod: string = "./engine-version-config.ts";
const { versionPolicy } = (await import(mod)) as typeof import("./engine-version-config");

describe("versionPolicy", () => {
  it("says the newest release for both spellings of latest", () => {
    for (const client_version of ["latest", "auto"]) assert.deepEqual(versionPolicy({ client_version }), { mode: "latest", version: "", text: "Latest" });
  });
  it("puts the pin before the version it replaced", () => {
    assert.deepEqual(versionPolicy({ client_version: "latest", client_version_lock: "0.151.0", client_version_enforce_exact: true }), { mode: "exact", version: "0.151.0", text: "Pinned to 0.151.0" });
    assert.deepEqual(versionPolicy({ client_version: "1.0.50", client_version_enforce_exact: true }), { mode: "exact", version: "1.0.50", text: "Pinned to 1.0.50" });
  });
  it("calls a version without a pin a minimum", () => {
    assert.deepEqual(versionPolicy({ client_version: "0.125.0", client_version_enforce_exact: false }), { mode: null, version: "0.125.0", text: "0.125.0 or newer" });
  });
  it("does not invent a choice", () => {
    assert.deepEqual(versionPolicy({ client_version: null, client_version_lock: null }), { mode: null, version: "", text: "Not set" });
  });
});
