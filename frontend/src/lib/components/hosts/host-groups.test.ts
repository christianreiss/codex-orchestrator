import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareGrouped, hostGroup } from "./host-groups.ts";
import type { AttentionItem } from "./hostAttention";

const request: AttentionItem = { id: "access-request", text: "Waiting for your approval to connect", action: "Review request", hint: "", fix: "review-access" };
const install: AttentionItem = { id: "not-installed", text: "Run the install command on the machine", action: "Show install command", hint: "", fix: "install" };

describe("host groups", () => {
  it("files every call to action under Needs attention, also on an offline host", () => {
    assert.equal(hostGroup([request], "online"), "attention");
    assert.equal(hostGroup([request], "offline"), "attention");
    assert.equal(hostGroup([install], "not-installed"), "attention");
  });
  it("keeps an offline host as plain status, apart from what needs attention", () => {
    assert.equal(hostGroup([], "offline"), "offline");
  });
  it("files the rest as online, including a host whose credentials repair themselves", () => {
    assert.equal(hostGroup([], "online"), "online");
    assert.equal(hostGroup([], "auth-missing"), "online");
  });
  it("orders groups, then the access request first, then by name", () => {
    const rows = [
      { name: "b.online", items: [], group: hostGroup([], "online") },
      { name: "a.offline", items: [], group: hostGroup([], "offline") },
      { name: "c.new", items: [install], group: hostGroup([install], "not-installed") },
      { name: "y.request", items: [request], group: hostGroup([request], "online") },
    ];
    assert.deepEqual(rows.sort(compareGrouped).map((row) => row.name), ["y.request", "c.new", "a.offline", "b.online"]);
  });
});
