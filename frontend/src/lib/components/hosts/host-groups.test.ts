import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareGrouped, hostGroup } from "./host-groups.ts";
import type { AttentionItem } from "./hostAttention";

const item = (id: string, tone: "warning" | "info" = "warning"): AttentionItem => ({ id, tone, text: id });

describe("host attention groups", () => {
  it("puts a waiting request or open access under Needs you, also on an offline host", () => {
    assert.equal(hostGroup([item("access-request")]), "needs-you");
    assert.equal(hostGroup([item("temp-access")]), "needs-you");
    assert.equal(hostGroup([item("offline"), item("access-request")]), "needs-you");
  });
  it("keeps an offline host apart from what needs you", () => {
    assert.equal(hostGroup([item("offline")]), "offline");
  });
  it("never files a never-contacted host as offline", () => {
    assert.equal(hostGroup([item("not-installed", "info")]), "not-installed");
  });
  it("leaves self-repairing info items online", () => {
    assert.equal(hostGroup([item("auth-stale", "info"), item("agent-drift", "info")]), "online");
    assert.equal(hostGroup([]), "online");
  });
  it("orders groups, then the access request first, then by name", () => {
    const rows = [
      { name: "b.online", items: [] },
      { name: "z.window", items: [item("temp-access")] },
      { name: "a.offline", items: [item("offline")] },
      { name: "y.request", items: [item("access-request")] },
      { name: "c.new", items: [item("not-installed", "info")] },
    ];
    assert.deepEqual(rows.sort(compareGrouped).map((row) => row.name), ["y.request", "z.window", "a.offline", "c.new", "b.online"]);
  });
});
