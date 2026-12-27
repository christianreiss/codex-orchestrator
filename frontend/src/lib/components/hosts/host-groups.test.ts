import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostGroup, sortGrouped } from "./host-groups.ts";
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
  const row = (fqdn: string, kind: Parameters<typeof hostGroup>[0], items: AttentionItem[] = []) => ({ host: { fqdn }, items, group: hostGroup(kind) });
  const names = (rows: ReturnType<typeof row>[]) => sortGrouped(rows).map((entry) => entry.host.fqdn);
  it("puts Offline before Online, and inside a group what needs you, then the name", () => {
    assert.deepEqual(names([row("b.online", "online"), row("a.offline", "offline"), row("c.new", "not-installed", [install]), row("a.online", "online")]), ["c.new", "a.offline", "a.online", "b.online"]);
  });
  it("puts the group with a waiting access request first", () => {
    assert.deepEqual(names([row("a.offline", "offline"), row("c.new", "not-installed", [install]), row("b.online", "online"), row("y.request", "online", [request])]), ["y.request", "b.online", "c.new", "a.offline"]);
    // Requests in both groups: the usual order.
    assert.deepEqual(names([row("y.request", "online", [request]), row("a.offline", "offline"), row("z.request", "offline", [request])]), ["z.request", "a.offline", "y.request"]);
  });
});
