import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareGrouped, hostGroup } from "./host-groups.ts";
import type { AttentionItem } from "./hostAttention";

const request: AttentionItem = { id: "access-request", text: "Waiting for your approval to connect", action: "Review request", hint: "", fix: "review-access" };
const install: AttentionItem = { id: "not-installed", text: "Run the install command on the machine", action: "Show install command", hint: "", fix: "install" };

describe("host groups", () => {
  it("files a host by its status, with no group of its own for what needs attention", () => {
    assert.equal(hostGroup("offline"), "offline");
    assert.equal(hostGroup("not-installed"), "offline");
    assert.equal(hostGroup("online"), "online");
    assert.equal(hostGroup("auth-missing"), "online");
  });
  it("orders groups, then the access request, then a host to install, then by name", () => {
    const rows = [
      { name: "b.online", items: [], group: hostGroup("online") },
      { name: "a.offline", items: [], group: hostGroup("offline") },
      { name: "c.new", items: [install], group: hostGroup("not-installed") },
      { name: "y.request", items: [request], group: hostGroup("online") },
      { name: "z.request", items: [request], group: hostGroup("offline") },
    ];
    assert.deepEqual(rows.sort(compareGrouped).map((row) => row.name), ["z.request", "c.new", "a.offline", "y.request", "b.online"]);
  });
});
